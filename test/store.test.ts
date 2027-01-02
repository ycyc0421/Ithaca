import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  AnchorBoundaryError,
  BudgetExceededError,
  CrossIdentityReferenceError,
  IthacaError,
  RequestConflictError,
  StaleEpochError,
  ToolGroupError,
  type BootstrapIdentityInput,
  type CompleteToolInvocationInput,
  type CreateBranchFromAnchorInput,
} from "../src/contracts/interfaces.ts";
import type { BranchRecord, ProposalItem, ToolInvocationRecord } from "../src/contracts/types.ts";
import { DEFAULT_SYSTEM_PROMPT, LEGACY_DEFAULT_SYSTEM_PROMPTS } from "../src/config/config.ts";
import { sha256Hex } from "../src/contracts/ids.ts";
import { openSqliteStore, type SqliteIthacaStore } from "../src/store/index.ts";

const bootstrap: BootstrapIdentityInput = {
  name: "Test",
  systemPrompt: "Test agent",
  defaultCapabilities: [{ kind: "fs.read", roots: ["src"] }],
  config: {
    forkMode: "harness_driven",
    defaultModel: { provider: "test", modelId: "test" },
    compaction: { softLimitTokens: 1024, keepRecentTokens: 100, hardReserveTokens: 50 },
    zone0MemoryBudgetTokens: 512,
    forkContextBudgetTokens: 512,
    maxConcurrentWork: 4,
    inlineReadMaxRounds: 2,
    inlineReadMaxBytes: 1024,
    artifactInlineMaxBytes: 32768,
    blobDir: "blobs",
    durability: "normal",
  },
  budgetLimit: { maxTokens: 100, maxTurns: 3, maxDepth: 4 },
};

const stores = new Set<SqliteIthacaStore>();
const directories: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "ithaca-store-"));
  directories.push(dir);
  return dir;
}

function open(path = ":memory:", blobDir?: string) {
  const store = openSqliteStore(path, { blobDir, durability: "full" });
  stores.add(store);
  return store;
}

