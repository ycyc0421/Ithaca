import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import {
  assistantText,
  assistantToolCalls,
  BudgetExceededError,
  createCodingTools,
  createHarness,
  createPolicyEngine,
  createProjector,
  createToolRegistry,
  ensureIthacaHome,
  loadIthacaConfig,
  openSqliteStore,
  resolveIthacaPaths,
  ScriptedModelDriver,
  type HarnessEvent,
} from "../src/index.ts";
import type { ModelCallInput } from "../src/contracts/interfaces.ts";
import type { BranchRecord, Capability } from "../src/contracts/types.ts";
import { ProcessManager } from "../src/runtime/process-manager.ts";
import {
  allocateWorktree,
  captureWorkspaceFingerprint,
  detectWorkspaceEscape,
  harvestIsolatedWorktree,
  LARGE_FILE_THRESHOLD_BYTES,
  materializeIsolatedWorktree,
  removeWorktreeDirectory,
  sanitizedGitEnv,
  workspaceDeny,
} from "../src/workspace/index.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function runGitPlain(cwd: string, args: string[]): string {
  const res = spawnSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@local", "-c", "commit.gpgsign=false", ...args],
    { cwd, env: sanitizedGitEnv(), encoding: "utf8" },
  );
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPidDead(pid: number, timeoutMs = 1_500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return !isPidAlive(pid);
}

function makeSandbox(prefix = "ithaca-v24-core-") {
  const base = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project");
  mkdirSync(root, { recursive: true });
  const paths = resolveIthacaPaths({ workspaceRoot: root, env: { ITHACA_HOME: join(base, "home") } });
  ensureIthacaHome(paths);
  return { base, root, paths };
}

test("defaultYieldMs defaults to 30_000 across config, harness, shell tools, and ProcessManager", async () => {
  const { root, paths } = makeSandbox("ithaca-yield-");
  const config = loadIthacaConfig({ paths, env: {} });
  assert.equal(config.defaultYieldMs, 30_000);

  const store = openSqliteStore(paths.dbPath, { blobDir: paths.blobDir });
  cleanups.push(() => store.close());
  const { identity } = store.bootstrapIdentity({
    name: "Yield Test",
    systemPrompt: config.systemPrompt,
    workspaceRoot: root,
    config: { ...config.identityConfigBase, defaultModel: { provider: "test", modelId: "scripted" }, blobDir: paths.blobDir },
    defaultCapabilities: config.defaultCapabilities,
    budgetLimit: config.budgetLimit,
  });
  const policy = createPolicyEngine();
  const harness = createHarness({
    identityId: identity.id,
    workspaceRoot: root,
    homeDir: paths.homeDir,
    store,
    policy,
    projector: createProjector(policy),
    tools: createToolRegistry(),
    model: new ScriptedModelDriver(() => assistantText("ok")),
  });
  assert.equal(harness.getShellTrace().defaultYieldMs, 30_000);

  const s1Bash = createCodingTools().find(tool => tool.tool.name === "bash")!;
  assert.match(s1Bash.tool.description, /default 30000ms/);
  const s3Bash = createCodingTools({ shellSurface: "s3" }).find(tool => tool.tool.name === "bash")!;
  assert.match(s3Bash.tool.description, /30000ms/);

  const pm = new ProcessManager();
  assert.equal((pm as unknown as { defaultYieldMs: number }).defaultYieldMs, 30_000);
  await pm.reapAll(100);
  await harness.reapAllShellSessions();
});

