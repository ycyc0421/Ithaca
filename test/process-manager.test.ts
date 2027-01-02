import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import {
  createProcessManager,
  ProcessManager,
  ShellSessionError,
  type ShellHeartbeatInfo,
  type ShellSessionAuthSnapshot,
} from "../src/runtime/process-manager.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

async function waitForPidDead(pid: number, timeoutMs = 1_500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return !isPidAlive(pid);
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
  stepMs = 20,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

function makeWorkspace(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "ithaca-pm-test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeDescendantFixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "ithaca-pm-descendant-"));
  const readPid = () => {
    const pid = Number(readFileSync(join(cwd, "descendant.pid"), "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    return pid;
  };
  t.after(() => {
    try {
      process.kill(readPid(), "SIGKILL");
    } catch {
      // Already dead or the fixture failed before spawning.
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, readPid };
}

function makeManager(
  t: TestContext,
  options: ConstructorParameters<typeof ProcessManager>[0] = {},
): ProcessManager {
  const pm = createProcessManager({
    defaultTerminateGraceMs: 150,
    retiredCleanupDelayMs: 5_000,
    ...options,
  });
  t.after(async () => {
    await pm.reapAll(150);
  });
  return pm;
}

const OWNER = {
  identityId: "id_test",
  surfaceId: "sf_private",
  branchId: "br_main",
  executionGeneration: 1,
} as const;

describe("ProcessManager Phase-0 Runtime", () => {
  it("fast-path sync completion returns output with zero session allocation", async (t) => {
    const cwd = makeWorkspace(t);
    const pm = makeManager(t);

    const res = await pm.startSession({
      ...OWNER,
      cwd,
      command: 'echo "hello world"; echo "err line" >&2; printf "你好世界\\n"',
      yieldMs: 3_000,
    });

    assert.equal(res.status, "exited");
    assert.equal("sessionId" in res, false);
    assert.equal(res.exitCode, 0);
    assert.equal(res.signalName, null);
    assert.equal(res.timedOut, false);
    assert.equal(res.truncated, false);
    assert.equal(res.droppedBytes, 0);
    assert.match(res.output, /hello world/);
    assert.match(res.output, /err line/);
    assert.match(res.output, /你好世界/);
    assert.ok(res.totalBytes > 0);
    assert.ok(res.durationMs >= 0);
    assert.deepEqual(pm.listBranchSessions(OWNER.branchId), []);
    assert.deepEqual(pm.consumeExitNotices(OWNER.branchId, OWNER.executionGeneration), []);

    // Non-zero exit code & wrapCommand hook (simulates bwrap injection).
    const wrapped = await pm.startSession({
      ...OWNER,
      cwd,
      command: 'echo "WRAPPED=$ITHACA_TEST_WRAP"; exit 7',
      wrapCommand: {
        file: "/usr/bin/env",
        argsPrefix: ["ITHACA_TEST_WRAP=enabled"],
      },
      yieldMs: 3_000,
    });
    assert.equal(wrapped.status, "exited");
    assert.equal(wrapped.exitCode, 7);
    assert.match(wrapped.output, /WRAPPED=enabled/);
    assert.deepEqual(pm.listBranchSessions(OWNER.branchId), []);
  });

  it("default stdinMode='closed' feeds immediate EOF to [y/N] interactive prompts with TERM=dumb", async (t) => {
    const cwd = makeWorkspace(t);
    const pm = makeManager(t);

    const t0 = Date.now();
    const res = await pm.startSession({
      ...OWNER,
      cwd,
      command: 'echo "TERM=$TERM"; read -r -p "Proceed? [y/N] " ans; status=$?; echo "STATUS=$status ANS=$ans"',
      yieldMs: 5_000,
    });
    const elapsed = Date.now() - t0;

    assert.equal(res.status, "exited");
    assert.equal("sessionId" in res, false);
    assert.equal(res.effectiveStdinMode, "closed");
    assert.ok(elapsed < 500, `Expected immediate EOF (<500ms), took ${elapsed}ms`);
    assert.match(res.output, /TERM=dumb/);
    assert.match(res.output, /STATUS=1 ANS=/);
  });

  it("non-killing yield -> continueSession waitForExit default -> heartbeats & strict cursor dedup", async (t) => {
    const cwd = makeWorkspace(t);
    const pm = makeManager(t, { heartbeatIntervalMs: 60 });

    const started = await pm.startSession({
      ...OWNER,
      cwd,
      command: 'echo "PHASE_ONE"; sleep 0.35; echo "PHASE_TWO"',
      yieldMs: 120,
    });

    assert.equal(started.status, "running");
    assert.ok(started.sessionId.startsWith("sh_"));
    assert.match(started.output, /PHASE_ONE/);
    assert.doesNotMatch(started.output, /PHASE_TWO/);
    assert.equal(pm.getSessionState(started.sessionId), "running");

    const heartbeats: ShellHeartbeatInfo[] = [];
    // Omit yieldMs => Astra 6.3 R4 waitForExit default!
    const finished = await pm.continueSession({
      ...OWNER,
      sessionId: started.sessionId,
      onHeartbeat: (hb) => heartbeats.push(hb),
      heartbeatIntervalMs: 60,
    });

    assert.equal(finished.status, "exited");
    assert.equal(finished.sessionId, started.sessionId);
    assert.equal(finished.exitCode, 0);
    assert.equal(finished.signalName, null);
    assert.equal(finished.timedOut, false);
    assert.equal(finished.revoked, false);
    // Strict incremental cursor dedup: PHASE_TWO only, no repeated PHASE_ONE!
    assert.match(finished.output, /PHASE_TWO/);
    assert.doesNotMatch(finished.output, /PHASE_ONE/);
    assert.ok(finished.totalBytes > finished.deltaBytes);
    assert.ok(heartbeats.length >= 1, `Expected >=1 heartbeat, got ${heartbeats.length}`);
    assert.equal(heartbeats[0]?.sessionId, started.sessionId);
    assert.ok((heartbeats[0]?.elapsedMs ?? 0) > 0);

    // Transitioned to "collected", no duplicate exit notice, re-collection fails closed.
    assert.equal(pm.getSessionState(started.sessionId), "collected");
    assert.deepEqual(pm.consumeExitNotices(OWNER.branchId, OWNER.executionGeneration), []);
    await assert.rejects(
      () => pm.continueSession({ ...OWNER, sessionId: started.sessionId }),
      (err: unknown) => err instanceof ShellSessionError && err.code === "SESSION_ALREADY_COLLECTED",
    );
  });

  it("stdinMode='pipe' interactive loop supports incremental stdin writes, closeStdin, and auth fail-closed", async (t) => {
    const cwd = makeWorkspace(t);
    const pm = makeManager(t);

    const started = await pm.startSession({
      ...OWNER,
      cwd,
      stdinMode: "pipe",
      yieldMs: 80,
      command: 'echo "READY"; while IFS= read -r line; do echo "ECHO:$line"; done; echo "BYE"',
    });
    assert.equal(started.status, "running");
    assert.match(started.output, /READY/);

    // Ownership/generation verification MUST fail closed on any mismatch.
    for (const badOwner of [
      { ...OWNER, identityId: "id_other" },
      { ...OWNER, surfaceId: "sf_group" },
      { ...OWNER, branchId: "br_fork" },
      { ...OWNER, executionGeneration: 2 },
    ]) {
      await assert.rejects(
        () => pm.continueSession({ ...badOwner, sessionId: started.sessionId, yieldMs: 50 }),
        (err: unknown) => err instanceof ShellSessionError && err.code === "SESSION_AUTH_MISMATCH",
      );
    }

    // Write 1st line with small yieldMs (coalesce delay guarantees immediate reply arrives in same turn).
    const step1 = await pm.continueSession({
      ...OWNER,
      sessionId: started.sessionId,
      stdin: "first-msg\n",
      yieldMs: 120,
    });
    assert.equal(step1.status, "running");
    assert.match(step1.output, /ECHO:first-msg/);
    assert.doesNotMatch(step1.output, /READY/);

    // Write 2nd line + closeStdin: true + omit yieldMs (waitForExit).
    const step2 = await pm.continueSession({
      ...OWNER,
      sessionId: started.sessionId,
      stdin: "second-msg\n",
      closeStdin: true,
    });
    assert.equal(step2.status, "exited");
    assert.equal(step2.exitCode, 0);
    assert.match(step2.output, /ECHO:second-msg/);
    assert.match(step2.output, /BYE/);
    assert.doesNotMatch(step2.output, /first-msg/);

    // Writing stdin to a stdinMode='closed' session MUST be rejected.
    const closedSession = await pm.startSession({
      ...OWNER,
      cwd,
      stdinMode: "closed",
      yieldMs: 60,
      command: "sleep 10",
    });
    assert.equal(closedSession.status, "running");
    await assert.rejects(
      () =>
        pm.continueSession({
          ...OWNER,
          sessionId: closedSession.sessionId,
          stdin: "nope\n",
          yieldMs: 50,
        }),
      (err: unknown) => err instanceof ShellSessionError && err.code === "STDIN_CLOSED",
    );

    // Writing stdin after closeStdin on a pipe session MUST be rejected.
    const pipeClosed = await pm.startSession({
      ...OWNER,
      cwd,
      stdinMode: "pipe",
      yieldMs: 60,
      command: "sleep 10",
    });
    assert.equal(pipeClosed.status, "running");
    const afterClose = await pm.continueSession({
      ...OWNER,
      sessionId: pipeClosed.sessionId,
      closeStdin: true,
      yieldMs: 50,
    });
    assert.equal(afterClose.status, "running");
    await assert.rejects(
      () =>
        pm.continueSession({
          ...OWNER,
          sessionId: pipeClosed.sessionId,
          stdin: "too-late\n",
          yieldMs: 50,
        }),
      (err: unknown) => err instanceof ShellSessionError && err.code === "STDIN_CLOSED",
    );
  });

  it("stdinMode='tty' uses pure-POSIX script binary and falls back cleanly to pipe with 1-line note when unavailable", async (t) => {
    const cwd = makeWorkspace(t);

    // 1. Real POSIX script probe on Linux.
    const realPm = makeManager(t);
    const ttyRes = await realPm.startSession({
      ...OWNER,
      cwd,
      stdinMode: "tty",
      yieldMs: 3_000,
      command: 'test -t 0 && echo "TTY_OK" || echo "TTY_NO"',
    });
    assert.equal(ttyRes.status, "exited");
    assert.equal(ttyRes.exitCode, 0);
    if (ttyRes.effectiveStdinMode === "tty") {
      assert.match(ttyRes.output, /TTY_OK/);
      assert.equal(ttyRes.note, undefined);
    } else {
      assert.equal(ttyRes.effectiveStdinMode, "pipe");
      assert.ok(ttyRes.note);
    }

    // 2. Forced fallback when script binary is unavailable.
    const fallbackPm = makeManager(t, {
      ttyBackendProbe: () => ({ available: false, flavor: "none" }),
    });
    const fbStart = await fallbackPm.startSession({
      ...OWNER,
      cwd,
      stdinMode: "tty",
      yieldMs: 80,
      command: 'read -r line; echo "FB_GOT:$line"',
    });
    assert.equal(fbStart.status, "running");
    assert.equal(fbStart.effectiveStdinMode, "pipe");
    assert.ok(fbStart.note && /pipe/i.test(fbStart.note));
    assert.match(fbStart.output, /\[note:.*pipe/i);

    const fbDone = await fallbackPm.continueSession({
      ...OWNER,
      sessionId: fbStart.sessionId,
      stdin: "works\n",
      closeStdin: true,
    });
    assert.equal(fbDone.status, "exited");
    assert.equal(fbDone.exitCode, 0);
    assert.match(fbDone.output, /FB_GOT:works/);
  });

  it("reaps -pgid grandchildren on SIGINT and reapBranch while preserving fast-path nohup daemons", async (t) => {
    const cwd = makeWorkspace(t);
    const pm = makeManager(t);
    const trackedPids: number[] = [];
    t.after(() => {
      for (const pid of trackedPids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already dead.
        }
      }
    });

    // Part A: Foreground subshell spawning a grandchild -> signal: "SIGINT" kills -pgid grandchild.
    const sigintStart = await pm.startSession({
      ...OWNER,
      cwd,
      yieldMs: 180,
      command: `sh -c '${process.execPath} -e "console.log(\\"GC_PID=\\" + process.pid); setInterval(() => {}, 1000)"'`,
    });
    assert.equal(sigintStart.status, "running");
    const gcMatch = sigintStart.output.match(/GC_PID=(\d+)/);
    assert.ok(gcMatch, `Expected GC_PID in output, got: ${JSON.stringify(sigintStart.output)}`);
    const gcPid = Number(gcMatch[1]);
    trackedPids.push(gcPid);
    assert.equal(isPidAlive(gcPid), true);

    const sigintRes = await pm.continueSession({
      ...OWNER,
      sessionId: sigintStart.sessionId,
      signal: "SIGINT",
    });
    assert.equal(sigintRes.status, "exited");
    assert.equal(await waitForPidDead(gcPid, 1_500), true, "Grandchild PID must be dead (ESRCH) after SIGINT");

    // Part B: Explicit nohup deliverable daemon exits fast path (<500ms, zero sessionId)
    // and SURVIVES reapBranch(branchId, { policy: "reap" })!
    const daemonStartTime = Date.now();
    const daemonRes = await pm.startSession({
      ...OWNER,
      cwd,
      yieldMs: 2_000,
      command: `nohup ${process.execPath} -e "setTimeout(() => {}, 30000)" </dev/null >/dev/null 2>&1 & echo "DAEMON_PID=$!"`,
    });
    const daemonElapsed = Date.now() - daemonStartTime;
    assert.equal(daemonRes.status, "exited");
    assert.equal("sessionId" in daemonRes, false);
    assert.ok(daemonElapsed < 500, `nohup fast path should return immediately, took ${daemonElapsed}ms`);
    const daemonMatch = daemonRes.output.match(/DAEMON_PID=(\d+)/);
    assert.ok(daemonMatch, `Expected DAEMON_PID in output, got: ${JSON.stringify(daemonRes.output)}`);
    const daemonPid = Number(daemonMatch[1]);
    trackedPids.push(daemonPid);
    assert.equal(isPidAlive(daemonPid), true);

    // Part C: Yielded foreground server with a 2-level deep grandchild that traps SIGTERM (forces SIGKILL escalation!).
    const srvStart = await pm.startSession({
      ...OWNER,
      cwd,
      yieldMs: 220,
      command: `sh -c '${process.execPath} -e "process.on(\\"SIGTERM\\", () => {}); console.log(\\"SRV_PID=\\" + process.pid); setInterval(() => {}, 1000)"'`,
    });
    assert.equal(srvStart.status, "running");
    const srvMatch = srvStart.output.match(/SRV_PID=(\d+)/);
    assert.ok(srvMatch, `Expected SRV_PID in output, got: ${JSON.stringify(srvStart.output)}`);
    const srvPid = Number(srvMatch[1]);
    trackedPids.push(srvPid);
    assert.equal(isPidAlive(srvPid), true);

    // policy: "keep" preserves running sessions.
    const kept = await pm.reapBranch(OWNER.branchId, { policy: "keep", graceMs: 120 });
    assert.deepEqual(kept, []);
    assert.equal(isPidAlive(srvPid), true);
    assert.equal(isPidAlive(daemonPid), true);

    // policy: "reap" reaps yielded foreground server (escalating SIGTERM -> SIGKILL)
    // while deliverable nohup daemon SURVIVES untouched!
    const reaped = await pm.reapBranch(OWNER.branchId, { policy: "reap", graceMs: 150 });
    assert.deepEqual(reaped, [srvStart.sessionId]);
    assert.equal(await waitForPidDead(srvPid, 1_500), true, "Yielded server PID must be dead after reapBranch");
    assert.equal(isPidAlive(daemonPid), true, "Explicit nohup deliverable daemon must survive reapBranch");

    // Part D: Fast-path 250ms post-exit pipe drain grace when a grandchild keeps stdout open.
    const leakStart = Date.now();
    const leakRes = await pm.startSession({
      ...OWNER,
      cwd,
      yieldMs: 3_000,
      command: 'sleep 30 & echo "LEAK_BG=$!"',
    });
    const leakElapsed = Date.now() - leakStart;
    assert.equal(leakRes.status, "exited");
    assert.equal("sessionId" in leakRes, false);
    const leakMatch = leakRes.output.match(/LEAK_BG=(\d+)/);
    if (leakMatch) trackedPids.push(Number(leakMatch[1]));
    assert.ok(
      leakElapsed < 1_000,
      `Fast path must not block on grandchild holding stdout (took ${leakElapsed}ms)`,
    );
  });

  it("keeps standalone Node alive through SIGKILL escalation after the leader closes stdio", async (t) => {
    const { cwd, readPid } = makeDescendantFixture(t);
    const moduleUrl = new URL("../src/runtime/process-manager.ts", import.meta.url);
    const input = {
      ...OWNER,
      cwd,
      command: '(trap "" TERM; exec sleep 10) </dev/null >/dev/null 2>&1 & echo "$!" > descendant.pid; wait',
      hardTimeoutMs: 250,
    };
    // No test runner, heartbeat or other referenced handle inside this process.
    const script = `
      import { createProcessManager } from ${JSON.stringify(moduleUrl)};
      const pm = createProcessManager({ defaultTerminateGraceMs: 100 });
      const result = await pm.startSession(${JSON.stringify(input)});
      console.log(JSON.stringify(result));
    `;
    const child = spawnSync("node", ["--input-type=module", "-e", script], {
      cwd, encoding: "utf8", timeout: 4_000,
    });
    assert.equal(child.status, 0, child.error?.message ?? child.stderr);
    const result = JSON.parse(child.stdout);
    assert.equal(result.status, "terminated");
    assert.equal(result.timedOut, true);
    assert.equal(result.signalName, "SIGTERM");
    assert.ok(await waitForPidDead(readPid()), "TERM-ignoring descendant must be killed before returning");
  });

  for (const method of ["reapBranch", "reapAll"] as const) {
    it(`${method} bounds drain when an exited leader leaves stdout in another process group`, async (t) => {
      const { cwd, readPid } = makeDescendantFixture(t);
      // Also exercise the teardown ceiling independently of the normal 250ms guard.
      const pm = makeManager(t, { postExitDrainMs: method === "reapBranch" ? 250 : 5_000 });
      const started = await pm.startSession({
        ...OWNER,
        cwd,
        yieldMs: 10,
        // Bash job control gives the background job its own process group.
        command: 'set -m; sleep 3 & echo "$!" > descendant.pid; sleep 0.12; echo late-output',
      });
      assert.equal(started.status, "running");
      assert.ok(await waitUntil(() => pm.listBranchSessions(OWNER.branchId).some(
        (s) => s.state === "running" && s.exitedAt !== null,
      ), 1_500, 5), "expected to catch the post-exit drain window");

      const before = Date.now();
      const ids = method === "reapBranch"
        ? await pm.reapBranch(OWNER.branchId)
        : await pm.reapAll();
      assert.deepEqual(ids, [started.sessionId]);
      assert.ok(Date.now() - before < 1_500, "teardown waited for inherited stdout to close");
      assert.ok(isPidAlive(readPid()), "reaping must not signal an unrelated process group");
      assert.equal(pm.hasRunningSessionForBranch(OWNER.branchId), false);
      assert.ok(pm.listBranchSessions(OWNER.branchId).every(s => s.unreadBytes === 0));
    });
  }

  it("emits zero-bloat single-delivery exit notices, auto-retires 0-byte exits, spills unread, and caps uncollected at 4", async (t) => {
    const cwd = makeWorkspace(t);
    const spilledCalls: Array<{ sessionId: string; unreadText: string }> = [];
    let artifactSeq = 0;
    const spillUnread = (sessionId: string, unreadText: string) => {
      spilledCalls.push({ sessionId, unreadText });
      artifactSeq += 1;
      return { artifactId: `ar_spill_${artifactSeq}` };
    };

    const pm = makeManager(t, { maxUncollectedPerBranch: 4 });

    // 1. 0-byte unread exited session -> single notice & immediate retirement!
    const quiet = await pm.startSession({
      ...OWNER,
      cwd,
      yieldMs: 60,
      command: "sleep 0.16",
    });
    assert.equal(quiet.status, "running");

    assert.equal(
      await waitUntil(() => pm.getSessionState(quiet.sessionId) === "exited_uncollected"),
      true,
    );

    // Wrong generation / branch sees nothing.
    assert.deepEqual(pm.consumeExitNotices(OWNER.branchId, 2, spillUnread), []);
    assert.deepEqual(pm.consumeExitNotices("br_other", 1, spillUnread), []);

    const quietNotices = pm.consumeExitNotices(
      OWNER.branchId,
      OWNER.executionGeneration,
      spillUnread,
    );
    assert.equal(quietNotices.length, 1);
    assert.match(
      quietNotices[0]!,
      new RegExp(`^\\[session ${quiet.sessionId} exited 0 \\(\\d+\\.\\ds\\)\\]$`),
    );
    assert.equal(spilledCalls.length, 0);
    // Immediately deleted!
    assert.equal(pm.getSessionState(quiet.sessionId), undefined);
    // Single delivery: 2nd call returns empty.
    assert.deepEqual(
      pm.consumeExitNotices(OWNER.branchId, OWNER.executionGeneration, spillUnread),
      [],
    );

    // 2. Non-empty unread output -> spillUnread artifact notice, single delivery, retires after 2 turns!
    const noisy = await pm.startSession({
      ...OWNER,
      cwd,
      yieldMs: 60,
      command: 'sleep 0.16; echo "LATE_BACKGROUND_OUTPUT"',
    });
    assert.equal(noisy.status, "running");
    assert.equal(
      await waitUntil(() => pm.getSessionState(noisy.sessionId) === "exited_uncollected"),
      true,
    );

    const noisyNotices1 = pm.consumeExitNotices(
      OWNER.branchId,
      OWNER.executionGeneration,
      spillUnread,
    );
    assert.equal(noisyNotices1.length, 1);
    assert.match(
      noisyNotices1[0]!,
      new RegExp(
        `^\\[session ${noisy.sessionId} exited 0 \\(\\d+\\.\\ds\\); unread output -> artifact:ar_spill_1\\]$`,
      ),
    );
    assert.equal(spilledCalls.length, 1);
    assert.match(spilledCalls[0]!.unreadText, /LATE_BACKGROUND_OUTPUT/);
    assert.equal(pm.getSessionState(noisy.sessionId), "exited_uncollected");

    // Turn +1 after notice: no repeated notice, still retained for 1 more turn.
    assert.deepEqual(
      pm.consumeExitNotices(OWNER.branchId, OWNER.executionGeneration, spillUnread),
      [],
    );
    assert.equal(pm.getSessionState(noisy.sessionId), "exited_uncollected");

    // Turn +2 after notice: still no repeated notice, now automatically retired & deleted!
    assert.deepEqual(
      pm.consumeExitNotices(OWNER.branchId, OWNER.executionGeneration, spillUnread),
      [],
    );
    assert.equal(pm.getSessionState(noisy.sessionId), undefined);

    // 3. maxUncollectedPerBranch = 4 cap: spawn 5 sessions with unread output on a fresh branch.
    const capBranch = "br_cap_uncollected";
    const autoSpilled: string[] = [];
    const capPm = makeManager(t, {
      maxUncollectedPerBranch: 4,
      onAutoSpill: (sid) => {
        autoSpilled.push(sid);
        return { artifactId: `ar_auto_${autoSpilled.length}` };
      },
    });
    const sessionIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const s = await capPm.startSession({
        ...OWNER,
        branchId: capBranch,
        cwd,
        yieldMs: 40,
        command: `sleep 0.14; echo "OUT_${i}"`,
      });
      assert.equal(s.status, "running");
      sessionIds.push(s.sessionId);
    }

    assert.equal(
      await waitUntil(() => capPm.countRunningSessions(capBranch) === 0, 2_500),
      true,
    );
    const remainingUncollected = capPm
      .listBranchSessions(capBranch)
      .filter((s) => s.state === "exited_uncollected");
    assert.ok(
      remainingUncollected.length <= 4,
      `Expected <=4 retained uncollected sessions, got ${remainingUncollected.length}`,
    );
    assert.ok(autoSpilled.length >= 1, "Oldest uncollected session should auto-spill on eviction");

    // All 5 notices are still delivered once via consumeExitNotices (including pre-retired oldest).
    const capNotices = capPm.consumeExitNotices(capBranch, OWNER.executionGeneration, spillUnread);
    assert.equal(capNotices.length, 5);
    assert.deepEqual(capPm.consumeExitNotices(capBranch, OWNER.executionGeneration, spillUnread), []);
  });

  it("keeps compact eviction notices without auto-spill and frees exited buffers on branch reap", async (t) => {
    const cwd = makeWorkspace(t);
    const pm = makeManager(t, { maxUncollectedPerBranch: 1 });
    const start = async (branchId: string) => {
      const s = await pm.startSession({
        ...OWNER, branchId, cwd, yieldMs: 10, command: "sleep 0.1; printf %1048576s x",
      });
      assert.equal(s.status, "running");
      assert.ok(await waitUntil(() => pm.getSessionState(s.sessionId) === "exited_uncollected"));
      return s.sessionId;
    };
    const first = await start(OWNER.branchId);
    const second = await start(OWNER.branchId);
    const other = await start("br_other");
    assert.equal(pm.getSessionState(first), undefined);
    assert.deepEqual(pm.consumeExitNotices(OWNER.branchId, 2), []);
    const notices = pm.consumeExitNotices(OWNER.branchId, OWNER.executionGeneration);
    assert.equal(notices.length, 2);
    assert.match(notices[0]!, new RegExp(`${first} exited 0 .+1048576B unread discarded on eviction`));
    assert.ok(notices[0]!.length < 150);
    assert.deepEqual(pm.consumeExitNotices(OWNER.branchId, OWNER.executionGeneration), []);

    await pm.reapBranch(OWNER.branchId, { policy: "keep" });
    assert.equal(pm.getSessionState(second), "exited_uncollected");
    // No running targets: cleanup must still retire the completed generation.
    assert.deepEqual(await pm.reapBranch(OWNER.branchId), []);
    assert.deepEqual(pm.listBranchSessions(OWNER.branchId), []);
    assert.equal(pm.getSessionState(other), "exited_uncollected");
  });

  it("T11 revokeSessions immediately SIGKILLs -pgid, aborts active waits, and discards unread output", async (t) => {
    const cwd = makeWorkspace(t);
    const pm = makeManager(t);
    const trackedPids: number[] = [];
    t.after(() => {
      for (const pid of trackedPids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already dead.
        }
      }
    });

    // 1. Revoke mid-flight during continueSession (waitForExit).
    const started = await pm.startSession({
      ...OWNER,
      cwd,
      yieldMs: 180,
      command: `${process.execPath} -e 'process.on("SIGTERM", () => {}); console.log("REV_PID=" + process.pid); setInterval(() => console.log("SECRET_AFTER_REVOKE"), 40)'`,
    });
    assert.equal(started.status, "running");
    const pidMatch = started.output.match(/REV_PID=(\d+)/);
    assert.ok(pidMatch);
    const childPid = Number(pidMatch[1]);
    trackedPids.push(childPid);

    // Verify getAuthSnapshot returns a pure defensive copy.
    const snap = pm.getAuthSnapshot(started.sessionId);
    assert.ok(snap);
    assert.equal(snap.sessionId, started.sessionId);
    assert.equal(snap.identityId, OWNER.identityId);
    assert.equal(snap.surfaceId, OWNER.surfaceId);
    assert.equal(snap.branchId, OWNER.branchId);
    assert.equal(snap.executionGeneration, OWNER.executionGeneration);
    assert.equal(snap.stdinMode, "closed");
    (snap as ShellSessionAuthSnapshot).branchId = "mutated";
    assert.equal(pm.getAuthSnapshot(started.sessionId)?.branchId, OWNER.branchId);

    const continuePromise = pm.continueSession({
      ...OWNER,
      sessionId: started.sessionId,
    });

    await new Promise((r) => setTimeout(r, 90));
    const revokeT0 = Date.now();
    const revokedIds = pm.revokeSessions((s) => s.branchId === OWNER.branchId);
    assert.deepEqual(revokedIds, [started.sessionId]);

    const res = await continuePromise;
    const revokeWaitMs = Date.now() - revokeT0;
    assert.equal(res.status, "terminated");
    assert.equal(res.revoked, true);
    assert.equal(res.signalName, "SIGKILL");
    assert.equal(res.output, "");
    assert.equal(res.deltaBytes, 0);
    assert.ok(revokeWaitMs < 300, `Revocation must abort wait immediately, took ${revokeWaitMs}ms`);
    assert.equal(await waitForPidDead(childPid, 1_000), true, "Revoked process must be SIGKILLed");
    assert.deepEqual(pm.consumeExitNotices(OWNER.branchId, OWNER.executionGeneration), []);

    // 2. Revoke mid-flight during startSession BEFORE yieldMs elapses.
    const inFlightPromise = pm.startSession({
      ...OWNER,
      cwd,
      yieldMs: 5_000,
      command: 'echo "SHOULD_BE_DISCARDED"; sleep 30',
    });
    await new Promise((r) => setTimeout(r, 100));
    const inFlightRevoked = pm.revokeSessions((s) => s.identityId === OWNER.identityId);
    assert.equal(inFlightRevoked.length, 1);

    const inFlightRes = await inFlightPromise;
    assert.equal(inFlightRes.status, "terminated");
    assert.equal(inFlightRes.revoked, true);
    assert.equal(inFlightRes.output, "");
  });

  it("enforces deadlineAt, hardTimeoutMs, AbortSignal, and maxLiveSessionsPerBranch=8 cap", async (t) => {
    const cwd = makeWorkspace(t);
    const pm = makeManager(t);

    // 1. Already-expired deadlineAt returns terminated immediately without spawning.
    const past = await pm.startSession({
      ...OWNER,
      cwd,
      command: "echo SHOULD_NOT_RUN",
      deadlineAt: Date.now() - 10,
      yieldMs: 5_000,
    });
    assert.equal(past.status, "terminated");
    assert.equal(past.timedOut, true);
    assert.equal(past.output, "");

    // 2. deadlineAt expiring during startSession terminates -pgid (does not yield).
    const dlStart = await pm.startSession({
      ...OWNER,
      cwd,
      command: "sleep 30",
      yieldMs: 5_000,
      deadlineAt: Date.now() + 140,
    });
    assert.equal(dlStart.status, "terminated");
    assert.equal(dlStart.timedOut, true);
    assert.equal("sessionId" in dlStart, false);

    // 3. hardTimeoutMs > yieldMs yields first, then kills on mortality during continueSession.
    const yielded = await pm.startSession({
      ...OWNER,
      cwd,
      command: "sleep 30",
      yieldMs: 80,
      hardTimeoutMs: 240,
    });
    assert.equal(yielded.status, "running");
    const timedOutCont = await pm.continueSession({
      ...OWNER,
      sessionId: yielded.sessionId,
    });
    assert.equal(timedOutCont.status, "terminated");
    assert.equal(timedOutCont.timedOut, true);

    // 4. Caller AbortSignal aborts startSession cleanly.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 90);
    const aborted = await pm.startSession({
      ...OWNER,
      cwd,
      command: "sleep 30",
      yieldMs: 5_000,
      abortSignal: ac.signal,
    });
    assert.equal(aborted.status, "terminated");
    assert.equal(aborted.aborted, true);
    assert.equal(aborted.timedOut, false);

    // 5. maxLiveSessionsPerBranch = 8 cap!
    const capBranch = "br_live_cap";
    const liveIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      const s = await pm.startSession({
        ...OWNER,
        branchId: capBranch,
        cwd,
        yieldMs: 40,
        command: "sleep 30",
      });
      assert.equal(s.status, "running");
      liveIds.push(s.sessionId);
    }
    assert.equal(pm.countRunningSessions(capBranch), 8);

    // 9th spawn on same branch MUST reject listing all 8 active sessionIds!
    await assert.rejects(
      () =>
        pm.startSession({
          ...OWNER,
          branchId: capBranch,
          cwd,
          yieldMs: 40,
          command: "sleep 30",
        }),
      (err: unknown) => {
        if (!(err instanceof ShellSessionError)) return false;
        assert.equal(err.code, "SESSION_LIMIT_EXCEEDED");
        assert.equal(err.activeSessionIds?.length, 8);
        for (const id of liveIds) {
          assert.ok(err.message.includes(id), `Error message missing active sessionId ${id}`);
        }
        return true;
      },
    );

    // A separate branch is NOT blocked by capBranch's 8 sessions.
    const otherBranch = await pm.startSession({
      ...OWNER,
      branchId: "br_independent",
      cwd,
      yieldMs: 1_000,
      command: 'echo "OTHER_OK"',
    });
    assert.equal(otherBranch.status, "exited");
    assert.match(otherBranch.output, /OTHER_OK/);

    // Reaping capBranch frees capacity immediately.
    const reaped = await pm.reapBranch(capBranch, { policy: "reap", graceMs: 100 });
    assert.equal(reaped.length, 8);
    assert.equal(pm.countRunningSessions(capBranch), 0);
  });

  it("preserves UTF-8-safe head+tail and tracks droppedBytes when output floods maxBufferedBytesPerSession", async (t) => {
    const cwd = makeWorkspace(t);
    const pm = makeManager(t, { maxBufferedBytesPerSession: 256 });

    const res = await pm.startSession({
      ...OWNER,
      cwd,
      yieldMs: 5_000,
      command: `${process.execPath} -e 'process.stdout.write("HEAD_MARK:" + "中".repeat(600) + ":TAIL_MARK")'`,
    });

    assert.equal(res.status, "exited");
    assert.equal(res.truncated, true);
    assert.ok(res.droppedBytes > 1_000, `Expected droppedBytes > 1000, got ${res.droppedBytes}`);
    assert.match(res.output, /^HEAD_MARK:/);
    assert.match(res.output, /:TAIL_MARK$/);
    assert.match(res.output, /bytes dropped from middle/);
    assert.equal(
      res.output.includes("\uFFFD"),
      false,
      "UTF-8 head+tail truncation must never split multi-byte characters",
    );
  });

  it("handles split multi-byte UTF-8 across yield boundaries, background mortality, SESSION_BUSY, lost sessions, and spawn failures", async (t) => {
    const cwd = makeWorkspace(t);
    const pm = makeManager(t);

    // 1. Multi-byte UTF-8 character ("中" = 0xE4 0xB8 0xAD) split across yield boundary!
    const utf8Start = await pm.startSession({
      ...OWNER,
      cwd,
      yieldMs: 120,
      command: `${process.execPath} -e 'process.stdout.write(Buffer.from([0x41, 0xe4, 0xb8])); setTimeout(() => { process.stdout.write(Buffer.from([0xad, 0x42])); }, 220);'`,
    });
    assert.equal(utf8Start.status, "running");
    assert.equal(utf8Start.output, "A");
    assert.equal(utf8Start.output.includes("\uFFFD"), false);

    const utf8End = await pm.continueSession({
      ...OWNER,
      sessionId: utf8Start.sessionId,
    });
    assert.equal(utf8End.status, "exited");
    assert.equal(utf8End.output, "中B");
    assert.equal(utf8End.output.includes("\uFFFD"), false);

    // 2. Background mortality timer kills yielded session even if nobody calls continueSession.
    const bgTimed = await pm.startSession({
      ...OWNER,
      cwd,
      yieldMs: 60,
      hardTimeoutMs: 200,
      command: "sleep 30",
    });
    assert.equal(bgTimed.status, "running");
    assert.equal(
      await waitUntil(() => pm.getSessionState(bgTimed.sessionId) === "exited_uncollected", 1_500),
      true,
    );
    const collectedBgTimeout = await pm.continueSession({
      ...OWNER,
      sessionId: bgTimed.sessionId,
    });
    assert.equal(collectedBgTimeout.status, "terminated");
    assert.equal(collectedBgTimeout.timedOut, true);

    // 3. Concurrent continueSession on the same sessionId fails with SESSION_BUSY.
    const busyStart = await pm.startSession({
      ...OWNER,
      cwd,
      yieldMs: 60,
      command: "sleep 0.3",
    });
    assert.equal(busyStart.status, "running");
    const firstWait = pm.continueSession({
      ...OWNER,
      sessionId: busyStart.sessionId,
    });
    await assert.rejects(
      () =>
        pm.continueSession({
          ...OWNER,
          sessionId: busyStart.sessionId,
          yieldMs: 50,
        }),
      (err: unknown) => err instanceof ShellSessionError && err.code === "SESSION_BUSY",
    );
    const firstDone = await firstWait;
    assert.equal(firstDone.status, "exited");

    // 4. markLostSession (restart recovery) fails closed on wrong owner and reports SESSION_LOST to owner.
    pm.markLostSession({
      sessionId: "sh_lost_demo",
      identityId: OWNER.identityId,
      surfaceId: OWNER.surfaceId,
      branchId: OWNER.branchId,
      executionGeneration: OWNER.executionGeneration,
      command: "npm run dev",
      stdinMode: "closed",
    });
    assert.equal(pm.getSessionState("sh_lost_demo"), "lost");
    await assert.rejects(
      () => pm.continueSession({ ...OWNER, branchId: "br_wrong", sessionId: "sh_lost_demo" }),
      (err: unknown) => err instanceof ShellSessionError && err.code === "SESSION_AUTH_MISMATCH",
    );
    await assert.rejects(
      () => pm.continueSession({ ...OWNER, sessionId: "sh_lost_demo" }),
      (err: unknown) => err instanceof ShellSessionError && err.code === "SESSION_LOST",
    );

    // 5. Missing wrapper executable fails cleanly with SPAWN_FAILED (no unhandled error event).
    await assert.rejects(
      () =>
        pm.startSession({
          ...OWNER,
          cwd,
          command: "echo hi",
          wrapCommand: {
            file: "/nonexistent/ithaca-missing-binary",
            argsPrefix: [],
          },
        }),
      (err: unknown) => err instanceof ShellSessionError && err.code === "SPAWN_FAILED",
    );
  });
});
