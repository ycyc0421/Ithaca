import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  assistantText, assistantToolCalls, createHarness, createPolicyEngine, createProjector,
  createToolRegistry, openSqliteStore, ScriptedModelDriver,
  type CheckpointEventPayload, type EventRecord,
} from "../src/index.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

function fold(fromTurn: number, toTurn: number, summary = "Debugging completed") {
  return { fromTurn, toTurn, summary };
}

function response(folds?: unknown) {
  return assistantText(JSON.stringify({ summary: "Overall progress", activeConstraints: [], openQuestions: [], folds }));
}

function payload(event: EventRecord) {
  return event.payload as CheckpointEventPayload;
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "ithaca-context-"));
  const store = openSqliteStore(join(root, "store.sqlite"));
  cleanup.push(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { identity, mainBranch, privateSurface } = store.bootstrapIdentity({
    name: "Context", systemPrompt: "Help.", workspaceRoot: root,
    config: {
      defaultModel: { provider: "test", modelId: "fixture" }, forkMode: "model_assisted",
      compaction: { softLimitTokens: 20000, keepRecentTokens: 0, hardReserveTokens: 5000 },
      zone0MemoryBudgetTokens: 400, forkContextBudgetTokens: 400, maxConcurrentWork: 4,
      inlineReadMaxRounds: 2, inlineReadMaxBytes: 4096, artifactInlineMaxBytes: 32768,
      blobDir: root, durability: "normal",
    },
    defaultCapabilities: [
      { kind: "fs.read", roots: ["."] },
      { kind: "branch.fork", allowedRoles: ["work"], maxDepth: 2 },
    ],
    budgetLimit: { maxTokens: 500000, maxDepth: 3, maxTurns: 200 },
  });
  const policy = createPolicyEngine();
  const projector = createProjector(policy);
  const model = new ScriptedModelDriver(() => assistantText("OK"));
  const harness = createHarness({
    identityId: identity.id, workspaceRoot: root, store, policy, projector, model, tools: createToolRegistry(),
    autoCompactBackground: false,
  });
  const branchId = mainBranch.id;
  const surfaceId = privateSurface.id;
  function append(text: string, secrecy = ["public"]) {
    const common = { identityId: identity.id, branchId, surfaceId, secrecy, audience: privateSurface.allowedScopes };
    const user = store.appendEvent({ ...common, kind: "user", payload: { text }, evidenceKind: "user_statement" });
    const answer = store.appendEvent({
      ...common, kind: "assistant", payload: { message: assistantText("Reply to " + text) }, evidenceKind: "model_inference",
    });
    return { user, answer };
  }
  function compact(folds?: unknown, major = false) {
    model.enqueue(response(folds));
    return harness.compact(branchId, { keepRecentEvents: 0, major });
  }
  function limits(softLimitTokens: number, hardReserveTokens = 5000) {
    store.updateIdentityConfig(identity.id, {
      ...identity.config, compaction: { softLimitTokens, keepRecentTokens: 0, hardReserveTokens },
    });
  }
  const project = () => harness.project(branchId);
  const suffix = () => String(model.capturedCalls.at(-1)!.projected.context.messages.at(-1)!.content);
  return { root, store, identity, branchId, surfaceId, append, compact, project, suffix, harness, projector, model, limits };
}

