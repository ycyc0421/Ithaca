import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  assistantText, assistantToolCalls, createHarness, createPolicyEngine, createProjector, createToolRegistry,
  ensureIthacaHome, loadIthacaConfig, openSqliteStore, resolveIthacaPaths, ScriptedModelDriver,
  type HarnessHooks,
} from "../src/index.ts";
import { DeskService } from "../src/server/desks.ts";
import { createProcessManager } from "../src/runtime/process-manager.ts";
import { selectWorktreeBaseDir } from "../src/workspace/index.ts";
import type { ModelCallInput } from "../src/contracts/interfaces.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(options: {
  shellSurface?: "s1" | "s2" | "s3";
  mainMode?: "direct" | "worktree_copy" | "git_worktree";
  workMode?: "direct" | "worktree_copy" | "git_worktree";
  enableScratch?: boolean;
  variant?: "a_baseline" | "b_unrestricted" | "c1_inherit" | "c2_cost" | "d_lightweight" | "e_parallel";
  promptLocation?: "tool" | "system";
  disableOptionalFork?: boolean;
  joinMode?: "auto_clean" | "review";
  unattendedExitPolicy?: "none" | "advisory_audit" | "verified_audit";
  hooks?: HarnessHooks;
  model?: ScriptedModelDriver;
} = {}) {
  const base = mkdtempSync(join(tmpdir(), "ithaca-v24-integration-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project");
  mkdirSync(root);
  const paths = resolveIthacaPaths({ workspaceRoot: root, env: { ITHACA_HOME: join(base, "home") } });
  ensureIthacaHome(paths);
  const config = loadIthacaConfig({ paths, env: {} });
  const store = openSqliteStore(paths.dbPath, { blobDir: paths.blobDir });
  cleanups.push(() => store.close());
  const { identity, mainBranch, privateSurface } = store.bootstrapIdentity({
    name: "Integration test", systemPrompt: config.systemPrompt, workspaceRoot: root,
    config: { ...config.identityConfigBase, forkMode: "model_assisted", defaultModel: { provider: "test", modelId: "scripted" }, blobDir: paths.blobDir },
    defaultCapabilities: config.defaultCapabilities, budgetLimit: config.budgetLimit,
    workspaceMode: options.mainMode ?? "direct",
  });
  const model = options.model ?? new ScriptedModelDriver(() => assistantText("Done"));
  const policy = createPolicyEngine();
  const workMode = options.workMode ?? "worktree_copy";
  const harness = createHarness({
    identityId: identity.id, workspaceRoot: root, homeDir: paths.homeDir, store, model, policy, projector: createProjector(policy),
    tools: createToolRegistry({
      foregroundWriteMode: "auto_fold", workWorkspaceMode: workMode, shellSurface: options.shellSurface,
      enableScratch: options.enableScratch, forkPromptVariant: options.variant,
      forkPromptLocation: options.promptLocation, disableOptionalFork: options.disableOptionalFork,
    }),
    hooks: options.hooks,
    workWorkspaceMode: workMode, proposalJoinMode: options.joinMode ?? "auto_clean",
    autoProposeBackground: true, shellSurface: options.shellSurface, enableScratch: options.enableScratch,
    unattendedExitPolicy: options.unattendedExitPolicy,
    forkPromptVariant: options.variant, forkPromptLocation: options.promptLocation,
  });
  return { root, paths, store, identity, mainBranch, surface: privateSurface, model, harness };
}

function sessionIds(input: ModelCallInput): string[] {
  return [...JSON.stringify(input.projected.context.messages).matchAll(/sessionId: (sh_[a-zA-Z0-9]+)/g)]
    .map(match => match[1]!);
}

function toolTexts(store: ReturnType<typeof openSqliteStore>, branchId: string): string[] {
  const branch = store.getBranch(branchId)!;
  const ancestry = branch.headEventId ? store.getAncestry(branch.headEventId) : [];
  return ancestry.filter(event => event.kind === "tool_result").map(event => {
    const message = (event.payload as { message: { content: Array<{ text?: string }> } }).message;
    return message.content.map(block => block.text ?? "").join("\n");
  });
}

test("S1, S2 and S3 yield, continue, spill unread output, and deliver each exit notice once", async () => {
  for (const shellSurface of ["s1", "s2", "s3"] as const) {
    let mainCalls = 0;
    const model = new ScriptedModelDriver((input: ModelCallInput) => {
      if (input.role !== "main") return assistantText("Done");
      const ids = sessionIds(input);
      const background = shellSurface === "s2" ? { background: true as const } : null;
      if (mainCalls++ === 0) return assistantToolCalls([{
        name: "bash", arguments: { command: "sleep 0.04", yieldMs: 10, ...(background ?? {}) },
      }]);
      if (mainCalls === 2) return assistantToolCalls([{
        name: "bash", arguments: { command: "sleep 0.2; printf unread-shell-output", yieldMs: 10, ...(background ?? {}) },
      }]);
      if (mainCalls === 3) return assistantToolCalls([{
        name: "bash", arguments: { command: "sleep 0.5", yieldMs: 10, ...(background ?? {}) },
      }]);
      if (mainCalls === 4 && shellSurface !== "s3") return assistantToolCalls([{
        name: "bash", arguments: { sessionId: ids.at(-1)! },
      }]);
      if (mainCalls === 4) return assistantToolCalls([{ name: "bash", arguments: { command: "true", yieldMs: 10 } }]);
      if (mainCalls === 5) return assistantToolCalls([{ name: "bash", arguments: { command: "true", yieldMs: 10 } }]);
      return assistantText("Finished");
    });
    const { store, surface, mainBranch, harness } = fixture({ shellSurface, model });
    await harness.submitUserMessage({ surfaceId: surface.id, text: "exercise shell sessions" });
    const texts = toolTexts(store, mainBranch.id);
    assert.ok(texts.some(text => /session sh_.* exited 0/.test(text)), shellSurface);
    const unreadNotices = texts.flatMap(text => text.match(/unread output -> artifact:ar_[a-zA-Z0-9_-]+/g) ?? []);
    if (shellSurface === "s1") {
      assert.ok(unreadNotices.length <= 1, texts.join("\n---\n"));
      if (unreadNotices.length) {
        const spillRef = unreadNotices[0]!.match(/artifact:(ar_[a-zA-Z0-9_-]+)/)![1]!;
        assert.equal(store.readArtifactContent(spillRef), "unread-shell-output");
      }
    }
    await harness.reapAllShellSessions();
  }

  let releaseContinuation!: () => void;
  let continuationReached!: () => void;
  const continuationGate = new Promise<void>(resolve => { releaseContinuation = resolve; });
  const reachedContinuation = new Promise<void>(resolve => { continuationReached = resolve; });
  let call = 0;
  let activeSession = "";
  const model = new ScriptedModelDriver(async input => {
    if (input.role !== "main") return assistantText("Done");
    if (call++ === 0) return assistantToolCalls([{
      name: "bash", arguments: { command: "sleep 5; printf should-not-run > killed.txt", yieldMs: 30 },
    }]);
    if (call === 2) {
      activeSession = sessionIds(input).at(-1)!;
      continuationReached();
      await continuationGate;
      return assistantToolCalls([{ name: "bash", arguments: { sessionId: activeSession } }]);
    }
    return assistantText("The revoked session was blocked.");
  });
  const { store, root, surface, mainBranch, harness } = fixture({ model });
  const run = harness.submitUserMessage({ surfaceId: surface.id, text: "start a revocable session" });
  await reachedContinuation;
  const revoked = harness.revokeScopes(["cap:bash"]);
  assert.equal(revoked.policyVersion > 0, true);
  releaseContinuation();
  await run;
  assert.equal(existsSync(join(root, "killed.txt")), false);
  assert.match(toolTexts(store, mainBranch.id).at(-1) ?? "", /Tool bash is not available|Policy denied bash/);
  await harness.reapAllShellSessions();
});

test("fork prompt variants, system placement, and the no-fork control match their configured surface", () => {
  const baseline = fixture({ variant: "a_baseline" });
  const baselineDescription = baseline.harness.project(baseline.mainBranch.id).context.tools?.find(tool => tool.name === "fork")?.description ?? "";
  assert.match(baselineDescription, /Handle normal work directly; fork only to isolate heavy exploration or independent sub-tasks/);

  const unrestricted = fixture({ variant: "b_unrestricted" });
  const unrestrictedDescription = unrestricted.harness.project(unrestricted.mainBranch.id).context.tools?.find(tool => tool.name === "fork")?.description ?? "";
  assert.doesNotMatch(unrestrictedDescription, /self-contained|Handle normal work directly/);

  const system = fixture({ variant: "e_parallel", promptLocation: "system" });
  const projected = system.harness.project(system.mainBranch.id);
  const forkDescription = projected.context.tools?.find(tool => tool.name === "fork")?.description ?? "";
  assert.doesNotMatch(forkDescription, /inherits your current context|Use background mode/);
  assert.match(JSON.stringify(projected), /Use background mode when you have independent work to continue/);

  const noFork = fixture({ disableOptionalFork: true });
  assert.ok(!noFork.harness.project(noFork.mainBranch.id).context.tools?.some(tool => tool.name === "fork"));
});

test("isolated fork deliverPaths publish only selected edits and preserve report-only work", async () => {
  const { root, store, surface, mainBranch, model, harness } = fixture();
  writeFileSync(join(root, "wal.py"), "before\n");
  model.enqueueForRole("main", assistantToolCalls([{ name: "fork", arguments: { goal: "Inspect and update", deliverPaths: [] } }]));
  model.enqueueForRole("work",
    assistantToolCalls([
      { name: "edit", arguments: { path: "wal.py", oldText: "before", newText: "report-only" } },
      { name: "write", arguments: { path: "test_wal.py", content: "temporary" } },
    ]), assistantText("The report-only checks passed."),
  );
  await harness.submitUserMessage({ surfaceId: surface.id, text: "run a report-only isolated check" });
  assert.equal(readFileSync(join(root, "wal.py"), "utf8"), "before\n");
  assert.equal(existsSync(join(root, "test_wal.py")), false);
  assert.match(toolTexts(store, mainBranch.id).join("\n"), /report-only checks passed/);

  model.enqueueForRole("main", assistantToolCalls([{ name: "fork", arguments: { goal: "Update the allowlisted file", deliverPaths: ["wal.py"] } }]));
  model.enqueueForRole("work",
    assistantToolCalls([
      { name: "edit", arguments: { path: "wal.py", oldText: "before", newText: "selected" } },
      { name: "write", arguments: { path: "test_wal.py", content: "temporary" } },
    ]), assistantText("Only the selected file is ready."),
  );
  await harness.submitUserMessage({ surfaceId: surface.id, text: "deliver only wal.py" });
  assert.equal(readFileSync(join(root, "wal.py"), "utf8"), "selected\n");
  assert.equal(existsSync(join(root, "test_wal.py")), false);
});

test("parallel isolated forks overlap and hold conflicting auto-joins with staged diff artifacts", async () => {
  let started = 0;
  let maxStarted = 0;
  const model = new ScriptedModelDriver(async input => {
    if (input.role === "main") return assistantText("Both reports arrived.");
    if (input.branch.role !== "work") return assistantText("Done");
    if (input.branch.headEventId && JSON.stringify(input.projected.context.messages).includes("toolResult")) {
      return assistantText("Updated the shared file.");
    }
    started++;
    maxStarted = Math.max(maxStarted, started);
    await new Promise(resolve => setTimeout(resolve, 120));
    started--;
    const value = input.branch.goal?.includes("first") ? "first" : "second";
    return assistantToolCalls([{ name: "write", arguments: { path: "shared.txt", content: value } }]);
  });
  const { store, identity, surface, mainBranch, model: scripted, harness } = fixture({ model });
  scripted.enqueueForRole("main", assistantToolCalls([
    { name: "fork", arguments: { goal: "first writer" } },
    { name: "fork", arguments: { goal: "second writer" } },
  ]));
  const startedAt = Date.now();
  await harness.submitUserMessage({ surfaceId: surface.id, text: "run two independent checks" });
  assert.ok(Date.now() - startedAt >= 110);
  assert.ok(maxStarted >= 2);
  const traces = harness.getForkTrace();
  assert.equal(traces.length, 2);
  assert.ok(traces.every(trace => trace.parentWait.parentChildOverlapMs > 0));
  const results = toolTexts(store, mainBranch.id);
  assert.equal(results.filter(text => /staged diff: artifact:ar_[a-zA-Z0-9_-]+/.test(text)).length, 2);
  assert.equal(store.listProposals(identity.id, { status: "open" }).length, 2);
  assert.equal(existsSync(join(store.getBranch(mainBranch.id)!.workspaceRef ?? "", "shared.txt")), false);
});

test("unattended task drains background fork delivery and records decomposed costs", async () => {
  let mainTurn = 0;
  const model = new ScriptedModelDriver(async input => {
    if (input.role === "work") {
      await new Promise(resolve => setTimeout(resolve, 140));
      return assistantText("Background check complete.");
    }
    mainTurn++;
    if (mainTurn === 1) {
      return assistantToolCalls([{ name: "fork", arguments: { goal: "check the project", mode: "background" } }]);
    }
    if (mainTurn === 2) {
      await new Promise(resolve => setTimeout(resolve, 35));
      return assistantText("I can finish before the worker.");
    }
    return assistantText("The worker report is consumed.");
  });
  const { surface, harness } = fixture({ model });
  await harness.submitUserMessage({ surfaceId: surface.id, text: "run the background check", channel: "task" });
  await harness.waitForBackgroundWork();
  const trace = harness.getForkTrace()[0]!;
  assert.ok(trace.parentWait.parentChildOverlapMs >= 15);
  assert.ok(trace.parentWait.parentChildOverlapMs < 110);
  assert.ok(trace.parentWait.deliveredAt !== null);
  assert.ok(trace.parentWait.consumedAt !== null);
  assert.equal(trace.childInference.modelCalls, 1);
  assert.equal(trace.publication.reportChars, "Background check complete.".length);
  assert.equal(trace.publication.deliverPaths, null);
  await harness.reapAllShellSessions();
});

test("scratch leases persist across commands and isolated foreground edits are harvested", async () => {
  let mainCalls = 0;
  const scratchModel = new ScriptedModelDriver((input: ModelCallInput) => {
    if (input.role !== "main") return assistantText("Done");
    if (mainCalls++ === 0) return assistantToolCalls([{
      name: "bash", arguments: { command: "printf scratch-data > scratch.txt; pwd", workspace: "scratch" },
    }]);
    if (mainCalls === 2) return assistantToolCalls([{
      name: "bash", arguments: { command: "cat scratch.txt; pwd", workspace: "scratch" },
    }]);
    return assistantText("Scratch workspace reused.");
  });
  const scratch = fixture({ enableScratch: true, model: scratchModel });
  await scratch.harness.submitUserMessage({ surfaceId: scratch.surface.id, text: "check scratch lease reuse" });
  const scratchOutput = toolTexts(scratch.store, scratch.mainBranch.id);
  assert.match(scratchOutput[1]!, /scratch-data/);
  const scratchPath = scratchOutput[0]!.trim().split("\n").at(-1)!;
  assert.ok(scratchOutput[1]!.includes("scratch-data"));
  assert.ok(existsSync(scratchPath));
  await scratch.harness.reapAllShellSessions();
  assert.equal(existsSync(scratchPath), false);
});

test("git_worktree auto-joins deliverPaths end-to-end and emits relative-path guidance", async () => {
  const { root, surface, model, harness } = fixture({ workMode: "git_worktree" });
  writeFileSync(join(root, "wal.py"), "before\n");
  model.enqueueForRole("main",
    assistantToolCalls([{ name: "fork", arguments: { goal: "Update wal.py only", deliverPaths: ["wal.py"] } }]),
    assistantText("Done"),
  );
  model.enqueueForRole("work",
    assistantToolCalls([
      { name: "edit", arguments: { path: "wal.py", oldText: "before", newText: "after-git-worktree" } },
      { name: "write", arguments: { path: "scratch.tmp", content: "ignored" } },
    ]),
    assistantText("Updated wal.py in git_worktree."),
  );
  await harness.submitUserMessage({ surfaceId: surface.id, text: "deliver wal.py via git_worktree" });
  assert.equal(readFileSync(join(root, "wal.py"), "utf8"), "after-git-worktree\n");
  assert.equal(existsSync(join(root, "scratch.tmp")), false);
  const childCall = model.capturedCalls.find(call => call.branch.role === "work")!;
  assert.match(JSON.stringify(childCall.projected.context.messages), /Use relative paths or \$PWD\/\.\.\. in your isolated working directory/);
  const trace = harness.getForkTrace()[0]!;
  assert.equal(trace.workspacePrep.workspaceMode, "git_worktree");
  assert.equal(trace.publication.acceptedPatchCount, 1);
  assert.equal(trace.publication.joinStatus, "resolved");
  await harness.reapAllShellSessions();
});

test("Package beta isolated git_worktree main auto-joins own edits and syncs child joins back to main", async () => {
  const { root, store, identity, surface, mainBranch, model, harness } = fixture({
    mainMode: "git_worktree",
    workMode: "git_worktree",
  });
  writeFileSync(join(root, "base.txt"), "initial\n");
  model.enqueueForRole("main",
    assistantToolCalls([{ name: "write", arguments: { path: "main.txt", content: "from-main\n" } }]),
    assistantText("Main wrote main.txt."),
  );
  await harness.submitUserMessage({ surfaceId: surface.id, text: "write main.txt on isolated main" });
  assert.equal(readFileSync(join(root, "main.txt"), "utf8"), "from-main\n");
  assert.equal(store.listProposals(identity.id, { status: "open" }).length, 0);

  model.enqueueForRole("main",
    assistantToolCalls([{ name: "fork", arguments: { goal: "Update base.txt and add child.txt", deliverPaths: ["base.txt", "child.txt"] } }]),
    assistantToolCalls([
      { name: "read", arguments: { path: "base.txt" } },
      { name: "read", arguments: { path: "child.txt" } },
    ]),
    assistantText("Main observed synced child edits."),
  );
  model.enqueueForRole("work",
    assistantToolCalls([
      { name: "edit", arguments: { path: "base.txt", oldText: "initial", newText: "from-child" } },
      { name: "write", arguments: { path: "child.txt", content: "child-created\n" } },
    ]),
    assistantText("Child updated base.txt and created child.txt."),
  );
  await harness.submitUserMessage({ surfaceId: surface.id, text: "fork child and read synced edits" });
  assert.equal(readFileSync(join(root, "base.txt"), "utf8"), "from-child\n");
  assert.equal(readFileSync(join(root, "child.txt"), "utf8"), "child-created\n");
  const texts = toolTexts(store, mainBranch.id);
  assert.ok(texts.some(text => text.includes("from-child")));
  assert.ok(texts.some(text => text.includes("child-created")));
  assert.equal(store.listProposals(identity.id, { status: "open" }).length, 0);
  await harness.reapAllShellSessions();
});

test("S3 bash(yieldMs: 0) continues cleanly through bash_session and S1 command+stdin preserves initial output", async () => {
  let s3Call = 0;
  const s3Model = new ScriptedModelDriver((input: ModelCallInput) => {
    if (input.role !== "main") return assistantText("Done");
    if (s3Call++ === 0) {
      return assistantToolCalls([{ name: "bash", arguments: { command: "sleep 0.25; printf s3-done", yieldMs: 0 } }]);
    }
    if (s3Call === 2) {
      const id = sessionIds(input).at(-1)!;
      return assistantToolCalls([{ name: "bash_session", arguments: { sessionId: id, timeoutMs: 5_000 } }]);
    }
    return assistantText("S3 continuation finished.");
  });
  const s3 = fixture({ shellSurface: "s3", model: s3Model });
  await s3.harness.submitUserMessage({ surfaceId: s3.surface.id, text: "run S3 yieldMs 0" });
  const s3Results = toolTexts(s3.store, s3.mainBranch.id);
  assert.match(s3Results[0] ?? "", /\[sessionId: sh_[a-zA-Z0-9]+\]/);
  assert.match(s3Results[1] ?? "", /s3-done/);
  assert.doesNotMatch(s3Results[1] ?? "", /Invalid|required/i);
  await s3.harness.reapAllShellSessions();

  const s1Model = new ScriptedModelDriver((input: ModelCallInput) => {
    if (input.role !== "main") return assistantText("Done");
    return assistantText("Stdin command completed.");
  });
  s1Model.enqueueForRole("main",
    assistantToolCalls([{
      name: "bash",
      arguments: { command: "printf 'init:'; cat", stdinMode: "pipe", stdin: "from-stdin", closeStdin: true },
    }]),
    assistantText("Done"),
  );
  const s1 = fixture({ shellSurface: "s1", model: s1Model });
  await s1.harness.submitUserMessage({ surfaceId: s1.surface.id, text: "run command with initial stdin" });
  const s1Results = toolTexts(s1.store, s1.mainBranch.id);
  assert.match(s1Results[0] ?? "", /init:from-stdin/);
  await s1.harness.reapAllShellSessions();
});

test("fresh context fork keeps read/bash tools, workspace files, fresh history, and parent IFC taint", async () => {
  const { root, store, surface, mainBranch, model, harness } = fixture({ workMode: "git_worktree" });
  writeFileSync(join(root, "check.txt"), "workspace-secret-check\n");
  store.updateBranchTaint(mainBranch.id, ["audience:private"]);
  model.enqueueForRole("main",
    assistantText("Prior private conversation marker XYZ."),
    assistantToolCalls([{ name: "fork", arguments: { goal: "verify", context: "fresh", deliverPaths: [] } }]),
    assistantText("Verification reported."),
  );
  model.enqueueForRole("work",
    assistantToolCalls([
      { name: "read", arguments: { path: "check.txt" } },
      { name: "bash", arguments: { command: "printf fresh-bash-ok" } },
    ]),
    assistantText("Fresh child verified workspace."),
  );
  await harness.submitUserMessage({ surfaceId: surface.id, text: "Private setup turn" });
  await harness.submitUserMessage({ surfaceId: surface.id, text: "Run fresh verification fork" });

  const childCalls = model.capturedCalls.filter(call => call.branch.role === "work");
  assert.equal(childCalls.length, 2);
  const firstChildCall = childCalls[0]!;
  const childToolNames = (firstChildCall.projected.context.tools ?? []).map(tool => tool.name);
  assert.ok(childToolNames.includes("read"));
  assert.ok(childToolNames.includes("bash"));
  assert.doesNotMatch(JSON.stringify(firstChildCall.projected.context.messages), /Prior private conversation marker XYZ/);
  assert.ok(firstChildCall.branch.taint.includes("audience:private"));
  const childResults = toolTexts(store, firstChildCall.branch.id);
  assert.match(childResults[0] ?? "", /workspace-secret-check/);
  assert.match(childResults[1] ?? "", /fresh-bash-ok/);
  await harness.reapAllShellSessions();
});

test("drainTaskForkDeliveries waits for suspended bash child and tracks true overlap and firstCallInputTokens", async () => {
  let mainCalls = 0;
  let childCalls = 0;
  const model = new ScriptedModelDriver(async input => {
    if (input.role === "work") {
      childCalls++;
      if (childCalls === 1) {
        const msg = assistantToolCalls([{ name: "bash", arguments: { command: "sleep 0.18; printf child-bash-done" } }]);
        msg.usage = { ...msg.usage, input: 100, cacheRead: 250, cacheWrite: 50, output: 20, totalTokens: 420 };
        return msg;
      }
      if (childCalls === 2) {
        const truncated = assistantText("Partial truncated summary");
        truncated.stopReason = "length";
        return truncated;
      }
      return assistantText("Suspended child finished bash.");
    }
    mainCalls++;
    if (mainCalls === 1) {
      return assistantToolCalls([{ name: "fork", arguments: { goal: "slow bash check", mode: "background" } }]);
    }
    if (mainCalls === 2) {
      // Wait briefly while the child is already suspended in bash("sleep 0.18").
      await new Promise(resolve => setTimeout(resolve, 30));
      return assistantText("Initial main wrap-up before drain.");
    }
    assert.match(JSON.stringify(input.projected.context.messages), /Suspended child finished bash/);
    return assistantText("Final main reply after consuming suspended child.");
  });
  const { surface, harness } = fixture({ model });
  const result = await harness.submitUserMessage({ surfaceId: surface.id, text: "run suspended background bash", channel: "task" });
  await harness.waitForBackgroundWork();
  assert.ok(result.assistantEvent);
  const trace = harness.getForkTrace()[0]!;
  assert.equal(trace.contextInheritance.firstCallInputTokens, 400);
  assert.equal(trace.contextInheritance.firstCallCacheReadTokens, 250);
  assert.equal(trace.contextInheritance.firstCallCacheWriteTokens, 50);
  assert.equal(trace.contextInheritance.firstCallUncachedInputTokens, 100);
  assert.equal(trace.childInference.modelCalls, 3);
  assert.ok(trace.parentWait.deliveredAt !== null);
  assert.ok(trace.parentWait.consumedAt !== null);
  assert.ok(trace.parentWait.parentChildOverlapMs >= 15);
  assert.ok(trace.parentWait.parentChildOverlapMs < 110);
  await harness.reapAllShellSessions();
});

test("IsolatedForkGroup does not deadlock when a sibling fork throws or hits join conflict", async () => {
  const model = new ScriptedModelDriver(async input => {
    if (input.role === "main") return assistantText("Parallel group completed.");
    if (input.branch.headEventId && JSON.stringify(input.projected.context.messages).includes("toolResult")) {
      return assistantText("Healthy worker finished.");
    }
    await new Promise(resolve => setTimeout(resolve, 40));
    return assistantToolCalls([{ name: "write", arguments: { path: "healthy.txt", content: "ok\n" } }]);
  });
  model.enqueueForRole("main", assistantToolCalls([
    { name: "fork", arguments: { goal: "failing sibling" } },
    { name: "fork", arguments: { goal: "healthy sibling" } },
  ]));
  const { root, store, surface, mainBranch, harness } = fixture({
    workMode: "git_worktree",
    model,
    hooks: {
      beforeFork: ({ goal }) => goal.includes("failing") ? { allow: false, reason: "Simulated fork failure" } : { allow: true },
    },
  });
  await harness.submitUserMessage({ surfaceId: surface.id, text: "run parallel forks where one fails" });
  assert.equal(readFileSync(join(root, "healthy.txt"), "utf8"), "ok\n");
  const texts = toolTexts(store, mainBranch.id);
  assert.ok(texts.some(text => text.includes("Simulated fork failure")));
  assert.ok(texts.some(text => text.includes("Healthy worker finished.")));
  await harness.reapAllShellSessions();

  // Also verify non-contending join conflict emits proposal_held instead of failing the fork tool call.
  const heldEvents: string[] = [];
  const conflictModel = new ScriptedModelDriver(async input => {
    if (input.role === "main") return assistantText("Handled conflict cleanly.");
    if (input.branch.headEventId && JSON.stringify(input.projected.context.messages).includes("toolResult")) {
      if (input.branch.goal?.includes("alpha")) {
        writeFileSync(join(conflictFx.root, "alpha.txt"), "concurrent-disk-edit\n");
      }
      return assistantText(`Finished ${input.branch.goal}.`);
    }
    const target = input.branch.goal?.includes("alpha") ? "alpha.txt" : "beta.txt";
    return assistantToolCalls([{ name: "edit", arguments: { path: target, oldText: "v0", newText: "v1" } }]);
  });
  conflictModel.enqueueForRole("main", assistantToolCalls([
    { name: "fork", arguments: { goal: "alpha worker" } },
    { name: "fork", arguments: { goal: "beta worker" } },
  ]));
  const conflictFx = fixture({ workMode: "git_worktree", model: conflictModel });
  writeFileSync(join(conflictFx.root, "alpha.txt"), "v0\n");
  writeFileSync(join(conflictFx.root, "beta.txt"), "v0\n");
  conflictFx.harness.onEvent(event => {
    if (event.type === "proposal_held") heldEvents.push(event.reason);
  });
  await conflictFx.harness.submitUserMessage({ surfaceId: conflictFx.surface.id, text: "parallel non-contending conflict" });
  assert.equal(readFileSync(join(conflictFx.root, "beta.txt"), "utf8"), "v1\n");
  assert.equal(readFileSync(join(conflictFx.root, "alpha.txt"), "utf8"), "concurrent-disk-edit\n");
  assert.equal(heldEvents.length, 1);
  assert.equal(conflictFx.store.listProposals(conflictFx.identity.id, { status: "open" }).length, 1);
  const conflictToolResults = conflictFx.store.getAncestry(conflictFx.store.getBranch(conflictFx.mainBranch.id)!.headEventId!)
    .filter(event => event.kind === "tool_result")
    .map(event => (event.payload as { message: { isError?: boolean } }).message);
  assert.ok(conflictToolResults.every(msg => !msg.isError));
  await conflictFx.harness.reapAllShellSessions();
});

test("P1/P2 hardening: DeskService revocation/close, stale scratch recovery, C2-C1 disclosure, CLI deadline, and hardTimeoutMs tightening", async () => {
  // P2 #15: workspaceDisclosure omits cost sentence so C2 - C1 is unconfounded.
  const c1 = fixture({ variant: "c1_inherit", workMode: "git_worktree" });
  const c1Desc = c1.harness.project(c1.mainBranch.id).context.tools?.find(tool => tool.name === "fork")?.description ?? "";
  assert.doesNotMatch(c1Desc, /uses its own inference and tool calls/i);
  const c2 = fixture({ variant: "c2_cost", workMode: "git_worktree" });
  const c2Desc = c2.harness.project(c2.mainBranch.id).context.tools?.find(tool => tool.name === "fork")?.description ?? "";
  assert.match(c2Desc, /incurs its own inference and tool costs/i);

  // P2 #16: cliDeadlineAt overrides both global and loaded config cleanly.
  const deadlineFx = fixture();
  writeFileSync(deadlineFx.paths.configPath, JSON.stringify({ budgetLimit: { deadlineAt: 1000 } }));
  const globalWithCli = loadIthacaConfig({ paths: deadlineFx.paths, globalOnly: true, cliDeadlineAt: 9_999_999, env: {} });
  assert.equal(globalWithCli.budgetLimit.deadlineAt, 9_999_999);

  // P1 #14: recover() cleans stale ithaca-wt-scratch-* dirs while keeping active ones.
  const staleBase = selectWorktreeBaseDir(deadlineFx.root, { ithacaHome: deadlineFx.paths.homeDir });
  const staleDir = join(staleBase, "ithaca-wt-scratch-999999-stale");
  mkdirSync(staleDir, { recursive: true });
  deadlineFx.harness.recover();
  assert.equal(existsSync(staleDir), false);

  // P1 #9: DeskService.revokeScopes fans out to loaded harnesses and DeskService.close() reaps sessions.
  let releaseDeskRevoke!: () => void;
  let deskSessionReady!: () => void;
  const deskRevokeGate = new Promise<void>(resolve => { releaseDeskRevoke = resolve; });
  const deskSessionReached = new Promise<void>(resolve => { deskSessionReady = resolve; });
  let deskCall = 0;
  const deskModel = new ScriptedModelDriver(async input => {
    if (input.role !== "main") return assistantText("Done");
    if (deskCall++ === 0) {
      return assistantToolCalls([{ name: "bash", arguments: { command: "sleep 10", yieldMs: 0 } }]);
    }
    deskSessionReady();
    await deskRevokeGate;
    return assistantText("Desk done.");
  });
  const deskFx = fixture({ enableScratch: true, model: deskModel });
  writeFileSync(deskFx.paths.configPath, JSON.stringify({
    foregroundWriteMode: "auto_fold",
    foregroundWorkspaceMode: "direct",
  }));
  const global = loadIthacaConfig({ paths: deskFx.paths, globalOnly: true, env: {} });
  const service = new DeskService({
    store: deskFx.store,
    global,
    model: deskModel,
    defaultModel: { provider: "test", modelId: "scripted" },
    availableModels: [],
    demo: false,
  });
  const createdDesk = service.create({ workspaceRoot: deskFx.root });
  const wsDesk = service.surface(createdDesk.id);
  const deskHarness = service.harness(wsDesk);
  const deskRun = deskHarness.submitUserMessage({ surfaceId: wsDesk.id, text: "start desk bash" });
  await deskSessionReached;
  const rev = service.revokeScopes(["cap:bash"], "test fan-out");
  assert.ok(rev.policyVersion > 0);
  assert.ok(rev.identity.revokedScopes.includes("cap:bash"));
  assert.equal(rev.revokedSessionIds.length, 1);
  releaseDeskRevoke();
  await deskRun;
  await service.close();

  // P1 #9: direct scratch lease & IFC taint revocation kill live sessions and remove scratch dir.
  let releaseScratchRevoke!: () => void;
  let scratchSessionReady!: () => void;
  const scratchRevokeGate = new Promise<void>(resolve => { releaseScratchRevoke = resolve; });
  const scratchSessionReached = new Promise<void>(resolve => { scratchSessionReady = resolve; });
  let scratchCall = 0;
  let scratchDirPath = "";
  const scratchRevokeModel = new ScriptedModelDriver(async input => {
    if (input.role !== "main") return assistantText("Done");
    if (scratchCall++ === 0) {
      return assistantToolCalls([{ name: "bash", arguments: { command: "pwd", workspace: "scratch" } }]);
    }
    if (scratchCall === 2) {
      scratchDirPath = toolTexts(scratchRevokeFx.store, scratchRevokeFx.mainBranch.id)[0]!.trim();
      return assistantToolCalls([{ name: "bash", arguments: { command: "sleep 10", yieldMs: 0, workspace: "scratch" } }]);
    }
    scratchSessionReady();
    await scratchRevokeGate;
    return assistantText("Done after path revoke.");
  });
  const scratchRevokeFx = fixture({ enableScratch: true, model: scratchRevokeModel });
  const scratchRun = scratchRevokeFx.harness.submitUserMessage({ surfaceId: scratchRevokeFx.surface.id, text: "scratch revoke" });
  await scratchSessionReached;
  assert.ok(existsSync(scratchDirPath));
  const pathRev = scratchRevokeFx.harness.revokeScopes(["path:secret.txt"]);
  assert.equal(pathRev.revokedSessionIds.length, 1);
  assert.equal(existsSync(scratchDirPath), false);
  releaseScratchRevoke();
  await scratchRun;
  await scratchRevokeFx.harness.reapAllShellSessions();

  // P1 #9: IFC scope revocation kills live session on tainted branch.
  let releaseIfcRevoke!: () => void;
  let ifcSessionReady!: () => void;
  const ifcRevokeGate = new Promise<void>(resolve => { releaseIfcRevoke = resolve; });
  const ifcSessionReached = new Promise<void>(resolve => { ifcSessionReady = resolve; });
  let ifcCall = 0;
  const ifcModel = new ScriptedModelDriver(async input => {
    if (input.role !== "main") return assistantText("Done");
    if (ifcCall++ === 0) {
      return assistantToolCalls([{ name: "bash", arguments: { command: "sleep 10", yieldMs: 0 } }]);
    }
    ifcSessionReady();
    await ifcRevokeGate;
    return assistantText("Done after IFC revoke.");
  });
  const ifcFx = fixture({ model: ifcModel });
  ifcFx.store.updateBranchTaint(ifcFx.mainBranch.id, ["audience:private"]);
  const ifcRun = ifcFx.harness.submitUserMessage({ surfaceId: ifcFx.surface.id, text: "ifc revoke" });
  await ifcSessionReached;
  const ifcRev = ifcFx.harness.revokeScopes(["audience:private"]);
  assert.equal(ifcRev.revokedSessionIds.length, 1);
  releaseIfcRevoke();
  await ifcRun;
  await ifcFx.harness.reapAllShellSessions();

  // P1 #14: end of runBranch reaps leftover running managed sessions on main.
  let mainReapCall = 0;
  const mainReapModel = new ScriptedModelDriver(() => {
    if (mainReapCall++ === 0) {
      return assistantToolCalls([{ name: "bash", arguments: { command: "sleep 10", yieldMs: 0 } }]);
    }
    return assistantText("Finished turn leaving background session open.");
  });
  const mainReapFx = fixture({ model: mainReapModel });
  await mainReapFx.harness.submitUserMessage({ surfaceId: mainReapFx.surface.id, text: "leave session running" });
  assert.equal(mainReapFx.harness.getShellTrace().reapedSessions, 1);

  // P0 #4: unattended verified_audit gets fresh working tools and feeds non-zero failure back to main.
  let auditMainCalls = 0;
  let auditChildCalls = 0;
  const auditModel = new ScriptedModelDriver(input => {
    if (input.branch.role === "work") {
      auditChildCalls++;
      if (auditChildCalls === 1) {
        return assistantToolCalls([{ name: "bash", arguments: { command: "echo failing-check; exit 1" } }]);
      }
      return assistantText("Verification command exited non-zero.");
    }
    auditMainCalls++;
    if (auditMainCalls === 1) {
      return assistantToolCalls([{ name: "write", arguments: { path: "app.txt", content: "v1\n" } }]);
    }
    if (auditMainCalls === 2) return assistantText("Initial answer.");
    assert.match(JSON.stringify(input.projected.context.messages), /Independent verification found a non-zero command exit/);
    return assistantText("Addressed audit failure.");
  });
  const auditFx = fixture({ unattendedExitPolicy: "verified_audit", model: auditModel });
  await auditFx.harness.submitUserMessage({ surfaceId: auditFx.surface.id, text: "edit and verify", channel: "task" });
  assert.equal(auditMainCalls, 3);
  assert.equal(auditChildCalls, 2);
  await auditFx.harness.reapAllShellSessions();

  // P2 #17: continueSession tightens background mortalityAt with hardTimeoutMs.
  const pm = createProcessManager({ defaultTerminateGraceMs: 80 });
  try {
    const started = await pm.startSession({
      identityId: "id_1", surfaceId: "sf_1", branchId: "br_1", executionGeneration: 1,
      command: "sleep 10", cwd: deadlineFx.root, yieldMs: 0,
    });
    assert.equal(started.status, "running");
    const cont = await pm.continueSession({
      sessionId: started.sessionId, identityId: "id_1", surfaceId: "sf_1", branchId: "br_1",
      executionGeneration: 1, yieldMs: 20, hardTimeoutMs: 120,
    });
    assert.equal(cont.status, "running");
    await new Promise(resolve => setTimeout(resolve, 300));
    const state = pm.getSessionState(started.sessionId);
    assert.ok(state === "terminated" || state === "exited_uncollected", `expected terminated after tightened hardTimeoutMs, got ${state}`);
  } finally {
    await pm.reapAll(80);
  }
});
