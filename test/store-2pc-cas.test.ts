import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { RequestConflictError, StaleEpochError } from "../src/contracts/interfaces.ts";
import type { ForkContextPayload, ProposalItem } from "../src/contracts/types.ts";
import { openSqliteStore, type SqliteIthacaStore } from "../src/store/index.ts";
import { createWorkspaceView } from "../src/workspace/index.ts";

const stores = new Set<SqliteIthacaStore>();
const roots: string[] = [];

afterEach(() => {
  for (const store of stores) store.close();
  stores.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function open(path: string) {
  const store = openSqliteStore(path);
  stores.add(store);
  return store;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ithaca-join-"));
  roots.push(root);
  const path = join(root, "store.db");
  const store = open(path);
  const { mainBranch: main, identity } = store.bootstrapIdentity({
    name: "Test",
    systemPrompt: "Test",
    defaultCapabilities: [],
    workspaceRoot: root,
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
      blobDir: root,
      durability: "normal",
    },
    budgetLimit: { maxTokens: 1000, maxTurns: 3, maxDepth: 4 },
  });
  const target = {
    identityId: identity.id, surfaceId: main.surfaceId, branchId: main.id,
    secrecy: [], audience: main.secrecyCeiling,
  };
  function append(text: string) {
    return store.appendEvent({ ...target, kind: "user", payload: { text }, evidenceKind: "user_statement" });
  }
  const first = append("start");
  function fork(anchorId: string, forkContext?: ForkContextPayload) {
    return store.forkFromAnchor({
      ...target, anchorId, forkContext, role: "work", goal: "review", capabilities: [],
      workspaceMode: "virtual_overlay", secrecyCeiling: main.secrecyCeiling, taint: [], budgetLimit: main.budgetLimit,
    });
  }
  function propose(items: ProposalItem[], branchId = main.id) {
    return store.createProposal({
      ...target, branchId, summary: "review", sourceHeadEventId: first.id, policyVersion: 1, items,
    });
  }
  const card = {
    identityId: identity.id, scope: "project" as const, audienceId: "private",
    title: "Original", body: "Original body", status: "active" as const,
    evidenceKind: "user_statement" as const, evidenceRefs: [first.id], secrecy: [],
  };
  const staging = createWorkspaceView({ mode: "virtual_overlay", rootDir: root, artifactStore: store, ...target });
  const disk = createWorkspaceView({ mode: "direct", rootDir: root, artifactStore: store, ...target });
  function patch(file: string) {
    writeFileSync(join(root, file), "base");
    const { patchDraft, overlay } = staging.writeFile(file, "target");
    store.updateBranchOverlay(main.id, overlay);
    return item(file, { kind: "patch", patchDraft });
  }
  return { root, path, store, main, identity, target, append, first, fork, propose, card, patch, disk };
}

function item(itemId: string, overrides: Partial<ProposalItem> = {}): ProposalItem {
  return {
    itemId, kind: "conclusion", summary: itemId, evidenceKind: "user_statement",
    evidenceRefs: [], scopeTags: [], decision: "pending", adoptedReceiptId: null, ...overrides,
  };
}

function accept(proposalId: string, ...ids: string[]) {
  return { proposalId, requestId: "review", selections: ids.map(itemId => ({ itemId, action: "accept" as const })) };
}

function failFinalization(store: SqliteIthacaStore) {
  store["db"].exec(`
    CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON receipts BEGIN
      SELECT RAISE(ABORT, 'simulated Tx2 failure');
    END;
  `);
}

test("Tx1 rolls back a stale card supersede before the earlier selected patch reaches disk", () => {
  const { store, root, card, propose, patch, disk } = fixture();
  const old = store.createMemoryCard(card);
  const draft = { ...card, supersedesCardId: old.id };
  const proposal = propose([patch("file"), item("card", { kind: "memory_card", cardDraft: draft })]);
  store.createMemoryCard(draft);
  const request = accept(proposal.id, "file", "card");
  let calls = 0;
  assert.throws(() => store.joinProposal(request, {
    patchApplicator: { applyPatch(patch) { calls++; return disk.applyPatchToDisk(patch); } },
  }), RequestConflictError);
  assert.equal(calls, 0);
  assert.equal(readFileSync(join(root, "file"), "utf8"), "base");
  assert.equal(store.getReceiptByRequestId(request.requestId), null);
  assert.deepEqual(store.getProposal(proposal.id), proposal);
});

test("Tx1 reserves the lineage and request while another connection can write during patch I/O", () => {
  const { store, path, main, card, propose, patch, disk } = fixture();
  const other = open(path);
  const previous = store.createMemoryCard(card);
  const draft = { ...card, supersedesCardId: previous.id };
  const proposal = propose([patch("file"), item("card", { kind: "memory_card", cardDraft: draft })]);
  const request = accept(proposal.id, "file", "card");
  const { receipt } = store.joinProposal(request, {
    patchApplicator: {
      applyPatch(patch) {
        assert.equal(store["db"].isTransaction, false);
        assert.equal(other.getProposal(proposal.id)?.items[0]?.decision, "applying");
        other.updateBranchTaint(main.id, ["project:new"]);
        other.recoverInterruptedRuns(main.identityId);
        assert.equal(other.getReceiptByRequestId(request.requestId), null);
        assert.throws(() => other.joinProposal(request), RequestConflictError);
        assert.throws(() => other.joinProposal({ ...request, requestId: "overlap" }), RequestConflictError);
        assert.throws(() => other.createMemoryCard(draft), RequestConflictError);
        return disk.applyPatchToDisk(patch);
      },
    },
  });
  assert.deepEqual(receipt.decisions.map(d => d.outcome), ["accepted", "accepted"]);
  assert.equal(other.getMemoryCard(receipt.decisions[1]!.createdCardId!)?.originReceiptId, receipt.id);
  assert.equal(other.joinProposal(request).replay, true);
});

test("process exit after Tx1 leaves an untouched patch retryable and only the orphan lease recoverable", () => {
  const { store, main, path, propose, patch, disk, fork } = fixture();
  const worker = fork(store.createAnchor(main.id).id);
  const lease = store.acquireRunLease(main.id);
  const request = accept(propose([patch("file")]).id, "file");
  const child = spawnSync(process.execPath, ["--eval", `
    import { openSqliteStore } from "./src/store/index.ts";
    const store = openSqliteStore(process.env.TEST_DB);
    const recovered = store.recoverInterruptedRuns(process.env.TEST_IDENTITY);
    if (recovered.interruptedBranches.length) process.exit(1);
    store.acquireRunLease(process.env.TEST_WORKER);
    store.joinProposal(JSON.parse(process.env.TEST_REQUEST), {
      patchApplicator: { applyPatch() { process.exit(42); } },
    });
  `], {
    cwd: join(import.meta.dirname, ".."),
    env: { ...process.env, TEST_DB: path, TEST_IDENTITY: main.identityId, TEST_WORKER: worker.id,
      TEST_REQUEST: JSON.stringify(request) },
    encoding: "utf8",
  });
  assert.equal(child.status, 42, child.stderr);
  assert.equal(store.getProposal(request.proposalId)?.items[0]?.decision, "applying");
  const recovered = store.recoverInterruptedRuns(main.identityId);
  assert.deepEqual(recovered.interruptedBranches.map(branch => branch.id), [worker.id]);
  assert.equal(store.getBranch(main.id)?.activeRunId, lease.runId);
  assert.equal(store.getProposal(request.proposalId)?.items[0]?.decision, "pending");
  const joined = store.joinProposal(request, { patchApplicator: { applyPatch: patch => disk.applyPatchToDisk(patch) } });
  assert.equal(joined.receipt.decisions[0]?.outcome, "accepted");
});

test("startup reconciles a failed Tx2 across target, changed, and untouched files with one mixed receipt", () => {
  const { store, path, main, card, propose, patch, root, disk } = fixture();
  const proposal = propose([
    patch("done"), patch("changed"), patch("untouched"),
    item("card", { kind: "memory_card", cardDraft: card }), item("summary"),
  ]);
  const request = accept(proposal.id, "done", "changed", "untouched", "card", "summary");
  failFinalization(store);
  assert.throws(() => store.joinProposal(request, {
    workspaceKey: root,
    patchApplicator: {
      applyPatch(patch) {
        if (patch.relativePath === "done") return disk.applyPatchToDisk(patch);
        return { outcome: "error" };
      },
    },
  }), /simulated Tx2 failure/);
  assert.equal(store.getReceiptByRequestId(request.requestId), null);
  assert.equal(readFileSync(join(root, "done"), "utf8"), "target");
  writeFileSync(join(root, "changed"), "external");
  store.close();
  stores.delete(store);
  const reopened = open(path);
  reopened.recoverInterruptedRuns(main.identityId);
  reopened.recoverInterruptedRuns(main.identityId);
  const receipt = reopened.getReceiptByRequestId(request.requestId)!;
  assert.deepEqual(receipt.decisions.map(d => d.outcome),
    ["already_satisfied", "conflict", "error", "accepted", "accepted"]);
  assert.equal(readFileSync(join(root, "changed"), "utf8"), "external");
  assert.equal(readFileSync(join(root, "untouched"), "utf8"), "base");
  assert.equal(reopened.getProposal(proposal.id)?.items[2]?.decision, "pending");
  assert.equal(reopened.getBranch(main.id)?.headVersion, 2);
  assert.equal(reopened.listMemoryCards(main.identityId).length, 1);
  const recoveredCard = reopened.getMemoryCard(receipt.decisions[3]!.createdCardId!)!;
  assert.equal(recoveredCard.originReceiptId, receipt.id);
  assert.equal(recoveredCard.workspaceKey, root);
  assert.equal(reopened.joinProposal(request).replay, true);
  const note = reopened.getEvent(receipt.appliedEventId!)!.payload;
  assert.ok("appliedPatchPaths" in note);
  assert.deepEqual(note.appliedPatchPaths, ["done"]);
  assert.equal(note.acceptedSummary, "summary");
  const retryDisk = createWorkspaceView({ mode: "direct", rootDir: root, artifactStore: reopened });
  const retry = reopened.joinProposal({ ...accept(proposal.id, "untouched"), requestId: "retry" }, {
    patchApplicator: { applyPatch: patch => retryDisk.applyPatchToDisk(patch) },
  });
  assert.equal(retry.proposal.status, "resolved");
  assert.equal(readFileSync(join(root, "untouched"), "utf8"), "target");
});

test("recovery keeps a redirected patch pending even when its symlink target has the desired bytes", () => {
  const { store, path, main, propose, patch, root, disk } = fixture();
  const proposal = propose([patch("file")]);
  failFinalization(store);
  assert.throws(() => store.joinProposal(accept(proposal.id, "file"), {
    patchApplicator: { applyPatch: patch => disk.applyPatchToDisk(patch) },
  }), /simulated Tx2 failure/);
  store.close();
  stores.delete(store);
  rmSync(join(root, "file"));
  writeFileSync(join(root, "other"), "target");
  symlinkSync("other", join(root, "file"));
  const reopened = open(path);
  reopened.recoverInterruptedRuns(main.identityId);
  assert.equal(reopened.getProposal(proposal.id)?.items[0]?.decision, "pending");
  assert.equal(reopened.getReceiptByRequestId("review"), null);
});

test("retry inspects interrupted patches and only calls the applicator for the original base", () => {
  const { store, root, propose, patch, disk } = fixture();
  const proposal = propose([patch("done"), patch("base"), patch("external")]);
  const request = accept(proposal.id, "done", "base", "external");
  failFinalization(store);
  assert.throws(() => store.joinProposal(request, {
    patchApplicator: { applyPatch: patch => patch.relativePath === "done"
      ? disk.applyPatchToDisk(patch) : { outcome: "error" } },
  }), /simulated Tx2 failure/);
  store["db"].exec("DROP TRIGGER fail_receipt");
  writeFileSync(join(root, "external"), "other");
  assert.throws(() => store.joinProposal(accept(proposal.id, "done")), RequestConflictError);
  const calls: string[] = [];
  const joined = store.joinProposal(request, {
    patchApplicator: {
      applyPatch(patch) {
        calls.push(patch.relativePath);
        return disk.applyPatchToDisk(patch);
      },
    },
  });
  assert.deepEqual(calls, ["base"]);
  assert.deepEqual(joined.receipt.decisions.map(d => d.outcome), ["already_satisfied", "accepted", "conflict"]);
  assert.equal(readFileSync(join(root, "external"), "utf8"), "other");
  assert.equal(readFileSync(join(root, "base"), "utf8"), "target");
});

test("split carries full receipt paths twice and resolved staging cannot reappear in later forks", () => {
  const { store, main, fork, propose, patch, disk } = fixture();
  const items = [patch("accepted"), patch("rejected"), item("summary")];
  const anchor = store.createAnchor(main.id);
  const child = fork(anchor.id);
  const proposal = propose(items, child.id);
  const request = accept(proposal.id, "accepted", "summary");
  store.joinProposal({
    ...request, selections: [...request.selections, { itemId: "rejected", action: "reject" }],
  }, { patchApplicator: { applyPatch: patch => disk.applyPatchToDisk(patch) } });
  assert.deepEqual(store.getBranch(child.id)?.overlay, {});
  assert.deepEqual(store.getBranch(main.id)?.overlay, {});
  assert.deepEqual(fork(store.createAnchor(main.id).id).overlay, {});
  assert.deepEqual(fork(anchor.id).overlay, {});
  let oldBranchId = main.id;
  for (let index = 0; index < 2; index++) {
    const split = store.splitForeground({ oldBranchId, anchorId: anchor.id, surfaceId: main.surfaceId, keepEventIds: [] });
    const carry = split.carriedEvents[0]!.payload;
    assert.ok("text" in carry);
    assert.ok("appliedPatchPaths" in carry);
    assert.deepEqual(carry.appliedPatchPaths, ["accepted"]);
    assert.deepEqual(JSON.parse(carry.text).appliedPatchPaths, ["accepted"]);
    assert.deepEqual(split.newForegroundBranch.overlay, {});
    oldBranchId = split.newForegroundBranch.id;
  }
});

test("a second connection leaves live leases fenced, including suspended ones", () => {
  const { store, path, main } = fixture();
  const other = open(path);
  const lease = store.acquireRunLease(main.id);
  assert.deepEqual(other.recoverInterruptedRuns(main.identityId).interruptedBranches, []);
  store.updateBranchRunStatus(main.id, "suspended", lease);
  assert.throws(() => other.acquireRunLease(main.id), RequestConflictError);
  assert.deepEqual(other.recoverInterruptedRuns(main.identityId).interruptedBranches, []);
  assert.equal(other.getBranch(main.id)?.activeRunId, lease.runId);
  store.close();
  stores.delete(store);
  assert.equal(other.recoverInterruptedRuns(main.identityId).interruptedBranches.length, 1);
  assert.throws(() => other.updateBranchRunStatus(main.id, "idle", lease), /Stale run lease/);
});

test("checkpoint CAS rejects concurrent advancing cuts from the same input and invalid epoch numbers", () => {
  const { store, path, main, first, append, target } = fixture();
  const other = open(path);
  const second = append("second");
  const head = append("third");
  function checkpoint(inputHeadEventId: string, coveredThroughEventId: string, epochNo: number) {
    return {
      ...target,
      payload: {
        inputHeadEventId, coveredThroughEventId, epochNo, summary: "summary", rescuedConstraints: [],
        openQuestions: [], derivedFromEventIds: [], derivedFromCardIds: [], taintCeiling: [], policyVersion: 1,
      },
    };
  }
  const winner = store.commitCheckpoint(checkpoint(head.id, first.id, 1));
  assert.throws(() => other.commitCheckpoint(checkpoint(head.id, second.id, 1)), StaleEpochError);
  assert.throws(() => other.commitCheckpoint(checkpoint(head.id, second.id, 2)), StaleEpochError);
  for (const epoch of [1, 1.5, 3]) {
    assert.throws(() => other.commitCheckpoint(checkpoint(winner.checkpointEvent.id, second.id, epoch)), StaleEpochError);
  }
  assert.equal(other.getBranch(main.id)?.headVersion, winner.branch.headVersion);
  other.commitCheckpoint(checkpoint(winner.checkpointEvent.id, second.id, 2));
});

test("work snapshots freeze card membership and redact revoked or superseded historical snippets", () => {
  const { store, main, fork, card } = fixture();
  const keep = store.createMemoryCard(card);
  const revoked = store.createMemoryCard({ ...card, title: "sensitive", body: "sensitive text" });
  const superseded = store.createMemoryCard({ ...card, title: "outdated" });
  const anchor = store.createAnchor(main.id);
  const later = store.createMemoryCard({ ...card, title: "later" });
  const cards = [keep, revoked, superseded, later];
  const context = {
    goal: "test", injectedCardIds: cards.map(c => c.id),
    injectedCardSnippets: cards.map(c => ({ ...c, cardId: c.id })),
    staleWarnings: [`Stale card ${revoked.id} (sensitive): revalidate`],
  };
  const work = fork(anchor.id, context);
  const child = fork(store.createAnchor(work.id).id, context);
  const projection = () => store.getBranchProjectionInput(child.id, { modelTools: [] });
  assert.deepEqual(projection().cards.map(c => c.id), anchor.activeCardIds);
  store.markCardStatus(revoked.id, "revoked");
  store.createMemoryCard({ ...card, supersedesCardId: superseded.id });
  const projected = projection();
  assert.deepEqual(projected.cards.map(c => c.id), [keep.id]);
  const events = projected.ancestryEvents.filter(event => event.kind === "fork_context");
  assert.equal(events.length, 2);
  for (const event of events) {
    const payload = event.payload as ForkContextPayload;
    assert.deepEqual(payload.injectedCardIds, [keep.id]);
    assert.deepEqual(payload.injectedCardSnippets.map(c => c.cardId), [keep.id]);
    assert.doesNotMatch(JSON.stringify(payload), /sensitive|outdated|later/);
  }
  assert.deepEqual(store.getEvent(work.headEventId!)?.payload, context);
  assert.ok(store.getBranchProjectionInput(main.id, { modelTools: [] }).cards.some(c => c.id === later.id));
});