test("active deadlineAt timer aborts in-flight bash, reaps child pgid, marks tool interrupted, and writes CLI result JSON", async () => {
  // 1. Harness-level: already-expired deadline throws BudgetExceededError without calling model.
  {
    const { root, paths } = makeSandbox("ithaca-dl-past-");
    const config = loadIthacaConfig({ paths, env: {} });
    const store = openSqliteStore(paths.dbPath, { blobDir: paths.blobDir });
    cleanups.push(() => store.close());
    const { identity, privateSurface } = store.bootstrapIdentity({
      name: "Deadline Past",
      systemPrompt: config.systemPrompt,
      workspaceRoot: root,
      config: { ...config.identityConfigBase, defaultModel: { provider: "test", modelId: "scripted" }, blobDir: paths.blobDir },
      defaultCapabilities: config.defaultCapabilities,
      budgetLimit: { ...config.budgetLimit, deadlineAt: Date.now() - 50 },
      workspaceMode: "direct",
    });
    const model = new ScriptedModelDriver(() => assistantText("should not run"));
    const policy = createPolicyEngine();
    const harness = createHarness({
      identityId: identity.id,
      workspaceRoot: root,
      homeDir: paths.homeDir,
      store,
      policy,
      projector: createProjector(policy),
      tools: createToolRegistry({ foregroundWriteMode: "auto_fold" }),
      model,
      runBudgetLimit: { ...config.budgetLimit, deadlineAt: Date.now() - 50 },
    });
    await assert.rejects(
      () => harness.submitUserMessage({ surfaceId: privateSurface.id, text: "hi" }),
      BudgetExceededError,
    );
    assert.equal(model.capturedCalls.length, 0);
    await harness.reapAllShellSessions();
  }

  // 2. Harness-level: active deadlineAt timer aborts in-flight `sleep 30` promptly, reaps pgid, closes tool as "interrupted".
  {
    const { root, paths } = makeSandbox("ithaca-dl-inflight-");
    const config = loadIthacaConfig({ paths, env: {} });
    const store = openSqliteStore(paths.dbPath, { blobDir: paths.blobDir });
    cleanups.push(() => store.close());
    const pidFile = join(root, "child.pid");
    const deadlineAt = Date.now() + 300;
    const { identity, mainBranch, privateSurface } = store.bootstrapIdentity({
      name: "Deadline Inflight",
      systemPrompt: config.systemPrompt,
      workspaceRoot: root,
      config: { ...config.identityConfigBase, defaultModel: { provider: "test", modelId: "scripted" }, blobDir: paths.blobDir },
      defaultCapabilities: config.defaultCapabilities,
      budgetLimit: { ...config.budgetLimit, deadlineAt },
      workspaceMode: "direct",
    });
    const model = new ScriptedModelDriver(() => assistantText("done"));
    model.enqueueForRole("main", assistantToolCalls([{
      name: "bash",
      arguments: { command: `echo $$ > ${JSON.stringify(pidFile)}; exec sleep 30` },
    }]));
    const policy = createPolicyEngine();
    const harness = createHarness({
      identityId: identity.id,
      workspaceRoot: root,
      homeDir: paths.homeDir,
      store,
      policy,
      projector: createProjector(policy),
      tools: createToolRegistry({ foregroundWriteMode: "auto_fold" }),
      model,
      runBudgetLimit: { ...config.budgetLimit, deadlineAt },
    });

    await assert.rejects(
      () => harness.submitUserMessage({ surfaceId: privateSurface.id, text: "sleep long" }),
      BudgetExceededError,
    );
    const finishedAt = Date.now();
    assert.ok(finishedAt - deadlineAt < 500, `expected abort shortly after deadlineAt, delta=${finishedAt - deadlineAt}ms`);

    assert.equal(existsSync(pidFile), true, "in-flight bash should have started before deadlineAt");
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    assert.equal(await waitForPidDead(childPid, 1_000), true, `child pid ${childPid} should be reaped`);
    assert.deepEqual(store.listOpenToolInvocations(mainBranch.id), []);
    const projInput = store.getBranchProjectionInput(mainBranch.id, { modelTools: [] });
    const invocations = Object.values(projInput.toolInvocationsByAssistantEvent).flat();
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0]!.toolName, "bash");
    assert.equal(invocations[0]!.status, "interrupted");
    assert.equal(store.getBranch(mainBranch.id)!.runStatus, "idle");
    await harness.reapAllShellSessions();
  }

  // 3. CLI end-to-end: `src/cli/main.ts --task ... --deadline-ms ... --result-json ...` writes budget_exceeded JSON cleanly.
  {
    const { base, root, paths } = makeSandbox("ithaca-dl-cli-");
    const pidFile = join(root, "cli-child.pid");
    let serverCalls = 0;
    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        serverCalls++;
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (serverCalls === 1) {
          res.end([
            `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_sleep", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: `echo $$ > ${JSON.stringify(pidFile)}; exec sleep 30` }) } }] }, finish_reason: null }] })}`,
            `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } })}`,
            "data: [DONE]",
            "",
          ].join("\n\n"));
        } else {
          res.end([
            `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "unexpected" }, finish_reason: null }] })}`,
            `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 25, completion_tokens: 4, total_tokens: 29 } })}`,
            "data: [DONE]",
            "",
          ].join("\n\n"));
        }
      });
    });
    await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => srv.close());
    const port = (srv.address() as { port: number }).port;
    writeFileSync(paths.configPath, JSON.stringify({
      defaultModel: "mock/mock-model",
      providers: {
        mock: {
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${port}/v1`,
          allowKeyless: true,
          models: ["mock-model"],
        },
      },
    }));

    const resultPath = join(base, "ithaca-result.json");
    const cliStartedAt = Date.now();
    const { exitCode, stderr } = await new Promise<{ exitCode: number | null; stderr: string }>((resolve) => {
      const errChunks: Buffer[] = [];
      const proc = spawn(
        process.execPath,
        [
          "src/cli/main.ts",
          "--workspace", root,
          "--foreground-mode", "direct",
          "--foreground-write", "auto_fold",
          "--task", "Run long command",
          "--deadline-ms", "1500",
          "--result-json", resultPath,
        ],
        {
          env: { ITHACA_HOME: paths.homeDir, HOME: base, PATH: process.env.PATH },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      proc.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
      proc.on("exit", code => resolve({ exitCode: code, stderr: Buffer.concat(errChunks).toString("utf8") }));
    });
    const cliElapsedMs = Date.now() - cliStartedAt;
    assert.equal(exitCode, 1, `expected exit 1, stderr=${stderr}`);
    assert.ok(cliElapsedMs < 10_000, `CLI should abort well before 30s sleep, elapsed=${cliElapsedMs}ms`);
    assert.equal(existsSync(resultPath), true, "ithaca-result.json must be written on deadline abort");

    const report = JSON.parse(readFileSync(resultPath, "utf8")) as {
      ok: boolean;
      terminalReason: string;
      usage: { modelCalls: number };
      calls: Array<{ startedAt?: number; at: number }>;
    };
    assert.equal(report.ok, false);
    assert.equal(report.terminalReason, "budget_exceeded");
    assert.equal(serverCalls, 1, "deadline should abort in-flight bash before a second model turn");
    assert.equal(report.usage.modelCalls, 1);
    assert.equal(report.calls.length, report.usage.modelCalls);
    assert.equal(typeof report.calls[0]!.startedAt, "number");
    assert.ok(report.calls[0]!.startedAt! <= report.calls[0]!.at);

    assert.equal(existsSync(pidFile), true, "bash command should have spawned before deadline");
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    assert.equal(await waitForPidDead(childPid, 1_000), true, `CLI child pid ${childPid} should be reaped`);
  }
});

test("nested <subdir>/.git orphan baseline is T10/T11-sound under both worktree_copy and git_worktree", () => {
  const { root, paths } = makeSandbox("ithaca-nested-git-");
  const store = openSqliteStore(paths.dbPath, { blobDir: paths.blobDir });
  cleanups.push(() => store.close());
  const defaultCapabilities: Capability[] = [
    { kind: "fs.read", roots: ["."], deny: [".private", ".ithaca", "**/.env", "**/.env.*"] },
    { kind: "fs.write", roots: ["."], mode: "stage_patch" },
    { kind: "exec.bash", network: true },
  ];
  const { identity, mainBranch, privateSurface } = store.bootstrapIdentity({
    name: "Nested Git",
    systemPrompt: "sys",
    workspaceRoot: root,
    config: {
      forkMode: "model_assisted",
      defaultModel: { provider: "test", modelId: "m" },
      compaction: { softLimitTokens: 1000, keepRecentTokens: 200, hardReserveTokens: 200 },
      zone0MemoryBudgetTokens: 200,
      forkContextBudgetTokens: 200,
      maxConcurrentWork: 2,
      inlineReadMaxRounds: 1,
      inlineReadMaxBytes: 4096,
      artifactInlineMaxBytes: 4096,
      blobDir: paths.blobDir,
      durability: "normal",
    },
    defaultCapabilities,
    budgetLimit: { maxTokens: 100_000, maxTurns: 10, maxDepth: 2 },
  });
  store.appendEvent({
    identityId: identity.id,
    surfaceId: privateSurface.id,
    branchId: mainBranch.id,
    kind: "user",
    evidenceKind: "user_statement",
    payload: { text: "nested git setup" },
    audience: privateSurface.allowedScopes,
    secrecy: [],
  });
  const anchor = store.createAnchor(mainBranch.id, "files");

  // No top-level root/.git; only nested generals_agent/.git and a revoked nested repo.
  writeFile(root, "make_submission.sh", "#!/bin/sh\necho script\n");
  writeFile(root, "generals_agent/bot.py", "def step():\n    return 'v1'\n");
  writeFile(root, "generals_agent/strategy.py", "WEIGHT = 1\n");
  writeFile(root, "generals_agent/secret.py", "T11_REVOKED_SECRET_TOKEN = 'nope'\n");
  writeFile(root, "generals_agent/.env", "API_SECRET=SUPER_PRIVATE_ENV\n");
  writeFile(root, "generals_agent/history-only.secret", "HISTORICAL_DELETED_SECRET_BLOB_777\n");
  runGitPlain(join(root, "generals_agent"), ["init", "-q"]);
  runGitPlain(join(root, "generals_agent"), ["add", "-A"]);
  runGitPlain(join(root, "generals_agent"), ["commit", "-q", "-m", "initial-with-secret"]);
  rmSync(join(root, "generals_agent/history-only.secret"));
  runGitPlain(join(root, "generals_agent"), ["add", "-A"]);
  runGitPlain(join(root, "generals_agent"), ["commit", "-q", "-m", "remove-historical-secret"]);
  // Add an untracked large binary (>16 MiB) inside the nested repo to verify subdirLargeFiles exclusion.
  writeFileSync(join(root, "generals_agent/weights.bin"), Buffer.alloc(LARGE_FILE_THRESHOLD_BYTES + 1024, 0x42));

  writeFile(root, "revoked_repo/private.py", "REVOKED_REPO_DATA = 1\n");
  runGitPlain(join(root, "revoked_repo"), ["init", "-q"]);
  runGitPlain(join(root, "revoked_repo"), ["add", "-A"]);
  runGitPlain(join(root, "revoked_repo"), ["commit", "-q", "-m", "revoked-init"]);

  store.revokeScopes(identity.id, ["path:generals_agent/secret.py", "path:revoked_repo"]);
  const revokedIdentity = store.getIdentity(identity.id)!;
  const sourceNestedHead = runGitPlain(join(root, "generals_agent"), ["rev-parse", "HEAD"]).trim();
  const sourceNestedStatus = runGitPlain(join(root, "generals_agent"), ["status", "--porcelain"]);

  for (const requestedMode of ["worktree_copy", "git_worktree"] as const) {
    const branchId = `br_nested_${requestedMode}`;
    const wt = allocateWorktree(root, branchId, { ithacaHome: paths.homeDir });
    cleanups.push(() => removeWorktreeDirectory(wt, branchId));
    const branch: BranchRecord = store.forkFromAnchor({
      id: branchId,
      identityId: identity.id,
      surfaceId: privateSurface.id,
      anchorId: anchor.id,
      role: "work",
      goal: `nested git test (${requestedMode})`,
      capabilities: defaultCapabilities,
      workspaceMode: requestedMode,
      workspaceRef: wt,
      secrecyCeiling: privateSurface.allowedScopes,
      taint: [],
      budgetLimit: { maxTokens: 100_000, maxTurns: 10, maxDepth: 1 },
      forkContext: {
        goal: `nested git test (${requestedMode})`,
        injectedCardIds: [],
        injectedCardSnippets: [],
        staleWarnings: [],
      },
    });
    const deny = workspaceDeny(revokedIdentity, branch.capabilities);
    const beforeFingerprint = captureWorkspaceFingerprint(root, deny);

    const manifest = materializeIsolatedWorktree({
      branch,
      store,
      workspaceRoot: root,
      sourceRoot: root,
      capabilities: branch.capabilities,
      identity: revokedIdentity,
      deny,
      overlay: {},
      requestedMode,
    });

    assert.equal(manifest.backend, requestedMode);
    assert.equal(existsSync(join(wt, ".git")), requestedMode === "git_worktree");
    assert.equal(existsSync(join(wt, "generals_agent/.git")), true);
    assert.equal(existsSync(join(wt, "generals_agent/secret.py")), false);
    assert.equal(existsSync(join(wt, "generals_agent/.env")), false);
    assert.equal(existsSync(join(wt, "revoked_repo")), false);

    const nestedDir = join(wt, "generals_agent");
    assert.equal(runGitPlain(nestedDir, ["rev-list", "--count", "HEAD"]).trim(), "1");
    assert.notEqual(runGitPlain(nestedDir, ["rev-parse", "HEAD"]).trim(), sourceNestedHead);
    assert.equal(existsSync(join(nestedDir, "weights.bin")), true);
    assert.equal(runGitPlain(nestedDir, ["ls-files", "weights.bin"]).trim(), "");

    // Inspect every object in the orphan nested repo for zero secret/revoked leakage.
    const nestedObjects = runGitPlain(nestedDir, ["rev-list", "--objects", "--all"]);
    assert.doesNotMatch(nestedObjects, /history-only\.secret|secret\.py|\.env/);
    for (const line of nestedObjects.split("\n")) {
      const sha = line.trim().split(/\s+/)[0];
      if (!sha) continue;
      if (runGitPlain(nestedDir, ["cat-file", "-t", sha]).trim() === "blob") {
        const blob = runGitPlain(nestedDir, ["cat-file", "-p", sha]);
        assert.doesNotMatch(blob, /HISTORICAL_DELETED_SECRET_BLOB_777|T11_REVOKED_SECRET_TOKEN|SUPER_PRIVATE_ENV/);
      }
    }

    if (requestedMode === "git_worktree") {
      assert.equal(runGitPlain(wt, ["rev-list", "--count", "HEAD"]).trim(), "1");
      assert.equal(runGitPlain(wt, ["ls-files", "generals_agent/bot.py"]).trim(), "generals_agent/bot.py");
    }

    // Edit bot.py and verify `git -C <wt>/generals_agent diff --binary -- bot.py` works.
    writeFile(wt, "generals_agent/bot.py", "def step():\n    return 'v2'\n");
    const patch = runGitPlain(nestedDir, ["diff", "--binary", "--", "bot.py"]);
    assert.match(patch, /diff --git a\/bot\.py b\/bot\.py/);
    assert.match(patch, /-    return 'v1'/);
    assert.match(patch, /\+    return 'v2'/);

    // Harvest must collect ONLY generals_agent/bot.py (zero .git files) and zero workspace escape.
    const harvested = harvestIsolatedWorktree(
      { branch, store, workspaceRoot: root, capabilities: branch.capabilities, deny },
      manifest,
    );
    assert.deepEqual(
      harvested.map(p => [p.relativePath, p.operation]),
      [["generals_agent/bot.py", "modify"]],
    );
    const afterFingerprint = captureWorkspaceFingerprint(root, deny);
    assert.deepEqual(detectWorkspaceEscape(beforeFingerprint, afterFingerprint), {
      escaped: false,
      touchedPaths: [],
    });

    // Source nested repo must remain completely untouched.
    assert.equal(runGitPlain(join(root, "generals_agent"), ["rev-parse", "HEAD"]).trim(), sourceNestedHead);
    assert.equal(runGitPlain(join(root, "generals_agent"), ["status", "--porcelain"]), sourceNestedStatus);

    // Nested fork from a git_worktree parent on a rootless-git workspace still gets generals_agent/.git.
    if (requestedMode === "git_worktree") {
      const childId = "br_nested_child";
      const childWt = allocateWorktree(root, childId, { ithacaHome: paths.homeDir });
      cleanups.push(() => removeWorktreeDirectory(childWt, childId));
      const childBranch = store.forkFromAnchor({
        id: childId,
        identityId: identity.id,
        surfaceId: privateSurface.id,
        anchorId: anchor.id,
        role: "work",
        goal: "nested child git test",
        capabilities: defaultCapabilities,
        workspaceMode: "git_worktree",
        workspaceRef: childWt,
        secrecyCeiling: privateSurface.allowedScopes,
        taint: [],
        budgetLimit: { maxTokens: 100_000, maxTurns: 10, maxDepth: 0 },
        forkContext: { goal: "nested child git test", injectedCardIds: [], injectedCardSnippets: [], staleWarnings: [] },
      });
      materializeIsolatedWorktree({
        branch: childBranch,
        store,
        workspaceRoot: root,
        sourceRoot: wt,
        parentManifest: manifest,
        capabilities: childBranch.capabilities,
        identity: revokedIdentity,
        deny,
        overlay: {},
        requestedMode: "git_worktree",
      });
      assert.equal(existsSync(join(childWt, "generals_agent/.git")), true);
      assert.equal(runGitPlain(join(childWt, "generals_agent"), ["rev-list", "--count", "HEAD"]).trim(), "1");
      // Even though parent wt had uncommitted v2, child's nested .git HEAD baseline stays at original v1 so cumulative diff applies cleanly!
      writeFile(childWt, "generals_agent/bot.py", "def step():\n    return 'v3'\n");
      const cumulativePatch = runGitPlain(join(childWt, "generals_agent"), ["diff", "--binary", "--", "bot.py"]);
      assert.match(cumulativePatch, /-    return 'v1'/);
      assert.match(cumulativePatch, /\+    return 'v3'/);
      assert.equal(removeWorktreeDirectory(childWt, childId), true);
    }

    // Cleanup removes nested .git read-only objects cleanly.
    assert.equal(removeWorktreeDirectory(wt, branchId), true);
    assert.equal(existsSync(wt), false);
  }
});

test("model_usage emits startedAt <= at and concurrent background worktree_copy forks overlap with main", async () => {
  const { root, paths } = makeSandbox("ithaca-overlap-");
  const config = loadIthacaConfig({ paths, env: {} });
  const store = openSqliteStore(paths.dbPath, { blobDir: paths.blobDir });
  cleanups.push(() => store.close());
  const { identity, mainBranch, privateSurface } = store.bootstrapIdentity({
    name: "Overlap Test",
    systemPrompt: config.systemPrompt,
    workspaceRoot: root,
    config: { ...config.identityConfigBase, forkMode: "model_assisted", defaultModel: { provider: "test", modelId: "scripted" }, blobDir: paths.blobDir },
    defaultCapabilities: config.defaultCapabilities,
    budgetLimit: config.budgetLimit,
    workspaceMode: "direct",
  });

  const bothWorkersInModel = Promise.withResolvers<void>();
  const mainInSecondCall = Promise.withResolvers<void>();
  const releaseWorkers = Promise.withResolvers<void>();
  let workersEntered = 0;
  let mainTurn = 0;
  const workerTurns = new Map<string, number>();

  const model = new ScriptedModelDriver(async (input: ModelCallInput) => {
    if (input.role === "main") {
      mainTurn++;
      if (mainTurn === 1) {
        return assistantToolCalls([
          { name: "fork", arguments: { goal: "Write alpha marker", mode: "background", deliverPaths: ["alpha.marker"] } },
          { name: "fork", arguments: { goal: "Write beta marker", mode: "background", deliverPaths: ["beta.marker"] } },
        ]);
      }
      if (mainTurn === 2) {
        mainInSecondCall.resolve();
        await bothWorkersInModel.promise;
        // Ensure a measurable overlap window across main + both workers' model calls.
        await new Promise(resolve => setTimeout(resolve, 40));
        releaseWorkers.resolve();
        return assistantText("Dispatched both background workers.");
      }
      return assistantText("All background workers completed.");
    }

    const turn = (workerTurns.get(input.branch.id) ?? 0) + 1;
    workerTurns.set(input.branch.id, turn);
    const isAlpha = input.branch.goal?.includes("alpha") ?? false;
    if (turn === 1) {
      workersEntered++;
      if (workersEntered === 2) bothWorkersInModel.resolve();
      await mainInSecondCall.promise;
      await releaseWorkers.promise;
      await new Promise(resolve => setTimeout(resolve, 25));
      return assistantToolCalls([{
        name: "write",
        arguments: {
          path: isAlpha ? "alpha.marker" : "beta.marker",
          content: isAlpha ? "alpha-ok\n" : "beta-ok\n",
        },
      }]);
    }
    return assistantText(isAlpha ? "Alpha finished." : "Beta finished.");
  });

  const policy = createPolicyEngine();
  const harness = createHarness({
    identityId: identity.id,
    workspaceRoot: root,
    homeDir: paths.homeDir,
    store,
    policy,
    projector: createProjector(policy),
    tools: createToolRegistry({ foregroundWriteMode: "auto_fold", workWorkspaceMode: "worktree_copy" }),
    model,
    workWorkspaceMode: "worktree_copy",
    proposalJoinMode: "auto_clean",
    autoProposeBackground: true,
  });

  const usageCalls: Array<Extract<HarnessEvent, { type: "model_usage" }>> = [];
  harness.onEvent(event => {
    if (event.type === "model_usage") usageCalls.push(event);
  });

  await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Run two concurrent background forks" });
  await harness.waitForBackgroundWork();

  assert.equal(readFileSync(join(root, "alpha.marker"), "utf8"), "alpha-ok\n");
  assert.equal(readFileSync(join(root, "beta.marker"), "utf8"), "beta-ok\n");

  // Every model_usage event has startedAt <= at.
  assert.ok(usageCalls.length >= 6);
  for (const call of usageCalls) {
    assert.equal(typeof call.startedAt, "number");
    assert.ok(call.startedAt! > 0);
    assert.ok(call.startedAt! <= call.at, `expected startedAt (${call.startedAt}) <= at (${call.at})`);
  }

  // Fork trace [startedAt, completedAt] intervals overlap between the two concurrent background workers.
  const traces = harness.getForkTrace();
  assert.equal(traces.length, 2);
  const [traceA, traceB] = traces;
  assert.ok(traceA!.parentWait.startedAt !== null && traceA!.parentWait.completedAt !== null);
  assert.ok(traceB!.parentWait.startedAt !== null && traceB!.parentWait.completedAt !== null);
  const branchOverlapMs =
    Math.min(traceA!.parentWait.completedAt!, traceB!.parentWait.completedAt!) -
    Math.max(traceA!.parentWait.startedAt!, traceB!.parentWait.startedAt!);
  assert.ok(branchOverlapMs > 0, `expected overlapping worker branch lifetimes, got ${branchOverlapMs}ms`);
  assert.ok(traceA!.parentWait.parentChildOverlapMs > 0, "expected positive parentChildOverlapMs for worker A");
  assert.ok(traceB!.parentWait.parentChildOverlapMs > 0, "expected positive parentChildOverlapMs for worker B");

  // Model call [startedAt, at] intervals overlap between main's 2nd call and both workers' 1st calls, and between workers.
  const mainCalls = usageCalls.filter(c => c.branchId === mainBranch.id);
  const workerACall = usageCalls.find(c => c.branchId === traceA!.branchId)!;
  const workerBCall = usageCalls.find(c => c.branchId === traceB!.branchId)!;
  const mainSecondCall = mainCalls[1]!;
  const intervalOverlap = (x: { startedAt?: number; at: number }, y: { startedAt?: number; at: number }) =>
    Math.min(x.at, y.at) - Math.max(x.startedAt!, y.startedAt!);
  assert.ok(intervalOverlap(mainSecondCall, workerACall) > 0, "expected main call to overlap worker A call");
  assert.ok(intervalOverlap(mainSecondCall, workerBCall) > 0, "expected main call to overlap worker B call");
  assert.ok(intervalOverlap(workerACall, workerBCall) > 0, "expected worker A and worker B calls to overlap");

  // Also verify !bwrapRemapped fork_context guidance mentions $PWD/... and bash vs file tool remapping.
  const childProjected = model.capturedCalls.find(call => call.branch.role === "work")!;
  const childMessages = JSON.stringify(childProjected.projected.context.messages);
  assert.match(childMessages, /Use relative paths or \$PWD\/\.\.\. in your isolated working directory/);
  assert.match(childMessages, /file tools remap parent workspace paths here, but bash does not/);

  await harness.reapAllShellSessions();
});
