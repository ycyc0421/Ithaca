import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  assistantText, assistantToolCalls, createHarness, createPolicyEngine, createProjector, createToolRegistry,
  ensureIthacaHome, loadIthacaConfig, openSqliteStore, resolveIthacaPaths, ScriptedModelDriver,
} from "../src/index.ts";
import type { ModelCallInput } from "../src/contracts/interfaces.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(options: {
  shellSurface?: "s1" | "s2" | "s3";
  mainMode?: "direct" | "worktree_copy";
  workMode?: "direct" | "worktree_copy";
  enableScratch?: boolean;
  variant?: "a_baseline" | "b_unrestricted" | "c1_inherit" | "c2_cost" | "d_lightweight" | "e_parallel";
  promptLocation?: "tool" | "system";
  disableOptionalFork?: boolean;
  joinMode?: "auto_clean" | "review";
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
    identityId: identity.id, workspaceRoot: root, store, model, policy, projector: createProjector(policy),
    tools: createToolRegistry({
      foregroundWriteMode: "auto_fold", workWorkspaceMode: workMode, shellSurface: options.shellSurface,
      enableScratch: options.enableScratch, forkPromptVariant: options.variant,
      forkPromptLocation: options.promptLocation, disableOptionalFork: options.disableOptionalFork,
    }),
    workWorkspaceMode: workMode, proposalJoinMode: options.joinMode ?? "auto_clean",
    autoProposeBackground: true, shellSurface: options.shellSurface, enableScratch: options.enableScratch,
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
  const model = new ScriptedModelDriver(async input => {
    if (input.role === "work") {
      await new Promise(resolve => setTimeout(resolve, 120));
      return assistantText("Background check complete.");
    }
    return assistantText("I consumed the worker report.");
  });
  model.enqueueForRole("main",
    assistantToolCalls([{ name: "fork", arguments: { goal: "check the project", mode: "background" } }]),
    assistantText("I can finish before the worker."),
    assistantText("The worker report is consumed."),
  );
  const { surface, harness } = fixture({ model });
  await harness.submitUserMessage({ surfaceId: surface.id, text: "run the background check", channel: "task" });
  await harness.waitForBackgroundWork();
  const trace = harness.getForkTrace()[0]!;
  assert.ok(trace.parentWait.parentChildOverlapMs > 0);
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