test("surgical folds retain T17 dissent, T18 hypothetical and an entire parallel tool turn verbatim", async () => {
  const { root, append, compact, project, harness, surfaceId, model, suffix } = setup();
  append("T17: I disagree. Do NOT ship this change — even if the build passes.");
  const noise = append("debug trace A");
  writeFileSync(join(root, "a"), "first result");
  writeFileSync(join(root, "b"), "second result");
  model.enqueue(assistantToolCalls([
    { name: "read", arguments: { path: "a" } }, { name: "read", arguments: { path: "b" } },
  ]), assistantText("Both files read."));
  await harness.submitUserMessage({ surfaceId, text: "Inspect both files." });
  append("debug trace B");
  append("T18: Imagine I moved to Oslo. That’s a hypothetical, not my address.");
  const before = project().context.messages;
  const checkpoint = await compact([fold(2, 2, "Fixed </context_fold> & tested"), fold(4, 4)]);
  assert.deepEqual(model.capturedCalls.at(-1)!.projected.context.messages.slice(0, -1), before);
  assert.deepEqual(suffix().match(/\[T\d+\]/g), ["[T1]", "[T2]", "[T3]", "[T4]", "[T5]"]);
  assert.match(suffix(), /\[T3\] user \d+ tokens "Inspect both files/);
  assert.deepEqual(payload(checkpoint).view?.folds[0], {
    fromEventId: noise.user.id, toEventId: noise.answer.id, summary: "Fixed </context_fold> & tested",
  });
  const after = project().context.messages;
  assert.deepEqual(after.slice(0, 2), before.slice(0, 2));
  assert.match(String(after[2]!.content), /<context_fold ref="ev_.*\.\.ev_.*">\nFixed &lt;\/context_fold&gt; &amp; tested/);
  assert.deepEqual(after.slice(3, 8), before.slice(4, 9));
  assert.deepEqual(after.slice(3, 8).map(m => m.role), ["user", "assistant", "toolResult", "toolResult", "assistant"]);
  assert.deepEqual(after.slice(-2), before.slice(-2));
  assert.doesNotMatch(JSON.stringify(after), /debug trace|Overall progress/);
});

test("20 minor epochs append only delta IDs and preserve every earlier message byte", async () => {
  const { append, compact, project, suffix } = setup();
  let previous: string | null = null;
  for (let epoch = 1; epoch <= 20; epoch++) {
    const frozen = project().context.messages;
    append("trace " + epoch);
    append("keep " + epoch);
    const checkpoint = await compact([fold(1, 1, "Progress " + epoch)]);
    const data = payload(checkpoint);
    assert.equal(data.view?.baseCheckpointEventId, previous);
    assert.equal(data.view?.folds.length, 1);
    assert.equal(data.derivedFromEventIds.length, 4);
    assert.deepEqual(suffix().match(/\[T\d+\]/g), ["[T1]", "[T2]"]);
    const messages = project().context.messages;
    assert.equal(JSON.stringify(messages.slice(0, frozen.length)), JSON.stringify(frozen));
    assert.equal(messages.length, epoch * 3);
    previous = checkpoint.id;
  }
  append("last");
  const major = await compact([fold(1, 41, "Consolidated")], true);
  assert.equal(payload(major).view?.baseCheckpointEventId, null);
  assert.match(suffix(), /\[T41\]/);
  assert.equal(project().context.messages.length, 1);
});

test("an inaccessible parallel result excludes the whole tool group from the compact manifest", async () => {
  const { root, branchId, harness, surfaceId, model, store, projector } = setup();
  writeFileSync(join(root, "a"), "other result");
  writeFileSync(join(root, "b"), "hidden result");
  model.enqueue(assistantToolCalls([
    { name: "read", arguments: { path: "a" } }, { name: "read", arguments: { path: "b" } },
  ]), assistantText("Answer"));
  await harness.submitUserMessage({ surfaceId, text: "Read" });
  const input = store.getBranchProjectionInput(branchId, { modelTools: [] });
  const events = input.ancestryEvents;
  assert.deepEqual(events.map(event => event.kind), ["user", "assistant", "tool_result", "tool_result", "assistant"]);
  events[3]!.secrecy = ["other"];
  input.suffixInstruction = { kind: "compact", instruction: "Compact", compactRange: { start: 0, end: events.length } };
  const compact = projector.projectTurn(input);
  assert.deepEqual(compact.compactionManifest?.eventIds, [events[0]!.id, events[4]!.id]);
  assert.equal(compact.omittedOpenToolGroupsCount, 1);
  assert.doesNotMatch(JSON.stringify(compact.context), /hidden result|other result|toolCall/);
});

test("passive recall stays on the latest live user and preserves the frozen keep and compact prefix", async () => {
  const { append, compact, project, store, identity, surfaceId, model } = setup();
  append("Run regression tests");
  await compact([]);
  const frozen = project().context.messages;
  const card = store.upsertAutoFactCard({
    identityId: identity.id, canonicalKey: "regression", audienceId: surfaceId, scope: "project",
    title: "regression", body: "Run integration tests too.", evidenceKind: "execution_receipt",
    evidenceRefs: ["ev_external"], secrecy: ["public"],
  }).card;
  assert.deepEqual(project().context.messages, frozen);
  append("Run regression tests");
  const live = project();
  assert.deepEqual(live.context.messages.slice(0, frozen.length), frozen);
  assert.deepEqual(live.recalledCardIds, [card.id]);
  assert.match(JSON.stringify(live.context.messages.at(-2)), /recalled_context/);
  const checkpoint = await compact([fold(1, 1)]);
  assert.deepEqual(model.capturedCalls.at(-1)!.projected.context.messages.slice(0, -1), live.context.messages);
  assert.deepEqual(payload(checkpoint).derivedFromCardIds, [card.id]);
});

test("soft-limit hysteresis waits for delta growth, refolds a >40% frozen view and honors hard limits", async () => {
  const { append, compact, project, branchId, limits, harness, model, suffix, store } = setup();
  append("initial");
  const first = await compact([fold(1, 1)]);
  append("one small turn");
  const small = project();
  assert.ok(small.frozenTokens! < small.tokenEstimate * 0.4);
  limits(small.tokenEstimate);
  assert.equal(harness.maybeScheduleBackgroundCompaction(branchId), null);
  append("more detail ".repeat(120));
  model.enqueue(response([]));
  await harness.maybeScheduleBackgroundCompaction(branchId);
  const active = () => store.getEvent(store.getBranch(branchId)!.activeCheckpointEventId!)!;
  assert.equal(payload(active()).view?.baseCheckpointEventId, first.id);
  append("another small turn");
  assert.ok(project().frozenTokens! > small.tokenEstimate * 0.4);
  model.enqueue(response([fold(1, 4, "Consolidated")]));
  await harness.maybeScheduleBackgroundCompaction(branchId);
  assert.equal(payload(active()).view?.baseCheckpointEventId, null);
  assert.match(suffix(), /\[T1\].*initial[\s\S]*\[T4\].*another small turn/);
  assert.equal(project().context.messages.length, 1);
  append("small again");
  limits(small.tokenEstimate - 20, 1);
  model.enqueue(response([fold(1, 1)]));
  await harness.maybeScheduleBackgroundCompaction(branchId);
  assert.equal(payload(active()).epochNo, 4);
});

test("scope revocation rolls back a major and tainted minor to the last clean inherited epoch", async () => {
  const { append, compact, project, branchId, harness, store, identity, surfaceId } = setup();
  append("public first");
  await compact([fold(1, 1, "clean first")]);
  append("public second");
  await compact([fold(1, 1, "clean second")]);
  const clean = project().context.messages;
  append("SECRET raw", ["audience:private"]);
  const third = await compact([fold(1, 1, "SECRET minor")]);
  assert.deepEqual(payload(third).taintCeiling, ["public", "audience:private"]);
  append("public after");
  const major = await compact([fold(1, 4, "SECRET major")], true);
  assert.equal(payload(major).view?.baseCheckpointEventId, null);
  assert.match(JSON.stringify(project().context), /SECRET major/);
  const anchor = harness.anchor(branchId);
  const fork = harness.fork(anchor.id, { goal: "review" });
  const { newForegroundBranch } = store.splitForeground({ anchorId: anchor.id, surfaceId, oldBranchId: branchId, keepEventIds: [] });
  store.revokeScopes(identity.id, ["audience:private"]);
  for (const id of [branchId, fork.id, newForegroundBranch.id]) {
    const projected = harness.project(id);
    assert.equal(projected.checkpointBypassedForTaint, true);
    assert.deepEqual(projected.context.messages.slice(0, 2), clean);
    assert.match(JSON.stringify(projected.context), /public after/);
    assert.doesNotMatch(JSON.stringify(projected.context), /SECRET|public first|public second/);
  }
});

test("card eligibility is rechecked on each author, including an unavailable minor base", async () => {
  const { append, compact, project, branchId, projector, store, identity, surfaceId } = setup();
  append("old");
  await compact([fold(1, 1, "safe fold")]);
  const card = store.createMemoryCard({
    identityId: identity.id, scope: "project", audienceId: surfaceId, title: "PRIVATE", body: "PRIVATE body",
    pinned: true, status: "active", evidenceKind: "user_confirmation", evidenceRefs: [], secrecy: [],
  });
  append("second");
  const second = await compact([fold(1, 1, "PRIVATE fold")]);
  assert.deepEqual(payload(second).derivedFromCardIds, [card.id]);
  append("third");
  await compact([fold(1, 1, "PRIVATE descendant")]);
  assert.equal(project().checkpointBypassedForTaint, false);
  for (const change of [{ audienceId: "group:other" }, { workspaceKey: "/other" }, { expiresAt: 1 },
    { status: "stale" }, { validUnder: { file: "stale" } }, { secrecy: ["other"] }]) {
    const snapshot = store.getBranchProjectionInput(branchId, { modelTools: [] });
    snapshot.workspaceBaseline = { file: "current" };
    Object.assign(snapshot.cards[0]!, change);
    const projected = projector.projectTurn(snapshot);
    assert.equal(projected.checkpointBypassedForTaint, true, JSON.stringify(change));
    assert.match(JSON.stringify(projected.context), /safe fold.*second.*third/);
    assert.doesNotMatch(JSON.stringify(projected.context), /PRIVATE/);
  }
  store.retractMemoryCard(identity.id, card.id);
  assert.equal(project().checkpointBypassedForTaint, true);
  assert.doesNotMatch(JSON.stringify(project().context), /PRIVATE/);
  append("recovery");
  const recovered = await compact([fold(1, 4, "safe recovery")]);
  assert.equal(payload(recovered).view?.baseCheckpointEventId, null);
  assert.equal(project().checkpointBypassedForTaint, false);
});

test("numeric folds reject invalid ranges and hidden IDs atomically, including mixed tool responses", async () => {
  const { append, compact, project, branchId, harness, model, suffix, store } = setup();
  append("visible");
  const hidden = append("HIDDEN", ["other"]);
  append("visible again");
  for (const folds of [
    null, {}, [null], [fold(0, 1)], [fold(2, 1)], [fold(1, 1.5)], [fold(1, 3)], [fold(1, 2), fold(2, 2)],
    [fold(2, 2), fold(1, 1)], [fold(1, 1, " ")], [fold(1, 1, "placeholder")],
    [{ ...fold(1, 1), fromEventId: hidden.user.id }], [{ ...fold(1, 1), fromTurn: "1" }],
  ]) {
    await assert.rejects(compact(folds), /Invalid compaction checkpoint/);
    assert.doesNotMatch(JSON.stringify(model.capturedCalls.at(-1)!.projected.context), /HIDDEN/);
    assert.ok(!suffix().includes(hidden.user.id));
    assert.deepEqual(suffix().match(/\[T\d+\]/g), ["[T1]", "[T2]"]);
  }
  const mixed = assistantToolCalls([{ name: "read", arguments: { path: "a" } }]);
  mixed.content.unshift(...response([]).content);
  model.enqueue(mixed);
  await assert.rejects(harness.compact(branchId, { keepRecentEvents: 0 }), /unexpected tool call/i);
  assert.equal(store.getBranch(branchId)!.activeCheckpointEventId, null);
  const valid = await compact([fold(2, 2)]);
  assert.ok(!payload(valid).derivedFromEventIds.includes(hidden.user.id));
  assert.equal(project().checkpointBypassedForTaint, false);
  assert.doesNotMatch(JSON.stringify(project().context), /HIDDEN|visible again/);
});

test("a minor can extend an unchanged legacy checkpoint and a later omitted folds field resets to legacy", async () => {
  const { append, compact, project } = setup();
  append("original");
  const legacy = await compact();
  const before = project().context.messages;
  assert.match(String(before[0]?.content), /<compaction_checkpoint>/);
  append("delta");
  const minor = await compact([fold(1, 1)]);
  assert.equal(payload(minor).view?.baseCheckpointEventId, legacy.id);
  assert.deepEqual(project().context.messages[0], before[0]);
  append("final");
  await compact();
  assert.deepEqual(project().context.messages.map(message => String(message.content).includes("<compaction_checkpoint>")), [true]);
});