afterEach(() => {
  for (const store of stores) store.close();
  stores.clear();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("identity refresh migrates former defaults and respects configured and stored custom prompts", () => {
  const store = open();
  assert.equal(LEGACY_DEFAULT_SYSTEM_PROMPTS.length, 3);
  for (const stored of [...LEGACY_DEFAULT_SYSTEM_PROMPTS, "custom"]) {
    const { identity } = store.bootstrapIdentity({ ...bootstrap, systemPrompt: stored });
    store.updateIdentityConfig(identity.id, identity.config, identity.defaultCapabilities, "override");
    assert.equal(store.getIdentity(identity.id)!.systemPrompt, stored);
    store.updateIdentityConfig(identity.id, identity.config, identity.defaultCapabilities, DEFAULT_SYSTEM_PROMPT);
    assert.equal(store.getIdentity(identity.id)!.systemPrompt, stored === "custom" ? stored : DEFAULT_SYSTEM_PROMPT);
  }
});

function fixture(store = open()) {
  const { identity, privateSurface, mainBranch: main } = store.bootstrapIdentity(bootstrap);
  return { store, identity, privateSurface, main };
}

function target(branch: BranchRecord) {
  return {
    identityId: branch.identityId,
    surfaceId: branch.surfaceId,
    branchId: branch.id,
    secrecy: ["audience:private"],
    audience: branch.secrecyCeiling,
  };
}

function user(store: SqliteIthacaStore, branch: BranchRecord, text: string, idempotencyKey?: string) {
  return store.appendEvent({
    ...target(branch),
    kind: "user",
    payload: { text, actorId: "Alice" },
    evidenceKind: "user_statement",
    idempotencyKey,
  });
}

function fork(store: SqliteIthacaStore, parent: BranchRecord, options: Partial<CreateBranchFromAnchorInput> = {}) {
  return store.forkFromAnchor({
    identityId: parent.identityId,
    surfaceId: parent.surfaceId,
    anchorId: options.anchorId ?? store.createAnchor(parent.id).id,
    role: "work",
    goal: "check",
    capabilities: [],
    workspaceMode: "virtual_overlay",
    secrecyCeiling: parent.secrecyCeiling,
    taint: store.getBranch(parent.id)!.taint,
    budgetLimit: parent.budgetLimit,
    ...options,
  });
}

function assistant(): AssistantMessage {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: "openai",
    model: "mock",
    timestamp: 10,
    stopReason: "toolUse",
    content: [
      { type: "toolCall", id: "read1", name: "read", arguments: { path: "first" } },
      { type: "text", text: "working" },
      { type: "toolCall", id: "write1", name: "write", arguments: { path: "second" } },
    ],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function group(store: SqliteIthacaStore, branch: BranchRecord) {
  const lease = store.acquireRunLease(branch.id);
  const input = {
    ...target(branch),
    ...lease,
    assistantMessage: assistant(),
    replaySafeByToolName: { read: true },
  };
  return { input, ...store.openToolGroup(input) };
}

function completion(invocation: ToolInvocationRecord): CompleteToolInvocationInput {
  return {
    invocationId: invocation.id,
    runId: invocation.runId,
    executionGeneration: invocation.executionGeneration,
    status: "completed",
    secrecy: ["audience:private"],
    audience: ["audience:private"],
    resultMessage: {
      role: "toolResult",
      toolCallId: invocation.toolCallId,
      toolName: invocation.toolName,
      timestamp: 11,
      content: [{ type: "text", text: "done" }],
      isError: false,
    },
  };
}

function checkpoint(branch: BranchRecord, head: string, cut: string, epochNo = 1) {
  return {
    ...target(branch),
    expectedPolicyVersion: 1,
    payload: {
      inputHeadEventId: head,
      coveredThroughEventId: cut,
      epochNo,
      summary: "compact",
      rescuedConstraints: [],
      openQuestions: [],
      derivedFromEventIds: [cut],
      derivedFromCardIds: [],
      taintCeiling: branch.secrecyCeiling,
      policyVersion: 1,
    },
  };
}

function item(itemId: string, overrides: Partial<ProposalItem> = {}): ProposalItem {
  return {
    itemId,
    kind: "conclusion",
    evidenceKind: "model_inference",
    summary: itemId,
    evidenceRefs: [],
    scopeTags: ["audience:private"],
    decision: "pending",
    adoptedReceiptId: null,
    ...overrides,
  };
}

function propose(store: SqliteIthacaStore, branch: BranchRecord, items: ProposalItem[]) {
  return store.createProposal({
    ...target(branch),
    sourceHeadEventId: store.getBranch(branch.id)!.headEventId!,
    policyVersion: 1,
    summary: "review",
    items,
  });
}

function accept(proposalId: string, requestId: string, ...ids: string[]) {
  return { proposalId, requestId, selections: ids.map((itemId) => ({ itemId, action: "accept" as const })) };
}

test("T10 bootstrap creates separate foreground roots for private and group audiences", () => {
  const { store, identity, main, privateSurface } = fixture();
  assert.equal(privateSurface.id, "private");
  assert.deepEqual(privateSurface.allowedScopes, ["public", "audience:private"]);
  assert.equal(privateSurface.foregroundBranchId, main.id);
  assert.equal(main.headEventId, null);
  assert.equal(main.role, "main");
  assert.deepEqual(main.capabilities, bootstrap.defaultCapabilities);
  assert.throws(() => store.createAnchor(main.id), AnchorBoundaryError);
  const secret = user(store, main, "secret");
  const { surface, foregroundBranch: lab } = store.createSurface({
    id: "group:lab",
    identityId: identity.id,
    audienceKind: "group",
    allowedScopes: ["public", "audience:group:lab"],
  });
  assert.equal(surface.foregroundBranchId, lab.id);
  assert.equal(lab.parentBranchId, null);
  assert.equal(lab.headEventId, null);
  const shared = store.appendEvent({
    ...target(lab),
    kind: "user",
    payload: { text: "lab" },
    secrecy: ["public"],
    evidenceKind: "user_statement",
  });
  assert.equal(shared.seq, secret.seq + 1);
  assert.deepEqual(store.getBranchProjectionInput(lab.id, { modelTools: [] }).ancestryEvents, [shared]);
  assert.deepEqual(store.getAncestry(secret.id), [secret]);
  assert.equal(store.listSurfaces(identity.id).length, 2);
  assert.deepEqual(store.listBranches(identity.id, { surfaceId: surface.id }), [store.getBranch(lab.id)]);
});

test("cross-identity references fail before writing events, forks, inbox items or receipts", () => {
  const { store, main } = fixture();
  const other = store.bootstrapIdentity(bootstrap).mainBranch;
  const event = user(store, main, "mine");
  const anchor = store.createAnchor(main.id);
  const proposal = propose(store, main, [item("one")]);
  assert.throws(() => fork(store, other, { anchorId: anchor.id }), CrossIdentityReferenceError);
  assert.throws(
    () =>
      store.appendEvent({
        ...target(other),
        kind: "user",
        payload: { text: "bad" },
        sourceEventId: event.id,
        evidenceKind: "user_statement",
      }),
    CrossIdentityReferenceError,
  );
  assert.throws(
    () =>
      store.enqueueInbox({
        identityId: other.identityId,
        targetBranchId: other.id,
        deliveryKind: "steer",
        payload: {},
        secrecy: [],
        sourceEventId: event.id,
      }),
    CrossIdentityReferenceError,
  );
  assert.throws(
    () => store.joinProposal({ ...accept(proposal.id, "bad", "one"), targetBranchId: other.id }),
    CrossIdentityReferenceError,
  );
  assert.equal(store.getReceiptByRequestId("bad"), null);
  assert.equal(store.getBranch(other.id)?.headEventId, null);
  assert.equal(user(store, other, "own").seq, 1);
});

test("fork shares exact ancestry and snapshots, declassified fork starts fresh, append replays once", () => {
  const { store, main, identity } = fixture();
  const root = user(store, main, "root", "once");
  assert.deepEqual(user(store, main, "duplicate", "once"), root);
  assert.equal(store.getIdentity(identity.id)?.nextEventSeq, 2);
  assert.equal(store.getBranch(main.id)?.headVersion, 1);
  const overlay = {
    file: { baseSha256: null, baseArtifactId: null, stagedArtifactId: null, stagedSha256: null, deleted: true },
  };
  store.updateBranchOverlay(main.id, overlay);
  const anchor = store.createAnchor(main.id, "files");
  store.updateBranchOverlay(main.id, {});
  const privateTail = user(store, main, "later");
  const worker = fork(store, main, {
    anchorId: anchor.id,
    forkContext: {
      goal: "review",
      injectedCardIds: [],
      injectedCardSnippets: [],
      staleWarnings: [],
    },
  });
  assert.equal(worker.depth, 1);
  assert.equal(worker.parentBranchId, main.id);
  assert.deepEqual(worker.overlay, overlay);
  assert.deepEqual(store.getBranch(main.id)?.overlay, {});
  const childEvent = user(store, worker, "child");
  assert.deepEqual(
    store.getAncestry(childEvent.id).map((row) => row.kind),
    ["user", "fork_context", "user"],
  );
  assert.equal(store.isAncestor(root.id, childEvent.id), true);
  assert.equal(store.isAncestor(privateTail.id, childEvent.id), false);
  const fresh = fork(store, main, { anchorId: anchor.id, declassifiedStart: true, taint: [] });
  assert.equal(fresh.headEventId, null);
  assert.deepEqual(fresh.taint, []);
});

test("parallel group closes in reverse completion order and projects by call index across a fork", () => {
  const { store, main } = fixture();
  const { input, assistantEvent, invocations } = group(store, main);
  assert.deepEqual(
    invocations.map((row) => [row.callIndex, row.replaySafe]),
    [
      [0, true],
      [1, false],
    ],
  );
  assert.throws(() => store.acquireRunLease(main.id), RequestConflictError);
  assert.throws(() => store.openToolGroup(input), ToolGroupError);
  assert.throws(() => store.createAnchor(main.id), AnchorBoundaryError);
  assert.throws(() => store.drainInboxAtBoundary(main.id), ToolGroupError);
  assert.throws(
    () => store.commitCheckpoint(checkpoint(main, assistantEvent.id, assistantEvent.id)),
    ToolGroupError,
  );
  assert.throws(
    () => store.completeToolInvocation({ ...completion(invocations[1]!), runId: "stale" }),
    ToolGroupError,
  );
  const second = store.completeToolInvocation(completion(invocations[1]!));
  assert.equal(second.groupClosed, false);
  assert.throws(() => store.completeToolInvocation(completion(invocations[1]!)), ToolGroupError);
  const first = store.completeToolInvocation(completion(invocations[0]!));
  assert.equal(first.groupClosed, true);
  const child = fork(store, main);
  const projection = store.getBranchProjectionInput(child.id, { modelTools: [] });
  assert.deepEqual(projection.toolInvocationsByAssistantEvent[assistantEvent.id], [
    first.invocation,
    second.invocation,
  ]);
  assert.deepEqual(projection.ancestryEvents, [assistantEvent, second.resultEvent, first.resultEvent]);
});

test("cancellation closes every tool, releases reserves, cancels inbox and fences late callbacks", () => {
  const { store, main, identity } = fixture();
  const { input, invocations } = group(store, main);
  store.reserveBudget(main.id, 50);
  store.enqueueInbox({
    identityId: identity.id,
    targetBranchId: main.id,
    deliveryKind: "steer",
    payload: {},
    secrecy: [],
  });
  const { branch, closedInvocations } = store.cancelBranch(main.id);
  assert.equal(branch.runStatus, "idle");
  assert.equal(branch.activeRunId, null);
  assert.equal(branch.lifecycleStatus, "cancelled");
  assert.equal(branch.executionGeneration, input.executionGeneration + 1);
  assert.equal(store.getIdentity(identity.id)?.budgetReservedTokens, 0);
  assert.deepEqual(store.listQueuedInbox(main.id), []);
  assert.deepEqual(store.listOpenToolInvocations(main.id), []);
  assert.equal(closedInvocations.length, 2);
  for (const row of closedInvocations) {
    assert.equal(row.status, "cancelled");
    const payload = store.getEvent(row.resultEventId!)!.payload;
    assert.ok(
      "synthetic" in payload && payload.synthetic && payload.message.isError && payload.reason === "cancelled",
    );
  }
  assert.throws(() => store.acquireRunLease(main.id), RequestConflictError);
  assert.throws(() => store.completeToolInvocation(completion(invocations[0]!)), ToolGroupError);
  const stale = (error: unknown) => error instanceof IthacaError && error.code === "STALE_LEASE";
  assert.throws(() => store.updateBranchRunStatus(main.id, "running", input), stale);
  assert.throws(
    () =>
      store.appendEvent({
        ...target(main),
        kind: "user",
        payload: { text: "late" },
        evidenceKind: "user_statement",
        fencing: input,
      }),
    stale,
  );
});

test("startup recovery closes interrupted groups including replay-safe calls so the next turn can start", () => {
  const path = join(tempDir(), "test.db");
  const { store, main, identity } = fixture(open(path));
  user(store, main, "root");
  const child = fork(store, main);
  const { input } = group(store, child);
  store.updateBranchRunStatus(child.id, "suspended", input);
  store.acquireRunLease(main.id);
  store.reserveBudget(child.id, 20);
  store.reserveBudget(main.id, 5);
  store.close();
  stores.delete(store);
  const recovered = open(path);
  const { interruptedBranches, closedInvocations } = recovered.recoverInterruptedRuns(identity.id);
  assert.equal(interruptedBranches.length, 2);
  assert.ok(
    interruptedBranches.every(
      (row) => row.runStatus === "interrupted" && !row.activeRunId && !row.budgetReservedTokens,
    ),
  );
  assert.equal(recovered.getIdentity(identity.id)?.budgetReservedTokens, 0);
  assert.deepEqual(
    closedInvocations.map((row) => [row.status, !!row.resultEventId]),
    [
      ["interrupted", true],
      ["interrupted", true],
    ],
  );
  const payload = recovered.getEvent(closedInvocations[1]!.resultEventId!)!.payload;
  assert.ok(
    "synthetic" in payload && payload.synthetic && payload.reason === "interrupted" && payload.message.isError,
  );
  assert.equal(recovered.recoverInterruptedRuns(identity.id).interruptedBranches.length, 0);
  assert.deepEqual(recovered.listOpenToolInvocations(child.id), []);
  recovered.createAnchor(child.id);
  assert.equal(group(recovered, child).input.executionGeneration, input.executionGeneration + 2);
});

test("split carries mandatory and selected events in order, partitions inbox and isolates live worker", () => {
  const { store, main, identity } = fixture();
  const root = user(store, main, "begin");
  const anchor = store.createAnchor(main.id);
  const kept = user(store, main, "preserve");
  user(store, main, "discard");
  const proposal = propose(store, main, [item("finding")]);
  const { receipt } = store.joinProposal(accept(proposal.id, "apply", "finding"));
  store.revokeScopes(identity.id, ["project:old"]);
  const revocation = store.getBranch(main.id)!.headEventId!;
  const { input, invocations } = group(store, main);
  const inbox = {
    identityId: identity.id,
    targetBranchId: main.id,
    sourceEventId: kept.id,
    payload: { text: "queued" },
    secrecy: ["audience:private"],
  };
  const queued = store.enqueueInbox({ ...inbox, deliveryKind: "user_input" });
  const steer = store.enqueueInbox({ ...inbox, deliveryKind: "steer" });
  const before = store.getBranch(main.id)!;
  const request = {
    surfaceId: main.surfaceId,
    oldBranchId: main.id,
    anchorId: anchor.id,
    keepEventIds: [revocation, kept.id, kept.id],
    workerGoal: "finish",
    workerStatusNote: "in progress",
    newUserMessage: { text: "next" },
    expectedHeadVersion: before.headVersion,
  };
  assert.throws(() => store.splitForeground({ ...request, expectedHeadVersion: 0 }), RequestConflictError);
  assert.throws(() => store.splitForeground({ ...request, keepEventIds: [root.id] }), AnchorBoundaryError);
  assert.equal(store.listBranches(identity.id).length, 1);
  const { workerBranch, newForegroundBranch: next, carriedEvents, newUserEvent } = store.splitForeground(request);
  assert.equal(workerBranch.role, "work");
  assert.equal(workerBranch.goal, "finish");
  assert.equal(workerBranch.activeRunId, input.runId);
  assert.equal(workerBranch.executionGeneration, input.executionGeneration);
  assert.equal(workerBranch.headEventId, before.headEventId);
  assert.deepEqual(store.listOpenToolInvocations(main.id), invocations);
  assert.deepEqual(store.listQueuedInbox(main.id), [steer]);
  assert.equal(next.role, "main");
  assert.equal(next.parentBranchId, null);
  assert.equal(next.originAnchorId, anchor.id);
  assert.deepEqual(next.capabilities, anchor.capabilitiesSnapshot);
  assert.equal(store.getSurface(main.surfaceId)?.foregroundBranchId, next.id);
  assert.deepEqual(
    carriedEvents.map((event) => event.sourceEventId),
    [kept.id, receipt.appliedEventId, revocation],
  );
  assert.deepEqual(carriedEvents[0]?.payload, {
    text: "preserve",
    originalKind: "user",
    originalBranchId: main.id,
    originalActorId: "Alice",
    originalGoal: null,
  });
  assert.equal(carriedEvents[0]?.evidenceKind, kept.evidenceKind);
  assert.deepEqual(carriedEvents[0]?.secrecy, kept.secrecy);
  const projection = store.getBranchProjectionInput(next.id, { modelTools: [] });
  assert.deepEqual(
    projection.ancestryEvents.map((event) => event.kind),
    ["user", "carry", "carry", "carry", "user", "status", "user"],
  );
  assert.deepEqual(projection.ancestryEvents[4]?.payload, queued.payload);
  assert.equal(projection.activeBackgroundBranches[0]?.branchId, main.id);
  assert.equal(newUserEvent?.id, next.headEventId);
  assert.throws(() => store.splitForeground(request), RequestConflictError);
  store.cancelBranch(workerBranch.id);
  assert.deepEqual(store.getBranch(next.id), next);
  assert.equal(store.acquireRunLease(next.id).branch.runStatus, "running");
});

test("T13 checkpoint cuts advance strictly, lock to anchors and reject stale split suffixes", () => {
  const { store, main } = fixture();
  const root = user(store, main, "root");
  const second = user(store, main, "second");
  const first = store.commitCheckpoint(checkpoint(main, second.id, root.id));
  const anchor = store.createAnchor(main.id);
  const suffix = user(store, main, "worker only");
  const latest = store.commitCheckpoint(checkpoint(main, suffix.id, second.id, 2));
  assert.equal(latest.branch.activeCheckpointEventId, latest.checkpointEvent.id);
  assert.throws(() => store.commitCheckpoint(checkpoint(main, suffix.id, root.id, 3)), StaleEpochError);
  assert.throws(() => store.commitCheckpoint(checkpoint(main, suffix.id, second.id, 3)), StaleEpochError);
  assert.throws(() => store.commitCheckpoint(checkpoint(main, second.id, suffix.id, 3)), StaleEpochError);
  const child = fork(store, main, { anchorId: anchor.id });
  assert.equal(child.activeCheckpointEventId, first.checkpointEvent.id);
  assert.equal(fork(store, main, { anchorId: anchor.id, declassifiedStart: true }).activeCheckpointEventId, null);
  const { newForegroundBranch: next } = store.splitForeground({
    oldBranchId: main.id,
    surfaceId: main.surfaceId,
    anchorId: anchor.id,
    keepEventIds: [],
  });
  assert.deepEqual(
    store.getBranchProjectionInput(next.id, { modelTools: [] }).activeCheckpoint,
    first.checkpointEvent,
  );
  assert.throws(() => store.commitCheckpoint(checkpoint(next, suffix.id, second.id, 3)), StaleEpochError);
  const pending = checkpoint(next, anchor.eventId, second.id, 3);
  store.revokeScopes(main.identityId, ["path:old"]);
  assert.throws(() => store.commitCheckpoint(pending), StaleEpochError);
});

test("T13 same-cut replacement requires a fresh, independent Major without split tool groups", () => {
  const { store, main } = fixture();
  user(store, main, "original task");
  const { assistantEvent, invocations } = group(store, main);
  const first = store.completeToolInvocation(completion(invocations[0]!)).resultEvent;
  const last = store.completeToolInvocation(completion(invocations[1]!)).resultEvent;
  const old = store.commitCheckpoint(checkpoint(main, last.id, last.id));
  const head = user(store, main, "pending");
  const input = checkpoint(main, head.id, last.id, 2);
  const fold = { fromEventId: assistantEvent.id, toEventId: last.id, summary: "Consolidated tool observations" };
  const view = { v: 1 as const, baseCheckpointEventId: null, folds: [fold] };
  const payload = { ...input.payload, view, derivedFromEventIds: [assistantEvent.id, first.id, last.id] };
  const major = { ...input, major: true, payload };
  assert.throws(() => store.commitCheckpoint({ ...input, major: true }), StaleEpochError);
  assert.throws(() => store.commitCheckpoint({ ...major, major: false }), StaleEpochError);
  for (const change of [
    { epochNo: 1 }, { epochNo: 3 }, { policyVersion: 2 },
    { inputHeadEventId: last.id }, { inputHeadEventId: old.checkpointEvent.id },
    { view: { ...view, folds: [] } },
    { view: { ...view, baseCheckpointEventId: old.checkpointEvent.id, folds: [] } },
  ]) {
    assert.throws(() => store.commitCheckpoint({ ...major, payload: { ...payload, ...change } }), StaleEpochError);
  }
  assert.throws(() => store.commitCheckpoint({
    ...major, payload: { ...payload, view: { ...view, folds: [{ ...fold, toEventId: first.id }] } },
  }), ToolGroupError);
  assert.equal(store.getBranch(main.id)!.activeCheckpointEventId, old.checkpointEvent.id);
  const replacement = store.commitCheckpoint(major);
  assert.equal(replacement.branch.activeCheckpointEventId, replacement.checkpointEvent.id);
  assert.throws(() => store.commitCheckpoint(major), StaleEpochError);
});

test("inbox deduplicates source deliveries and drains selected kinds exactly once", () => {
  const { store, main } = fixture();
  const event = user(store, main, "original");
  const base = {
    identityId: main.identityId,
    targetBranchId: main.id,
    sourceEventId: event.id,
    payload: { text: "input" },
    secrecy: [],
  };
  const steer = { ...base, deliveryKind: "steer" as const };
  const queued = store.enqueueInbox(steer);
  assert.deepEqual(store.enqueueInbox(steer), queued);
  store.enqueueInbox({ ...base, deliveryKind: "follow_up" });
  store.enqueueInbox({ ...base, deliveryKind: "fault_result" });
  const { deliveredItems, events } = store.drainInboxAtBoundary(main.id, ["steer"]);
  assert.equal(events[0]?.kind, "steer");
  assert.equal(deliveredItems[0]?.deliveredEventId, events[0]?.id);
  assert.deepEqual(store.enqueueInbox(steer), deliveredItems[0]);
  assert.deepEqual(
    store.drainInboxAtBoundary(main.id).events.map((e) => e.kind),
    ["user", "status"],
  );
  assert.deepEqual(store.drainInboxAtBoundary(main.id).events, []);
});

test("T06/T12 proposal replay, overlapping frontends and failed worker evidence adoption", () => {
  const { store, main } = fixture();
  user(store, main, "root");
  const worker = fork(store, main);
  const { invocations } = group(store, worker);
  for (const call of invocations) {
    const result = completion(call);
    store.completeToolInvocation({
      ...result,
      status: "failed",
      resultMessage: { ...result.resultMessage, isError: true },
    });
  }
  store.cancelBranch(worker.id);
  const old = propose(store, worker, [item("outdated")]);
  const proposal = propose(store, worker, [
    item("log", {
      kind: "evidence",
      evidenceKind: "tool_observation",
      evidenceRefs: [store.getBranch(worker.id)!.headEventId!],
    }),
    item("summary"),
    item("discard"),
  ]);
  assert.equal(store.getProposal(old.id)?.status, "superseded");
  assert.equal(proposal.revision, old.revision + 1);
  const request = {
    ...accept(proposal.id, "req-1"),
    expectedHeadVersion: 1,
    selections: [{ itemId: "log", action: "accept" as const, editedSummary: "confirmed failure" }],
  };
  assert.throws(() => store.joinProposal({ ...request, expectedHeadVersion: 99 }), RequestConflictError);
  const first = store.joinProposal(request);
  assert.equal(first.replay, false);
  assert.equal(first.receipt.targetBranchId, main.id);
  const note = store.getEvent(first.receipt.appliedEventId!)!;
  assert.equal(note.kind, "receipt_note");
  assert.ok("acceptedSummary" in note.payload && note.payload.acceptedSummary === "confirmed failure");
  assert.deepEqual(store.joinProposal(request), { ...first, replay: true });
  assert.throws(() => store.joinProposal(accept(proposal.id, "req-1", "summary")), RequestConflictError);
  const second = store.joinProposal({
    ...accept(proposal.id, "req-2"),
    selections: [
      ...accept(proposal.id, "req-2", "log", "summary").selections,
      { itemId: "discard", action: "reject" },
    ],
  });
  assert.deepEqual(
    second.receipt.decisions.map((row) => row.outcome),
    ["already_adopted", "accepted", "rejected"],
  );
  assert.equal(second.proposal.status, "resolved");
  assert.equal(second.proposal.items[0]?.adoptedReceiptId, first.receipt.id);
  const overlap = store.joinProposal(accept(proposal.id, "req-3", "summary"));
  assert.equal(overlap.receipt.decisions[0]?.outcome, "already_adopted");
  assert.equal(overlap.receipt.appliedEventId, null);
  assert.equal(store.getBranch(main.id)?.headVersion, 3);
});

test("receipt notes queue behind tools and link to receipts once the boundary drains", () => {
  const { store, main } = fixture();
  const { invocations } = group(store, main);
  const proposal = propose(store, main, [item("one"), item("two")]);
  const request = accept(proposal.id, "one", "one", "two");
  const { receipt } = store.joinProposal(request);
  assert.equal(receipt.appliedEventId, null);
  assert.equal(store.listQueuedInbox(main.id).length, 1);
  assert.equal(store.joinProposal(request).replay, true);
  for (const call of invocations) store.completeToolInvocation(completion(call));
  const { events } = store.drainInboxAtBoundary(main.id);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, "receipt_note");
  assert.equal(store.getReceiptByRequestId("one")?.appliedEventId, events[0]?.id);
  assert.deepEqual(store.listQueuedInbox(main.id), []);
});

test("T07 patch errors stay pending for retry, conflicts and already satisfied results persist", () => {
  const { store, main } = fixture();
  user(store, main, "start");
  const proposal = propose(
    store,
    main,
    ["conflict", "already_satisfied", "accepted", "error"].map((id) =>
      item(id, {
        kind: "patch",
        patchDraft: {
          relativePath: id,
          operation: "create",
          stagedArtifactId: null,
          targetSha256: "hash",
          baseSha256: null,
          diffPreview: "+",
        },
      }),
    ),
  );
  const noApply = store.joinProposal(accept(proposal.id, "missing", "accepted"));
  assert.equal(noApply.receipt.decisions[0]?.outcome, "error");
  assert.equal(noApply.proposal.items[2]?.decision, "pending");
  const request = accept(proposal.id, "retry", ...proposal.items.map((row) => row.itemId));
  const result = store.joinProposal(request, {
    patchApplicator: {
      applyPatch(patch) {
        const outcome = patch.relativePath;
        assert.ok(
          outcome === "accepted" ||
            outcome === "already_satisfied" ||
            outcome === "conflict" ||
            outcome === "error",
        );
        return { outcome, beforeSha256: null, afterSha256: "hash" };
      },
    },
  });
  assert.deepEqual(
    result.proposal.items.map((row) => row.decision),
    ["conflict", "already_satisfied", "accepted", "pending"],
  );
  assert.equal(result.receipt.decisions[2]?.afterSha256, "hash");
  assert.equal(result.proposal.status, "open");
  assert.equal(
    store.joinProposal(request, {
      patchApplicator: {
        applyPatch() {
          throw Error("double application");
        },
      },
    }).replay,
    true,
  );
});

test("T11 memory chain M09 to M17, explicit endorsement and revocation across foreground surfaces", () => {
  const { store, main, identity } = fixture();
  const root = user(store, main, "statement");
  const { foregroundBranch: group } = store.createSurface({
    identityId: identity.id,
    id: "group:lab",
    audienceKind: "group",
    allowedScopes: ["public"],
  });
  const draft = { scope: "personal" as const, audienceId: "private", title: "M09", body: "old", pinned: true };
  const m09 = store.createMemoryCard({
    ...draft,
    id: "M09",
    identityId: identity.id,
    status: "active",
    evidenceKind: "user_statement",
    evidenceRefs: [root.id],
    secrecy: ["audience:private"],
  });
  const proposal = propose(store, main, [
    item("card", {
      kind: "memory_card",
      cardDraft: { ...draft, title: "M17", body: "new", supersedesCardId: m09.id },
      evidenceRefs: [root.id],
    }),
  ]);
  const request = {
    proposalId: proposal.id,
    requestId: "card",
    selections: [
      { itemId: "card", action: "accept" as const, declassifyTo: ["project:x"], endorseAsUserConfirmation: true },
    ],
  };
  assert.throws(
    () =>
      store.joinProposal(request, {
        validatePersonalEvidence() {
          throw Error("bad evidence");
        },
      }),
    /bad evidence/,
  );
  assert.equal(store.getReceiptByRequestId(request.requestId), null);
  assert.equal(store.getMemoryCard(m09.id)?.status, "active");
  const { receipt } = store.joinProposal(request);
  const m17 = store.getMemoryCard(receipt.decisions[0]!.createdCardId!)!;
  assert.equal(m17.lineageId, m09.lineageId);
  assert.equal(m17.versionNo, 2);
  assert.equal(m17.supersedesCardId, m09.id);
  assert.equal(m17.originReceiptId, receipt.id);
  assert.equal(m17.pinned, true);
  assert.equal(m17.evidenceKind, "user_confirmation");
  assert.deepEqual(m17.secrecy, ["project:x"]);
  assert.equal(store.getMemoryCard(m09.id)?.status, "superseded");
  assert.deepEqual(store.createAnchor(main.id).activeCardIds, [m17.id]);
  const revoked = store.revokeScopes(identity.id, ["project:x", "project:x"], "policy");
  assert.equal(revoked.identity.policyVersion, 2);
  assert.deepEqual(revoked.revokedCardIds, [m17.id]);
  assert.deepEqual(store.getIdentity(identity.id)?.revokedScopes, ["project:x"]);
  assert.equal(store.getMemoryCard(m17.id)?.status, "revoked");
  for (const branch of [main, group]) {
    const projection = store.getBranchProjectionInput(branch.id, { modelTools: [] });
    assert.equal(projection.ancestryEvents.at(-1)?.kind, "revocation");
    assert.deepEqual(projection.cards, []);
  }
});

test("T14 nested reservations enforce parent and identity limits and roll back partial writes", () => {
  const { store, main, identity } = fixture();
  user(store, main, "root");
  const child = fork(store, main, { budgetLimit: { ...main.budgetLimit, maxTokens: 80, maxTurns: 1 } });
  const nested = fork(store, child, { budgetLimit: main.budgetLimit });
  const sibling = fork(store, main);
  const usage = { inputTokens: 30, outputTokens: 10, turns: 1, cacheReadTokens: 3, cacheWriteTokens: 5 };
  store.reserveBudget(nested.id, 60);
  store.reserveBudget(sibling.id, 20);
  assert.throws(() => store.reserveBudget(nested.id, 21), BudgetExceededError);
  assert.throws(() => store.reserveBudget(sibling.id, 21), BudgetExceededError);
  assert.equal(store.getBranch(nested.id)?.budgetReservedTokens, 60);
  assert.equal(store.getBranch(child.id)?.budgetReservedTokens, 60);
  assert.equal(store.getBranch(sibling.id)?.budgetReservedTokens, 20);
  assert.equal(store.getBranch(main.id)?.budgetReservedTokens, 80);
  assert.equal(store.getIdentity(identity.id)?.budgetReservedTokens, 80);
  const { foregroundBranch: group } = store.createSurface({
    identityId: identity.id,
    id: "group:lab",
    audienceKind: "group",
    allowedScopes: ["public"],
  });
  assert.throws(() => store.reserveBudget(group.id, 21), BudgetExceededError);
  assert.equal(store.getBranch(group.id)?.budgetReservedTokens, 0);
  store.settleBudget(nested.id, 60, usage);
  for (const id of [nested.id, child.id, main.id]) assert.deepEqual(store.getBranch(id)?.budgetUsed, usage);
  assert.deepEqual(store.getIdentity(identity.id)?.budgetUsed, usage);
  assert.equal(store.getIdentity(identity.id)?.budgetReservedTokens, 20);
  assert.equal(store.getBranch(child.id)?.budgetReservedTokens, 0);
  assert.throws(() => store.reserveBudget(nested.id, 1), BudgetExceededError);
  assert.equal(store.getBranch(nested.id)?.budgetReservedTokens, 0);
  const expired = fork(store, main, { budgetLimit: { ...main.budgetLimit, deadlineAt: Date.now() - 1 } });
  assert.throws(
    () => store.reserveBudget(fork(store, expired, { budgetLimit: main.budgetLimit }).id, 1),
    BudgetExceededError,
  );
});

test("artifacts use UTF-8 bytes at the 32 KiB inline boundary and content-addressed spill files", () => {
  const dir = tempDir();
  const { store, main } = fixture(open(":memory:", dir));
  const inline = "é".repeat(16384);
  const content = inline + "!";
  const base = { ...target(main), kind: "tool_output" as const, evidenceKind: "tool_observation" as const };
  const small = store.createArtifact({ ...base, content: inline });
  assert.equal(small.byteLength, 32768);
  assert.equal(small.inlineText, inline);
  assert.equal(small.blobPath, null);
  assert.equal(store.readArtifactContent(small.id), inline);
  const large = store.createArtifact({ ...base, content });
  assert.equal(large.byteLength, 32769);
  assert.equal(large.inlineText, null);
  assert.equal(large.sha256, sha256Hex(content));
  assert.equal(large.blobPath, join(dir, `${large.sha256}.blob`));
  assert.equal(readFileSync(large.blobPath!, "utf8"), content);
  assert.equal(store.readArtifactContent(large.id), content);
  assert.equal(store.createArtifact({ ...base, content }).blobPath, large.blobPath);
  assert.equal(store.readArtifactContent("unknown"), null);
});

test("a failed COMMIT rolls back the event and leaves the same connection usable", () => {
  const { store, main } = fixture();
  // Defer a real FK violation until COMMIT without changing the production schema.
  const db = store["db"];
  db.exec(`
    CREATE TEMP TRIGGER break_commit AFTER INSERT ON events BEGIN
      UPDATE events SET source_event_id = 'missing' WHERE id = NEW.id;
    END;
    PRAGMA defer_foreign_keys = ON;
  `);
  assert.throws(() => user(store, main, "rollback"), /FOREIGN KEY constraint failed/i);
  assert.equal(db.isTransaction, false);
  assert.equal(store.getBranch(main.id)?.headVersion, 0);
  db.exec("DROP TRIGGER break_commit");
  assert.equal(user(store, main, "recovered").seq, 1);
});

test("writer contention exhausts bounded BEGIN retries without running the transaction body", () => {
  const path = join(tempDir(), "writer.db");
  const { store, main } = fixture(open(path));
  const second = open(path);
  second["db"].exec("PRAGMA busy_timeout = 0");
  store["db"].exec("BEGIN IMMEDIATE");
  try {
    assert.throws(() => user(second, main, "blocked"), /locked|busy/i);
    assert.equal(second["db"].isTransaction, false);
  } finally {
    store["db"].exec("ROLLBACK");
  }
  assert.equal(user(second, main, "ok").seq, 1);
  assert.equal(store.getBranch(main.id)?.headVersion, 1);
});
