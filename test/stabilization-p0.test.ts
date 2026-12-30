import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  assistantText,
  assistantToolCalls,
  BudgetExceededError,
  createHarness,
  createPolicyEngine,
  createProjector,
  createToolRegistry,
  loadIthacaConfig,
  openSqliteStore,
  resolveIthacaPaths,
  ScriptedModelDriver,
  type BudgetLimits,
  type HarnessEvent,
  type HarnessHooks,
  type ReceiptNotePayload,
  type ToolResultEventPayload,
} from "../src/index.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

function setup(opts: { limits?: Partial<BudgetLimits>; hooks?: HarnessHooks; identityId?: string; switchProject?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ithaca-stabilize-"));
  const workspaceRoot = join(dir, "current");
  const oldRoot = join(dir, "previous");
  mkdirSync(workspaceRoot);
  mkdirSync(oldRoot);
  const env = { ITHACA_HOME: join(dir, "home") };
  const paths = resolveIthacaPaths({ workspaceRoot, env });
  const config = loadIthacaConfig({ paths, env });
  const store = openSqliteStore(join(dir, "test.sqlite"), { blobDir: paths.blobDir });
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { identity, mainBranch, privateSurface } = store.bootstrapIdentity({
    id: opts.identityId ?? "id_self",
    name: config.name,
    systemPrompt: config.systemPrompt,
    config: { ...config.identityConfigBase, defaultModel: { provider: "scripted", modelId: "test" } },
    budgetLimit: { ...config.budgetLimit, ...opts.limits },
    defaultCapabilities: config.defaultCapabilities,
    workspaceRoot: opts.switchProject ? oldRoot : workspaceRoot,
  });
  const policy = createPolicyEngine();
  const model = new ScriptedModelDriver();
  const harness = createHarness({
    identityId: identity.id,
    workspaceRoot,
    store,
    model,
    policy,
    projector: createProjector(policy),
    tools: createToolRegistry(),
    hooks: opts.hooks,
    autoProposeBackground: true,
  });
  const events: HarnessEvent[] = [];
  harness.onEvent((event) => events.push(event));
  const send = (text: string) => harness.submitUserMessage({ surfaceId: privateSurface.id, text });
  const branchId = mainBranch.id;
  const history = () => store.getAncestry(store.getBranch(branchId)!.headEventId!);
  const checkIdle = (id = branchId) => {
    const branch = store.getBranch(id)!;
    assert.equal(branch.activeRunId, null);
    assert.equal(branch.runStatus, "idle");
    assert.equal(branch.budgetReservedTokens, 0);
    assert.equal(store.getIdentity(identity.id)!.budgetReservedTokens, 0);
    assert.equal(harness.getPreWorkAnchor(id), undefined);
  };
  return { workspaceRoot, oldRoot, harness, store, model, branchId, events, send, history, checkIdle };
}

describe("Model completion and lifecycle", () => {
  it("continues truncated output, preserves the raw task, and stops after three continuations", async () => {
    const { harness, model, history, events, branchId, checkIdle, send } = setup();
    const before = harness.project(branchId);
    const partial = assistantText("unfinished", { stopReason: "length" });
    model.enqueue(partial, assistantText("done"));
    const text = "  solve this\nexactly  ";
    await harness.submitUserMessage({ surfaceId: "private", text, channel: "task" });
    assert.deepEqual(history().map(event => event.kind), ["user", "assistant", "status", "assistant"]);
    const user = history()[0]!.payload;
    assert.ok("text" in user && user.text === text);
    const [first, second] = model.capturedCalls;
    assert.equal(first!.projected.prefixDigest, before.prefixDigest);
    assert.equal(first!.projected.context.systemPrompt, before.context.systemPrompt);
    assert.equal(first!.projected.context.messages[0]!.content,
      "[Unattended run: no one will reply to questions or caveats; your first reply without a tool call ends the run.]\n\n" + text);
    assert.match(JSON.stringify(second!.projected.context.messages.at(-1)), /Continue from where you stopped/);
    assert.deepEqual(events.filter(e => e.type === "model_usage").map(e => e.stopReason), ["length", "stop"]);
    model.enqueue(partial, partial, partial, partial);
    await assert.rejects(send("again"), /Model output repeatedly truncated at maxTokens limit/);
    assert.equal(model.capturedCalls.length, 6);
    checkIdle();
  });

  it("warns once near the turn limit and fails when the last round only produced tools", async () => {
    const { model, send, checkIdle, history, branchId } = setup({ limits: { maxTurns: 10 } });
    for (let i = 0; i < 10; i++) model.enqueue(assistantToolCalls([{ name: "ls", arguments: {} }]));
    await assert.rejects(send("loop"), (error: unknown) =>
      error instanceof BudgetExceededError && error.message === `Turn limit (10) exceeded for ${branchId}`);
    const warnings = history().filter(e => e.kind === "status");
    assert.equal(warnings.length, 1);
    assert.match(JSON.stringify(warnings[0]!.payload), /3 turns remaining/);
    checkIdle();
  });

  it("rejects manual compaction before model dispatch while a turn owns the branch", async () => {
    const { model, harness, send, branchId } = setup();
    const gate = Promise.withResolvers<void>();
    model.enqueue(assistantText("seed"), async () => {
      await gate.promise;
      return assistantText("done");
    });
    await send("seed");
    const busy = send("busy");
    await assert.rejects(harness.compact(branchId), /busy branch/);
    assert.equal(model.capturedCalls.length, 2);
    gate.resolve();
    await busy;
  });

  it("reserves the increment after measuring a cached prefix", async () => {
    const { model, send, checkIdle } = setup({ limits: { maxTokens: 3000 } });
    const cached = assistantToolCalls([{ name: "ls", arguments: {} }]);
    cached.usage.input = 1600;
    cached.usage.cacheRead = 2000;
    model.enqueue(cached, assistantText("done"));
    assert.ok((await send("data ".repeat(900))).assistantEvent);
    assert.ok(model.capturedCalls[1]!.projected.tokenEstimate > 1400);
    checkIdle();
  });

  it("rejects provider errors and drops returned aborts, even with partial text", async () => {
    const { model, send, checkIdle, events, history } = setup();
    model.enqueue(
      assistantText("partial", { stopReason: "error", errorMessage: "provider unavailable" }),
      assistantText("partial", { stopReason: "aborted" }),
      () => { throw new Error("network failure"); },
      assistantText("recovered"),
    );
    await assert.rejects(send("one"), /provider unavailable/);
    checkIdle();
    assert.equal((await send("two")).assistantEvent, null);
    checkIdle();
    await assert.rejects(send("three"), /network failure/);
    checkIdle();
    assert.deepEqual(history().map((e) => e.kind), ["user", "user", "user"]);
    assert.equal(events.some((e) => e.type === "assistant_message"), false);
    assert.equal(events.filter((e) => e.type === "turn_interrupted").length, 1);
    assert.equal((await send("retry")).didSplit, false);
    checkIdle();
  });

  it("releases an invalid usage report without saving an answer", async () => {
    const { model, send, checkIdle, history } = setup();
    const invalid = assistantText("bad usage");
    invalid.usage.input = -1;
    model.enqueue(invalid);
    await assert.rejects(send("one"), /Invalid model usage/);
    checkIdle();
    assert.deepEqual(history().map((e) => e.kind), ["user"]);
  });

  it("ignores a late successful response from a driver that disregards abort", async () => {
    const { model, harness, branchId, send, checkIdle, history } = setup();
    const late = Promise.withResolvers<void>();
    model.complete = async () => {
      await late.promise;
      return { message: assistantText("late") };
    };
    const pending = send("please stop");
    assert.ok(harness.abortActiveTurn(branchId));
    late.resolve();
    assert.equal((await pending).assistantEvent, null);
    assert.deepEqual(history().map((e) => e.kind), ["user"]);
    checkIdle();
  });

  it("leaves no checkpoint or proposal after invalid, aborted or failed suffix requests", async () => {
    const { model, harness, store, branchId, send, checkIdle, history } = setup();
    model.enqueue(assistantText("first"), assistantText("second"));
    await send("one");
    await send("two");
    const valid = '{"summary":"incomplete","conclusion":"incomplete"}';
    for (const message of [
      assistantText(valid, { stopReason: "error" }),
      assistantText(valid, { stopReason: "aborted" }),
      assistantText("not JSON"),
      assistantText('{"summary":" ","conclusion":""}'),
    ]) {
      model.enqueue(message, message);
      await assert.rejects(harness.compact(branchId, { keepRecentEvents: 1 }));
      await assert.rejects(harness.distill(branchId));
      checkIdle();
    }
    for (const run of [() => harness.compact(branchId, { keepRecentEvents: 1 }), () => harness.distill(branchId)]) {
      model.complete = async () => ({ message: assistantText(valid) });
      const pending = run();
      assert.equal(harness.abortActiveTurn(branchId), true);
      await assert.rejects(pending, /Interrupted/);
      checkIdle();
    }
    assert.equal(history().length, 4);
    assert.equal(store.getBranch(branchId)!.activeCheckpointEventId, null);
    assert.equal(store.listProposals("id_self").length, 0);
  });

  it("releases the lease on hook and store reservation failures", async () => {
    let failHook = true;
    const { send, checkIdle, model, store } = setup({
      identityId: "id_test",
      hooks: { beforeTurn() { if (failHook) throw new Error("hook failed"); } },
    });
    await assert.rejects(send("first"), /hook failed/);
    checkIdle();
    failHook = false;
    const reserve = store.reserveBudget.bind(store);
    store.reserveBudget = () => { throw new BudgetExceededError("reservation failed"); };
    await assert.rejects(send("second"), /reservation failed/);
    checkIdle();
    store.reserveBudget = reserve;
    model.enqueue(assistantText("ok"));
    assert.equal((await send("third")).didSplit, false);
    checkIdle();
  });

  it("stops the tool batch after Esc and closes every remaining invocation in order", async () => {
    const { harness, model, workspaceRoot, branchId, send, checkIdle, history, store, events } = setup();
    writeFileSync(join(workspaceRoot, "a"), "readable");
    model.enqueue(assistantToolCalls([
      { name: "read", id: "first", arguments: { path: "a" } },
      { name: "write", id: "second", arguments: { path: "b", content: "skipped" } },
      { name: "read", id: "third", arguments: { path: "a" } },
    ]));
    harness.onEvent((e) => {
      if (e.type === "tool_completed") harness.abortActiveTurn(branchId);
    });
    assert.equal((await send("batch")).assistantEvent, null);
    assert.equal(events.filter((e) => e.type === "tool_started").length, 1);
    assert.equal(store.listOpenToolInvocations(branchId).length, 0);
    assert.equal(store.getBranch(branchId)!.overlay.b, undefined);
    const results = history().filter((e) => e.kind === "tool_result").map((e) => e.payload as ToolResultEventPayload);
    assert.deepEqual(results.map((p) => p.message.toolCallId), ["first", "second", "third"]);
    assert.ok(results.slice(1).every((p) => p.synthetic && p.reason === "interrupted" && p.message.isError));
    assert.equal(harness.project(branchId).omittedOpenToolGroupsCount, 0);
    checkIdle();
    model.enqueue(assistantText("ready"));
    assert.equal((await send("resume")).didSplit, false);
  });

  it("closes an open group and releases the lease if beforeTool throws", async () => {
    const { model, send, checkIdle, store, branchId } = setup({
      hooks: { beforeTool() { throw new Error("tool hook"); } },
    });
    model.enqueue(assistantToolCalls([{ name: "read", arguments: { path: "a" } }]));
    await assert.rejects(send("read"), /tool hook/);
    assert.equal(store.listOpenToolInvocations(branchId).length, 0);
    checkIdle();
  });
});

describe("Concurrent input and persistent identity", () => {
  it("carries M1, redirects deltas after split, and stores the full worker report once", async () => {
    const { harness, model, store, branchId, events, send } = setup();
    const report = "First paragraph.\n\n" + "Long report. ".repeat(30).trim();
    const release = Promise.withResolvers<void>();
    model.enqueue(assistantText("ready"), async (input) => {
      input.onStreamEvent?.({ type: "text_delta", delta: "early" });
      await release.promise;
      return assistantText(report);
    }, assistantText("reply to M2"));
    await send("seed");
    const worker = send("M1 unanswered");
    const next = await send("M2");
    assert.equal(next.workerBranchId, branchId);
    const projection = JSON.stringify(harness.project(next.branchId).context.messages);
    assert.match(projection, /M1 unanswered.*M2/);
    release.resolve();
    await worker;
    const deltas = events.filter((e) => e.type === "assistant_stream" && e.branchId === branchId);
    assert.deepEqual(deltas.map((e) => e.type === "assistant_stream" && e.isForeground), [true, true, false]);
    assert.deepEqual(store.listProposals("id_self", { branchId }), []);
    assert.equal(store.listMemoryCards("id_self").some(card => card.title.startsWith("Accepted work")), false);
    store.drainInboxAtBoundary(branchId);
    assert.match(JSON.stringify(harness.project(branchId).context.messages), /No one answers.*background_split/);
    // Explicitly packaging the report still keeps the full artifact available.
    harness.finalizeWorkProposal(branchId);
    const proposals = store.listProposals("id_self", { branchId });
    assert.equal(proposals.length, 1);
    const proposal = proposals[0]!;
    const item = proposal.items[0]!;
    assert.equal(item.summary, proposal.summary);
    assert.ok(item.summary.length <= 160);
    assert.doesNotMatch(item.summary, /[\r\n]/);
    assert.ok("artifactRef" in item && typeof item.artifactRef === "string");
    assert.ok(item.evidenceRefs.includes(item.artifactRef));
    assert.equal(store.readArtifactContent(item.artifactRef), report);
    assert.equal(store.getArtifact(item.artifactRef)?.evidenceKind, "model_inference");
    const { receipt } = harness.join({
      proposalId: proposal.id,
      requestId: "accept-report",
      selections: [{ itemId: item.itemId, action: "accept" }],
    });
    const note = store.getEvent(receipt.appliedEventId!)!.payload as ReceiptNotePayload;
    assert.equal(note.acceptedSummary, item.summary);
    assert.equal(store.listMemoryCards("id_self").some(card => card.title.startsWith("Accepted work")), false);
  });

  it("uses the current cwd for main tools, child work and patch adoption", async () => {
    const { workspaceRoot, oldRoot, model, harness, branchId, send, history, store } = setup({ switchProject: true });
    writeFileSync(join(workspaceRoot, "file.txt"), "current project");
    writeFileSync(join(oldRoot, "file.txt"), "old project");
    const policy = createPolicyEngine();
    const previous = createHarness({
      identityId: "id_self", workspaceRoot: oldRoot, store, model, policy,
      projector: createProjector(policy), tools: createToolRegistry(),
    });
    const read = assistantToolCalls([{ name: "read", arguments: { path: "file.txt" } }]);
    model.enqueue(read, assistantText("old"), read, assistantText("ok"));
    await previous.submitUserMessage({ surfaceId: "private", text: "cache old file" });
    assert.ok(store.getBranch(branchId)!.overlay["file.txt"]?.baseArtifactId);
    await send("read file");
    const result = history().findLast((e) => e.kind === "tool_result")!;
    assert.match(JSON.stringify(result.payload), /current project/);
    const work = harness.fork(harness.anchor(branchId).id, { goal: "edit" });
    assert.equal(work.workspaceRef, workspaceRoot);
    model.enqueue(assistantToolCalls([{
      name: "edit", arguments: { path: "file.txt", oldText: "current", newText: "new" },
    }]), assistantText("updated"));
    await harness.runBranch(work.id);
    const proposal = harness.finalizeWorkProposal(work.id)!;
    const patch = proposal.items.find((item) => item.kind === "patch")!;
    harness.join({ proposalId: proposal.id, requestId: "edit", selections: [{ itemId: patch.itemId, action: "accept" }] });
    assert.equal(readFileSync(join(workspaceRoot, "file.txt"), "utf8"), "new project");
    assert.equal(readFileSync(join(oldRoot, "file.txt"), "utf8"), "old project");
  });

  it("enforces actual tokens across tool rounds and renews the main budget on the next input", async () => {
    const { model, send, checkIdle, store, branchId } = setup({ limits: { maxTokens: 5000 } });
    const call = assistantToolCalls([{ name: "read", arguments: { path: "missing.txt" } }]);
    call.usage.input = 5000;
    model.enqueue(call, assistantText("next input"));
    await assert.rejects(send("tool"), BudgetExceededError);
    checkIdle();
    assert.equal(model.capturedCalls.length, 1);
    assert.equal(store.listOpenToolInvocations(branchId).length, 0);
    assert.ok((await send("again")).assistantEvent);
    checkIdle();
  });

  it("keeps id_self lifetime telemetry while bounding each run and work branch", async () => {
    const { store, harness, model, branchId, send, checkIdle } = setup({ limits: { maxTurns: 2, maxTokens: 5000 } });
    store.settleBudget(branchId, 0, { inputTokens: 500_000, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 200 });
    model.enqueue(assistantText("ok"), assistantText("ok"), assistantText("done"));
    await send("one");
    await send("two");
    assert.equal(store.getIdentity("id_self")!.budgetUsed.turns, 202);
    const worker = harness.fork(harness.anchor(branchId).id, { goal: "bounded", budgetLimit: { maxTurns: 1 } });
    await harness.runBranch(worker.id);
    await assert.rejects(harness.runBranch(worker.id), BudgetExceededError);
    checkIdle(worker.id);
    await assert.rejects(send("huge ".repeat(5000)), BudgetExceededError);
    checkIdle();
    assert.equal(model.capturedCalls.length, 3);
  });

  it("discards partial tool calls and orphaned thinking blocks on stopReason === 'length' (Neon P0-1 & P0-2)", async () => {
    const { workspaceRoot, model, send, harness, branchId } = setup();
    writeFileSync(join(workspaceRoot, "important.py"), "ORIGINAL = True\n");
    const truncatedTool = assistantToolCalls([
      { name: "write", id: "trunc_1", arguments: { path: "important.py", content: "# TRUNCATED" } },
    ]);
    truncatedTool.stopReason = "length";
    const truncatedThinkingOnly = assistantText("", { stopReason: "length" });
    truncatedThinkingOnly.content = [
      { type: "thinking", thinking: "cutoff mid-thought", thinkingSignature: '{"id":"rs_123","type":"reasoning","status":"incomplete"}' },
    ];
    model.enqueue(truncatedTool, truncatedThinkingOnly, assistantText("clean final answer"));
    const turn = await send("solve carefully");
    assert.ok(turn.assistantEvent);
    // Neither truncated tool call nor orphaned reasoning item was executed or replayed!
    assert.equal(readFileSync(join(workspaceRoot, "important.py"), "utf8"), "ORIGINAL = True\n");
    assert.equal(model.capturedCalls.length, 3);
    for (const call of model.capturedCalls.slice(1)) {
      const replayedThinking = call.projected.context.messages.some(
        msg => msg.role === "assistant" && msg.content.some(b => b.type === "thinking" || b.type === "toolCall"),
      );
      assert.equal(replayedThinking, false);
    }
    assert.equal(harness.project(branchId).omittedOpenToolGroupsCount, 0);
  });

  it("enforces relative extraDeny and root scopePaths on external direct paths while allowing safe reads (Neon P1-4)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ithaca-ext-deny-"));
    const ws = join(dir, "app");
    const ext = join(dir, "ext");
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ext, "secrets"), { recursive: true });
    mkdirSync(join(ext, "data"), { recursive: true });
    writeFileSync(join(ext, "secrets", "key.txt"), "TOP_SECRET");
    writeFileSync(join(ext, "data", "index.js"), "export const ok = 1;\n");
    const env = { ITHACA_HOME: join(dir, "home") };
    mkdirSync(env.ITHACA_HOME, { recursive: true });
    const paths = resolveIthacaPaths({ workspaceRoot: ws, env });
    writeFileSync(paths.configPath, JSON.stringify({ extraDeny: ["secrets"] }), "utf8");
    const config = loadIthacaConfig({ paths, env });
    const store = openSqliteStore(join(dir, "test.sqlite"), { blobDir: paths.blobDir });
    cleanup.push(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const caps = config.defaultCapabilities.map(c => c.kind === "fs.write" ? { ...c, mode: "direct" as const } : c);
    store.bootstrapIdentity({
      id: "id_self", name: config.name, systemPrompt: config.systemPrompt,
      config: { ...config.identityConfigBase, defaultModel: { provider: "scripted", modelId: "test" } },
      budgetLimit: config.budgetLimit, defaultCapabilities: caps, workspaceMode: "direct", workspaceRoot: ws,
    });
    const policy = createPolicyEngine();
    const model = new ScriptedModelDriver();
    const harness = createHarness({
      identityId: "id_self", workspaceRoot: ws, store, policy,
      projector: createProjector(policy), tools: createToolRegistry({ foregroundWriteMode: "auto_fold", workWorkspaceMode: "direct" }),
      model, workWorkspaceMode: "direct", proposalJoinMode: "auto_clean",
    });
    model.enqueue(
      assistantToolCalls([
        { name: "read", id: "r_secret", arguments: { path: join(ext, "secrets", "key.txt") } },
        { name: "read", id: "r_data", arguments: { path: join(ext, "data", "index.js") } },
        { name: "fork", id: "f_scoped", arguments: { goal: "try external from scoped fork", scopePaths: ["src"], mode: "foreground" } },
      ]),
      assistantText("checked"),
    );
    model.enqueueForRole("work",
      assistantToolCalls([
        { name: "read", id: "r_scoped_ext", arguments: { path: join(ext, "data", "index.js") } },
      ]),
      assistantText("scoped done"),
    );
    await harness.submitUserMessage({ surfaceId: "private", text: "test external" });
    const results = store.getAncestry(store.getBranch(store.getSurface("private")!.foregroundBranchId!)!.headEventId!)
      .filter(e => e.kind === "tool_result")
      .map(e => (e.payload as ToolResultEventPayload).message);
    assert.equal(results[0]!.isError, true);
    assert.doesNotMatch(JSON.stringify(results[0]!.content), /TOP_SECRET/);
    assert.equal(results[1]!.isError, false);
    assert.match(JSON.stringify(results[1]!.content), /export const ok = 1/);
    const workBranch = store.listBranches("id_self", { role: "work" })[0]!;
    const workResult = store.getAncestry(workBranch.headEventId!)
      .filter(e => e.kind === "tool_result")
      .map(e => (e.payload as ToolResultEventPayload).message)[0]!;
    assert.equal(workResult.isError, true);
  });
});
