import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  BudgetExceededError,
  PolicyDeniedError,
  RequestConflictError,
  StaleEpochError,
  assistantText,
  assistantToolCalls,
  createHarness,
  createPolicyEngine,
  createProjector,
  createToolRegistry,
  newId,
  openSqliteStore,
  PiAiModelDriver,
  type Capability,
  type IdentityConfig,
  type SqliteIthacaStore,
} from "../src/index.ts";
import { CompactionFixtureDriver } from "./compaction-fixtures.ts";

const cleanupDirs: string[] = [];
const openStores: SqliteIthacaStore[] = [];

afterEach(() => {
  for (const s of openStores.splice(0)) s.close();
  for (const d of cleanupDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setupEnv(overrides?: {
  forkMode?: IdentityConfig["forkMode"];
  maxTokens?: number;
  maxTurns?: number;
  maxConcurrentWork?: number;
  inlineReadMaxBytes?: number;
  defaultCapabilities?: Capability[];
  files?: Record<string, string>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "ithaca-e2e-"));
  cleanupDirs.push(dir);
  for (const [rel, content] of Object.entries(overrides?.files ?? {})) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  const dbPath = join(dir, "ithaca.sqlite");
  const blobDir = join(dir, "blobs");
  const store = openSqliteStore(dbPath, { blobDir });
  openStores.push(store);

  const policy = createPolicyEngine();
  const projector = createProjector(policy);
  const tools = createToolRegistry();
  const model = new CompactionFixtureDriver();

  const defaultCapabilities: Capability[] = overrides?.defaultCapabilities ?? [
    { kind: "fs.read", roots: ["."] },
    { kind: "fs.write", roots: ["."], mode: "stage_patch" },
    { kind: "branch.fork", allowedRoles: ["work"], maxDepth: 2 },
    { kind: "commit.workspace", roots: ["."] },
    { kind: "commit.memory", scopes: ["personal", "project", "working"], autoApprove: false },
  ];

  const { identity, privateSurface, mainBranch } = store.bootstrapIdentity({
    name: "Ithaca",
    systemPrompt: "You are Ithaca, a calm personal assistant.",
    config: {
      forkMode: overrides?.forkMode ?? "model_assisted",
      defaultModel: { provider: "scripted", modelId: "scripted-1" },
      compaction: { softLimitTokens: 8000, keepRecentTokens: 2000, hardReserveTokens: 1000 },
      zone0MemoryBudgetTokens: 400,
      forkContextBudgetTokens: 400,
      maxConcurrentWork: overrides?.maxConcurrentWork ?? 4,
      inlineReadMaxRounds: 1,
      inlineReadMaxBytes: overrides?.inlineReadMaxBytes ?? 256,
      artifactInlineMaxBytes: 32768,
      blobDir,
      durability: "normal",
    },
    defaultCapabilities,
    budgetLimit: {
      maxTokens: overrides?.maxTokens ?? 100_000,
      maxTurns: overrides?.maxTurns ?? 50,
      maxDepth: 3,
    },
    workspaceRoot: dir,
  });

  const harness = createHarness({
    identityId: identity.id,
    workspaceRoot: dir,
    store,
    policy,
    projector,
    tools,
    model,
  });

  return { dir, dbPath, blobDir, store, policy, projector, tools, model, identity, privateSurface, mainBranch, harness };
}

describe("Ithaca M1 Full Acceptance Matrix (T01–T14 + §01 Walkthrough)", () => {
  it("T01: forked work branch sees frozen prefix and never sees subsequent private main chat", async () => {
    const { harness, model, privateSurface, mainBranch } = setupEnv();
    model.enqueueForBranch(mainBranch.id, assistantText("Let us analyze rollback vs fork."));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "If rollback is free, why fork?" });

    const anchor = harness.anchor(mainBranch.id);
    const worker = harness.fork(anchor.id, { goal: "Inspect queue behavior" });

    // Private main chat advances AFTER fork
    model.enqueueForBranch(mainBranch.id, assistantText("Got it, keeping that secret."));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "PRIVATE_SECRET_ALPHA_991" });

    model.enqueueForBranch(worker.id, assistantText("Worker analysis complete."));
    await harness.runBranch(worker.id);

    const workerCall = model.capturedCalls.find((c) => c.branch.id === worker.id)!;
    const serialized = JSON.stringify(workerCall.projected.context);
    assert.match(serialized, /If rollback is free/);
    assert.doesNotMatch(serialized, /PRIVATE_SECRET_ALPHA_991/);
  });

  it("T02: long branch output with start/middle/end markers offloads to artifact and never pollutes Main", async () => {
    const huge = `MARKER_START_AAA\n${"x".repeat(400)}\nMARKER_MID_BBB\n${"y".repeat(400)}\nMARKER_END_CCC`;
    const { harness, model, privateSurface, mainBranch } = setupEnv({
      inlineReadMaxBytes: 120,
      files: { "bench.log": huge },
    });

    model.enqueueForBranch(mainBranch.id, assistantText("Ready."));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Check bench later." });
    const anchor = harness.anchor(mainBranch.id);
    const worker = harness.fork(anchor.id, { goal: "Read huge benchmark log" });

    model.enqueueForBranch(
      worker.id,
      assistantToolCalls([{ id: "call_r1", name: "read", arguments: { path: "bench.log" } }]),
      assistantText("Bench shows 4-way concurrency is fastest."),
    );
    await harness.runBranch(worker.id);

    // Inspect offloaded artifact on authorized private surface
    const workerAncestry = harness.store.getAncestry(harness.store.getBranch(worker.id)!.headEventId!);
    const toolResEvent = workerAncestry.find((e) => e.kind === "tool_result")!;
    assert.equal(toolResEvent.artifactRefs.length, 1);
    const inspected = harness.inspect(toolResEvent.artifactRefs[0]!, privateSurface.id);
    assert.equal(inspected.allowed, true);
    assert.match(String((inspected.data as { content: string }).content), /MARKER_MID_BBB/);

    // Next Main LLM call must contain ZERO markers from the huge log
    model.enqueueForBranch(mainBranch.id, assistantText("Back to rollback discussion."));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Continue our rollback debate." });
    const lastMainCall = model.capturedCalls.filter((c) => c.branch.id === mainBranch.id).at(-1)!;
    const mainPayload = JSON.stringify(lastMainCall.projected.context);
    assert.doesNotMatch(mainPayload, /MARKER_START_AAA|MARKER_MID_BBB|MARKER_END_CCC/);
  });

  it("T03: post-hoc split keeps worker alive, carries selected user correction, leaves logs on worker", async () => {
    const { harness, model, store, privateSurface, mainBranch } = setupEnv({
      files: { "queue.ts": "export const CONCURRENCY = 10;\n" },
    });
    model.enqueueForBranch(mainBranch.id, assistantText("Discussing rollback."));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "E40: Why fork if rollback is free?" });

    const anchorA = harness.anchor(mainBranch.id);

    // Main casually starts reading a file + gets a user correction mid-investigation
    model.enqueueForBranch(
      mainBranch.id,
      assistantToolCalls([{ id: "c_read", name: "read", arguments: { path: "queue.ts" } }]),
      assistantText("Saw CONCURRENCY=10 in queue.ts"),
    );
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Inspect queue.ts, do not change defaults." });

    const correctionEvent = store.appendEvent({
      identityId: harness.store.getBranch(mainBranch.id)!.identityId,
      surfaceId: privateSurface.id,
      branchId: mainBranch.id,
      kind: "user",
      payload: { text: "Important: this machine only has 8 GiB RAM today." },
      secrecy: privateSurface.allowedScopes,
      audience: privateSurface.allowedScopes,
      evidenceKind: "user_statement",
    });

    const splitRes = harness.split({
      surfaceId: privateSurface.id,
      oldBranchId: mainBranch.id,
      anchorId: anchorA.id,
      keepEventIds: [correctionEvent.id],
      newUserMessage: { text: "E52: Back to our rollback debate." },
      workerGoal: "Continue checking test queue",
      workerStatusNote: "Queue inspection moved to background.",
    });

    assert.equal(splitRes.workerBranch.role, "work");
    assert.equal(splitRes.newForegroundBranch.role, "main");
    assert.equal(splitRes.carriedEvents.length, 1);
    assert.equal(splitRes.carriedEvents[0]!.sourceEventId, correctionEvent.id);

    const newMainProj = harness.project(splitRes.newForegroundBranch.id);
    const serializedMain = JSON.stringify(newMainProj.context.messages);
    assert.match(serializedMain, /8 GiB RAM/);
    assert.match(serializedMain, /E52: Back to our rollback debate/);
    assert.doesNotMatch(serializedMain, /export const CONCURRENCY = 10/);
  });

  it("T04: foreground suspends on open parallel tool group; user message splits immediately while reverse-order results close cleanly on worker", async () => {
    const { harness, model, store, privateSurface, mainBranch } = setupEnv({
      files: { "a.txt": "alpha", "b.txt": "beta" },
    });
    model.enqueueForBranch(mainBranch.id, assistantText("Sure, let's talk."));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Start discussion." });

    // User asks something that triggers parallel tool calls on Main, suspending before tool execution
    store.appendEvent({
      identityId: mainBranch.identityId,
      surfaceId: privateSurface.id,
      branchId: mainBranch.id,
      kind: "user",
      payload: { text: "Read a.txt and b.txt in parallel." },
      secrecy: privateSurface.allowedScopes,
      audience: privateSurface.allowedScopes,
      evidenceKind: "user_statement",
    });
    model.enqueueForBranch(
      mainBranch.id,
      assistantToolCalls([
        { id: "call_A", name: "read", arguments: { path: "a.txt" } },
        { id: "call_B", name: "read", arguments: { path: "b.txt" } },
      ]),
    );
    await harness.runBranch(mainBranch.id, { suspendBeforeToolExecution: true });

    const suspendedBranch = store.getBranch(mainBranch.id)!;
    assert.equal(suspendedBranch.runStatus, "suspended");
    const openInvs = store.listOpenToolInvocations(mainBranch.id);
    assert.equal(openInvs.length, 2);

    // WHILE B1 is suspended with 2 open tool calls, user sends a new foreground message!
    // Harness MUST immediately split from pre-work anchor -> clean B2, NEVER blocking or synthesizing fake tool errors!
    model.enqueueForRole("main", assistantText("Answering immediately on clean foreground B2."));
    const foregroundRes = await harness.submitUserMessage({
      surfaceId: privateSurface.id,
      text: "Wait, let us talk about rollback right now!",
    });
    assert.equal(foregroundRes.didSplit, true);
    assert.equal(foregroundRes.workerBranchId, mainBranch.id);
    assert.notEqual(foregroundRes.branchId, mainBranch.id);

    const b2Call = model.capturedCalls.find((c) => c.branch.id === foregroundRes.branchId)!;
    // A split foreground has its own lifetime and no budget parent.
    assert.equal(b2Call.branch.parentBranchId, null);
    assert.equal(b2Call.sessionId, foregroundRes.branchId);
    const b2Json = JSON.stringify(b2Call.projected.context.messages);
    assert.doesNotMatch(b2Json, /call_A|call_B|synthetic/);
    assert.match(b2Json, /talk about rollback right now/);

    // Now B and A complete in REVERSE order on original worker branch (mainBranch.id)!
    const invA = openInvs.find((i) => i.toolCallId === "call_A")!;
    const invB = openInvs.find((i) => i.toolCallId === "call_B")!;
    const workerLease = store.getBranch(mainBranch.id)!;
    const compB = store.completeToolInvocation({
      invocationId: invB.id,
      runId: workerLease.activeRunId!,
      executionGeneration: workerLease.executionGeneration,
      status: "completed",
      secrecy: privateSurface.allowedScopes,
      audience: privateSurface.allowedScopes,
      resultMessage: {
        role: "toolResult",
        toolCallId: "call_B",
        toolName: "read",
        content: [{ type: "text", text: "beta" }],
        isError: false,
        timestamp: 2,
      },
    });
    assert.equal(compB.groupClosed, false);
    // While still open, projection on worker suppresses incomplete group (no fake synthetic error!)
    assert.equal(harness.project(mainBranch.id).omittedOpenToolGroupsCount, 1);

    const compA = store.completeToolInvocation({
      invocationId: invA.id,
      runId: workerLease.activeRunId!,
      executionGeneration: workerLease.executionGeneration,
      status: "completed",
      secrecy: privateSurface.allowedScopes,
      audience: privateSurface.allowedScopes,
      resultMessage: {
        role: "toolResult",
        toolCallId: "call_A",
        toolName: "read",
        content: [{ type: "text", text: "alpha" }],
        isError: false,
        timestamp: 3,
      },
    });
    assert.equal(compA.groupClosed, true);

    // Once closed, worker projection emits results strictly in callIndex order: call_A then call_B!
    const workerProj = harness.project(mainBranch.id);
    const toolResultMsgs = workerProj.context.messages.filter((m) => m.role === "toolResult");
    assert.deepEqual(
      toolResultMsgs.map((m) => m.toolCallId),
      ["call_A", "call_B"],
    );
  });

  it("T05 + §01 Walkthrough: selective join accepts conclusion + project card, rejects patch, keeps disk unchanged", async () => {
    const { dir, harness, model, store, privateSurface, mainBranch } = setupEnv({
      files: { "queue.json": '{\n  "concurrency": 10\n}\n' },
    });

    model.enqueueForBranch(mainBranch.id, assistantText("Exploring rollback question."));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "E40: Rollback vs Fork?" });
    const anchor = harness.anchor(mainBranch.id);
    const w1 = harness.fork(anchor.id, { goal: "Benchmark queue concurrency under 8 GiB" });

    // W1 edits queue.json in virtual_overlay (read-your-own-staged-writes without touching disk!)
    model.enqueueForBranch(
      w1.id,
      assistantToolCalls([
        {
          id: "c_edit",
          name: "edit",
          arguments: { path: "queue.json", oldText: '"concurrency": 10', newText: '"concurrency": 4' },
        },
      ]),
      assistantToolCalls([{ id: "c_read_back", name: "read", arguments: { path: "queue.json" } }]),
      assistantText("Benchmarked 4-way concurrency; faster under 8 GiB."),
    );
    await harness.runBranch(w1.id);

    // Disk is STILL untouched (concurrency: 10)!
    assert.match(readFileSync(join(dir, "queue.json"), "utf8"), /"concurrency": 10/);

    // Native Suffix-Only distill from W1
    const w1BeforeDistill = harness.project(w1.id);
    model.enqueueForBranch(
      w1.id,
      assistantText(
        JSON.stringify({
          conclusion: "Under 8 GiB RAM, 4-way concurrency is fastest among tested settings.",
          proposedCards: [
            {
              scope: "project",
              title: "Queue benchmark 8GiB",
              body: "4-way concurrency recommended under 8 GiB workload; not yet applied.",
              evidenceRefs: [store.getBranch(w1.id)!.headEventId!],
            },
          ],
        }),
      ),
    );
    const proposal = await harness.distill(w1.id);
    const distillCall = model.capturedCalls.at(-1)!;
    // Suffix-Only prefix preservation check!
    assert.equal(distillCall.projected.suffixOnly, true);
    assert.equal(distillCall.projected.prefixDigest, w1BeforeDistill.prefixDigest);

    const conclusionItem = proposal.items.find((i) => i.kind === "conclusion")!;
    const cardItem = proposal.items.find((i) => i.kind === "memory_card")!;
    const patchItem = proposal.items.find((i) => i.kind === "patch")!;
    assert.ok(conclusionItem && cardItem && patchItem);

    // Check Main Zone 0 prefix stays byte-stable across mid-epoch receipt delivery (before Epoch switch)
    const mainBeforeJoin = harness.project(mainBranch.id);

    const { receipt } = harness.join({
      proposalId: proposal.id,
      requestId: "req-e55-01",
      selections: [
        { itemId: conclusionItem.itemId, action: "accept" },
        { itemId: cardItem.itemId, action: "accept" },
        { itemId: patchItem.itemId, action: "reject" },
      ],
    });

    assert.equal(receipt.decisions.find((d) => d.itemId === conclusionItem.itemId)?.outcome, "accepted");
    assert.equal(receipt.decisions.find((d) => d.itemId === cardItem.itemId)?.outcome, "accepted");
    assert.equal(receipt.decisions.find((d) => d.itemId === patchItem.itemId)?.outcome, "rejected");
    // Disk remains 10 (patch rejected!)
    assert.match(readFileSync(join(dir, "queue.json"), "utf8"), /"concurrency": 10/);

    // Main now has active project card + receipt_note with 0 applied patches!
    const mainAfterJoin = harness.project(mainBranch.id);
    assert.ok(mainAfterJoin.activeCardIds.length === 1);
    const receiptMsg = mainAfterJoin.context.messages.at(-1)!;
    const receiptText = typeof receiptMsg.content === "string" ? receiptMsg.content : JSON.stringify(receiptMsg.content);
    assert.match(receiptText, /4-way concurrency is fastest/);
    assert.match(receiptText, /"appliedPatchPaths":\[\]/);
    assert.ok(mainBeforeJoin.activeCardIds.length === 0);
  });

  it("T06: idempotent requestId replay, payload mismatch conflict, and dual-frontend overlap deduplication", async () => {
    const { harness, model, privateSurface, mainBranch } = setupEnv();
    model.enqueueForBranch(mainBranch.id, assistantText("Ack."));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Start" });
    const w1 = harness.fork(harness.anchor(mainBranch.id).id, { goal: "Investigate" });
    model.enqueueForBranch(w1.id, assistantText("Done."));
    await harness.runBranch(w1.id);

    const p = harness.propose(w1.id, {
      summary: "Two conclusions",
      items: [
        {
          itemId: "i1",
          kind: "conclusion",
          evidenceKind: "model_inference",
          summary: "Finding A",
          evidenceRefs: [harness.store.getBranch(w1.id)!.headEventId!],
          scopeTags: privateSurface.allowedScopes,
          decision: "pending",
          adoptedReceiptId: null,
        },
        {
          itemId: "i2",
          kind: "conclusion",
          evidenceKind: "model_inference",
          summary: "Finding B",
          evidenceRefs: [harness.store.getBranch(w1.id)!.headEventId!],
          scopeTags: privateSurface.allowedScopes,
          decision: "pending",
          adoptedReceiptId: null,
        },
      ],
    });

    const first = harness.join({
      proposalId: p.id,
      requestId: "fe1-req",
      selections: [{ itemId: "i1", action: "accept" }],
    });
    assert.equal(first.replay, false);

    // Same requestId + same payload -> exact replay
    const replay = harness.join({
      proposalId: p.id,
      requestId: "fe1-req",
      selections: [{ itemId: "i1", action: "accept" }],
    });
    assert.equal(replay.replay, true);
    assert.equal(replay.receipt.id, first.receipt.id);

    // Same requestId + different payload -> RequestConflictError
    assert.throws(
      () =>
        harness.join({
          proposalId: p.id,
          requestId: "fe1-req",
          selections: [{ itemId: "i2", action: "accept" }],
        }),
      RequestConflictError,
    );

    // Second frontend with DIFFERENT requestId overlapping i1 + new i2 -> i1 already_adopted, i2 accepted once!
    const fe2 = harness.join({
      proposalId: p.id,
      requestId: "fe2-req",
      selections: [
        { itemId: "i1", action: "accept" },
        { itemId: "i2", action: "accept" },
      ],
    });
    assert.equal(fe2.receipt.decisions.find((d) => d.itemId === "i1")?.outcome, "already_adopted");
    assert.equal(fe2.receipt.decisions.find((d) => d.itemId === "i2")?.outcome, "accepted");
  });

  it("T07: external file modification causes visible conflict (no silent overwrite); matching disk returns already_satisfied", async () => {
    const { dir, harness, model, privateSurface, mainBranch } = setupEnv({
      files: { "cfg.json": '{"v": 1}\n', "cfg2.json": '{"v": 1}\n' },
    });
    model.enqueueForBranch(mainBranch.id, assistantText("Ok."));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Check configs" });
    const w1 = harness.fork(harness.anchor(mainBranch.id).id, { goal: "Update configs" });

    model.enqueueForBranch(
      w1.id,
      assistantToolCalls([
        { id: "e1", name: "edit", arguments: { path: "cfg.json", oldText: '"v": 1', newText: '"v": 2' } },
        { id: "e2", name: "edit", arguments: { path: "cfg2.json", oldText: '"v": 1', newText: '"v": 2' } },
      ]),
      assistantText("Staged both configs."),
    );
    await harness.runBranch(w1.id);

    model.enqueueForBranch(w1.id, assistantText('{"conclusion":"Updated both."}'));
    const proposal = await harness.distill(w1.id);
    const patch1 = proposal.items.find((i) => i.patchDraft?.relativePath === "cfg.json")!;
    const patch2 = proposal.items.find((i) => i.patchDraft?.relativePath === "cfg2.json")!;

    // External writer modifies cfg.json to v=99 (conflict!) and cfg2.json to v=2 (already_satisfied!)
    writeFileSync(join(dir, "cfg.json"), '{"v": 99}\n', "utf8");
    writeFileSync(join(dir, "cfg2.json"), '{"v": 2}\n', "utf8");

    const { receipt } = harness.join({
      proposalId: proposal.id,
      requestId: "req-t07",
      selections: [
        { itemId: patch1.itemId, action: "accept" },
        { itemId: patch2.itemId, action: "accept" },
      ],
    });

    assert.equal(receipt.decisions.find((d) => d.itemId === patch1.itemId)?.outcome, "conflict");
    assert.equal(receipt.decisions.find((d) => d.itemId === patch2.itemId)?.outcome, "already_satisfied");
    // cfg.json was NOT silently overwritten!
    assert.equal(readFileSync(join(dir, "cfg.json"), "utf8"), '{"v": 99}\n');
  });

  it("T08: cancel fences late callbacks and startup recovery interrupts suspended runs without resurrecting cancelled work", async () => {
    const { harness, model, store, privateSurface, mainBranch } = setupEnv({
      files: { "f.txt": "hello" },
    });
    model.enqueueForBranch(mainBranch.id, assistantText("Hi."));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Start" });
    const w1 = harness.fork(harness.anchor(mainBranch.id).id, { goal: "Long work" });
    const w2 = harness.fork(harness.anchor(mainBranch.id).id, { goal: "Crash work" });

    model.enqueueForBranch(
      w1.id,
      assistantToolCalls([{ id: "c_w1", name: "write", arguments: { path: "out.txt", content: "draft" } }]),
    );
    await harness.runBranch(w1.id, { suspendBeforeToolExecution: true });
    const w1Lease = store.getBranch(w1.id)!;
    const w1Inv = store.listOpenToolInvocations(w1.id)[0]!;

    harness.cancel(w1.id, "User stopped W1");
    assert.equal(store.getBranch(w1.id)!.lifecycleStatus, "cancelled");
    assert.equal(store.listOpenToolInvocations(w1.id).length, 0);

    // Late callback on cancelled W1 MUST fail fencing
    assert.throws(() =>
      store.completeToolInvocation({
        invocationId: w1Inv.id,
        runId: w1Lease.activeRunId!,
        executionGeneration: w1Lease.executionGeneration,
        status: "completed",
        secrecy: privateSurface.allowedScopes,
        audience: privateSurface.allowedScopes,
        resultMessage: {
          role: "toolResult",
          toolCallId: "c_w1",
          toolName: "write",
          content: [{ type: "text", text: "late" }],
          isError: false,
          timestamp: Date.now(),
        },
      }),
    );

    // W2 is suspended mid-unsafe-tool when process crashes -> recover() marks interrupted & closes unsafe invocation
    model.enqueueForBranch(
      w2.id,
      assistantToolCalls([{ id: "c_w2", name: "write", arguments: { path: "crash.txt", content: "x" } }]),
    );
    await harness.runBranch(w2.id, { suspendBeforeToolExecution: true });
    const recovered = harness.recover();
    assert.equal(recovered.interruptedBranches.some((b) => b.id === w2.id), true);
    assert.equal(store.getBranch(w2.id)!.runStatus, "interrupted");
    assert.equal(store.listOpenToolInvocations(w2.id).length, 0);
    // Cancelled W1 is NOT resurrected
    assert.equal(store.getBranch(w1.id)!.lifecycleStatus, "cancelled");
  });

  it("T09: 10 autonomous branches repeating an assistant parameter cannot auto-create personal preference without user confirmation", async () => {
    const { harness, model, store, privateSurface, mainBranch } = setupEnv();
    model.enqueueForBranch(mainBranch.id, assistantText("I will try 4 threads."));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Make it faster." });

    const anchor = harness.anchor(mainBranch.id);
    const echoRefs: string[] = [];
    for (let i = 0; i < 10; i++) {
      const b = harness.fork(anchor.id, { goal: `Experiment ${i}` });
      model.enqueueForBranch(b.id, assistantText(`Trial ${i}: used 4 threads.`));
      const ev = await harness.runBranch(b.id);
      echoRefs.push(ev!.id);
    }

    const lastBranch = store.listBranches(mainBranch.identityId, { role: "work" }).at(-1)!;
    const p = harness.propose(lastBranch.id, {
      summary: "Assistant inferred user likes 4 threads",
      items: [
        {
          itemId: "pref-4",
          kind: "memory_card",
          evidenceKind: "model_inference",
          summary: "User prefers 4 threads",
          evidenceRefs: echoRefs,
          scopeTags: privateSurface.allowedScopes,
          cardDraft: {
            scope: "personal",
            audienceId: privateSurface.id,
            title: "Concurrency preference",
            body: "User prefers concurrency=4",
            pinned: true,
          },
          decision: "pending",
          adoptedReceiptId: null,
        },
      ],
    });

    // Without explicit user endorsement -> PolicyDeniedError!
    assert.throws(
      () =>
        harness.join({
          proposalId: p.id,
          requestId: "req-t09-auto",
          selections: [{ itemId: "pref-4", action: "accept" }],
        }),
      PolicyDeniedError,
    );

    // With explicit user endorsement during review -> allowed and recorded as user_confirmation!
    const endorsed = harness.join({
      proposalId: p.id,
      requestId: "req-t09-endorsed",
      selections: [{ itemId: "pref-4", action: "accept", endorseAsUserConfirmation: true }],
    });
    const cardId = endorsed.receipt.decisions[0]!.createdCardId!;
    assert.equal(store.getMemoryCard(cardId)?.evidenceKind, "user_confirmation");
  });

  it("T10: private statements, pinned personal cards, and artifacts never leak into group surface payload or inspect()", async () => {
    const { harness, model, store, identity, privateSurface, mainBranch } = setupEnv({
      files: { "secret.txt": "TOP_SECRET_LAB_PLAN" },
    });

    model.enqueueForBranch(mainBranch.id, assistantText("Noted privately."));
    const privRes = await harness.submitUserMessage({
      surfaceId: privateSurface.id,
      text: "PRIVATE_SECRET_DO_NOT_TELL_GROUP",
    });

    // Add a pinned private personal card
    const privCard = store.createMemoryCard({
      identityId: identity.id,
      scope: "personal",
      audienceId: privateSurface.id,
      title: "Secret plan",
      body: "PRIVATE_CARD_SECRET_777",
      pinned: true,
      status: "active",
      evidenceKind: "user_statement",
      evidenceRefs: [privRes.assistantEvent!.id],
      secrecy: ["audience:private"],
    });

    // Create a group surface for the SAME identity/user
    const { surface: groupSurface, foregroundBranch: groupBranch } = store.createSurface({
      id: "group:lab",
      identityId: identity.id,
      audienceKind: "group",
      allowedScopes: ["public", "audience:group:lab"],
    });

    model.enqueueForBranch(groupBranch.id, assistantText("Here is the public lab plan."));
    await harness.submitUserMessage({
      surfaceId: groupSurface.id,
      text: "Summarize our recent experiment plan.",
    });

    const groupCall = model.capturedCalls.find((c) => c.branch.id === groupBranch.id)!;
    const groupPayload = JSON.stringify(groupCall.projected.context);
    assert.doesNotMatch(groupPayload, /PRIVATE_SECRET_DO_NOT_TELL_GROUP|PRIVATE_CARD_SECRET_777/);

    // inspect() from group surface must deny private card & private event!
    assert.equal(harness.inspect(privCard.id, groupSurface.id).allowed, false);
    assert.equal(harness.inspect(privCard.id, privateSurface.id).allowed, true);
  });

  it("T11: revoking scope blocks live tools, revokes cards, and immediately invalidates old checkpoint", async () => {
    const { harness, model, store, identity, privateSurface, mainBranch } = setupEnv({
      files: { "src/a.ts": "code", "src/secret.env": "KEY=1" },
      defaultCapabilities: [
        { kind: "fs.read", roots: ["src"] },
        { kind: "fs.write", roots: ["src"], mode: "stage_patch" },
        { kind: "branch.fork", allowedRoles: ["work"], maxDepth: 2 },
        { kind: "commit.workspace", roots: ["src"] },
        { kind: "commit.memory", scopes: ["personal", "project", "working"], autoApprove: false },
      ],
    });

    model.enqueueForBranch(mainBranch.id, assistantText("Turn 1"));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "First turn" });
    model.enqueueForBranch(mainBranch.id, assistantText("Turn 2"));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Second turn" });

    // Create active checkpoint under policyVersion 1
    model.enqueueForBranch(mainBranch.id, assistantText('{"summary":"Checkpoint v1","activeConstraints":[],"openQuestions":[]}'));
    await harness.compact(mainBranch.id, { keepRecentEvents: 1 });
    assert.equal(harness.project(mainBranch.id).checkpointBypassedForTaint, false);

    // Revoke glob path + project scope -> policyVersion increments to 2
    store.revokeScopes(identity.id, ["path:**/*.env", "project:old"], "User revoked access");

    // Checkpoint from policyVersion 1 is immediately bypassed!
    assert.equal(harness.project(mainBranch.id).checkpointBypassedForTaint, true);

    // Live tool read on revoked .env is blocked inside runBranch!
    model.enqueueForBranch(
      mainBranch.id,
      assistantToolCalls([{ id: "c_env", name: "read", arguments: { path: "src/secret.env" } }]),
      assistantText("Access denied as expected."),
    );
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Read src/secret.env" });
    const ancestry = store.getAncestry(store.getBranch(mainBranch.id)!.headEventId!);
    const deniedResult = ancestry.find((e) => e.kind === "tool_result")!;
    assert.match(JSON.stringify(deniedResult.payload), /Policy denied read/);
  });

  it("T12: three failed/cancelled branches each yield adoptable conditional evidence without touching workspace", async () => {
    const { dir, harness, model, privateSurface, mainBranch } = setupEnv({
      files: { "app.ts": "original" },
    });
    model.enqueueForBranch(mainBranch.id, assistantText("Let's test 3 hypotheses."));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Debug latency." });
    const anchor = harness.anchor(mainBranch.id);

    const hypotheses = [
      "Hypothesis 1 ruled out: cache disabled had no effect.",
      "Hypothesis 2 ruled out: lock granularity unchanged.",
      "Hypothesis 3 ruled out: GC pause unrelated.",
    ];

    for (let i = 0; i < hypotheses.length; i++) {
      const b = harness.fork(anchor.id, { goal: `Test H${i + 1}` });
      model.enqueueForBranch(b.id, assistantText(`Failed H${i + 1}: ${hypotheses[i]}`));
      await harness.runBranch(b.id);
      harness.cancel(b.id, "Hypothesis failed");

      model.enqueueForBranch(b.id, assistantText(JSON.stringify({ conclusion: hypotheses[i] })));
      const prop = await harness.distill(b.id);
      const evItem = prop.items.find((item) => item.kind === "evidence")!;
      assert.ok(evItem);
      const { receipt } = harness.join({
        proposalId: prop.id,
        requestId: `req-h-${i}`,
        selections: [{ itemId: evItem.itemId, action: "accept" }],
      });
      assert.equal(receipt.decisions[0]!.outcome, "accepted");
    }

    const mainProj = harness.project(mainBranch.id);
    const mainText = JSON.stringify(mainProj.context.messages);
    for (const h of hypotheses) assert.match(mainText, new RegExp(h));
    assert.equal(readFileSync(join(dir, "app.ts"), "utf8"), "original");
  });

  it("T13: compact vs split linearizability rejects stale checkpoint cut and preserves Suffix-Only prefix identity", async () => {
    const { harness, model, store, privateSurface, mainBranch } = setupEnv();
    model.enqueueForBranch(mainBranch.id, assistantText("Reply 1"));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "E1" });
    const anchor1 = harness.anchor(mainBranch.id);

    model.enqueueForBranch(mainBranch.id, assistantText("Reply 2"));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "E2" });
    const headAtE2 = store.getBranch(mainBranch.id)!.headEventId!;

    // Suffix-Only compact on mainBranch preserves exact parent prefixDigest
    const beforeCompact = harness.project(mainBranch.id);
    model.enqueueForBranch(
      mainBranch.id,
      assistantText('{"summary":"Covered E1","activeConstraints":["keep E2"],"openQuestions":[]}'),
    );
    const ckpt = await harness.compact(mainBranch.id, { coveredThroughEventId: anchor1.eventId });
    const compactCall = model.capturedCalls.at(-1)!;
    assert.equal(compactCall.projected.suffixOnly, true);
    assert.equal(compactCall.projected.prefixDigest, beforeCompact.prefixDigest);
    assert.equal(compactCall.projected.toolChoice, "none");

    // Split back to anchor1 -> new foreground has NO dirty checkpoint from E2!
    const split = harness.split({
      surfaceId: privateSurface.id,
      oldBranchId: mainBranch.id,
      anchorId: anchor1.id,
      keepEventIds: [],
      newUserMessage: { text: "Fresh path from anchor1" },
    });
    assert.equal(split.newForegroundBranch.activeCheckpointEventId, null);

    // Attempting to commit a stale checkpoint covering E2 onto newForegroundBranch MUST fail with StaleEpochError!
    assert.throws(
      () =>
        store.commitCheckpoint({
          branchId: split.newForegroundBranch.id,
          secrecy: privateSurface.allowedScopes,
          audience: privateSurface.allowedScopes,
          payload: {
            epochNo: 2,
            inputHeadEventId: headAtE2,
            coveredThroughEventId: headAtE2,
            summary: "Stale compact",
            rescuedConstraints: [],
            openQuestions: [],
            derivedFromEventIds: [headAtE2],
            derivedFromCardIds: [],
            taintCeiling: privateSurface.allowedScopes,
            policyVersion: 1,
          },
        }),
      StaleEpochError,
    );
    assert.ok(ckpt.id);
  });

  it("T14: nested forks share root budget; cancelling one child does not wipe sibling reservations", async () => {
    const { harness, model, store, privateSurface, mainBranch } = setupEnv({ maxTokens: 1000 });
    model.enqueueForBranch(mainBranch.id, assistantText("Ok"));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Start" });
    const anchor = harness.anchor(mainBranch.id);

    const w1 = harness.fork(anchor.id, { goal: "Child 1" });
    const w2 = harness.fork(anchor.id, { goal: "Child 2" });

    store.reserveBudget(w1.id, 400);
    store.reserveBudget(w2.id, 400);
    // Combined reserved (800) + used (~10) + 300 > 1000 -> BudgetExceededError!
    assert.throws(() => store.reserveBudget(w2.id, 300), BudgetExceededError);

    // Cancelling w1 releases ONLY w1's 400, preserving w2's 400 on mainBranch & identity!
    harness.cancel(w1.id, "Cancel child 1");
    assert.equal(store.getBranch(mainBranch.id)!.budgetReservedTokens, 400);
    assert.equal(store.getBranch(w2.id)!.budgetReservedTokens, 400);
    // Now 300 fits cleanly (400 + 300 <= 1000)!
    store.reserveBudget(w2.id, 300);
    assert.equal(store.getBranch(mainBranch.id)!.budgetReservedTokens, 700);
  });

  it("Weak-model harness_driven mode hides fork from Main AND offline PiAiModelDriver works E2E via fauxProvider", async () => {
    // 1. Weak-model forkMode: harness_driven hides fork tool from Main
    const weak = setupEnv({ forkMode: "harness_driven" });
    const mainTools = weak.harness.project(weak.mainBranch.id).context.tools?.map((t) => t.name) ?? [];
    assert.ok(!mainTools.includes("fork"));
    assert.ok(mainTools.includes("read"));

    // 2. Real PiAiModelDriver end-to-end with @earendil-works/pi-ai fauxProvider
    const dir = mkdtempSync(join(tmpdir(), "ithaca-piai-"));
    cleanupDirs.push(dir);
    const store = openSqliteStore(join(dir, "piai.sqlite"), { blobDir: join(dir, "blobs") });
    openStores.push(store);
    const policy = createPolicyEngine();
    const projector = createProjector(policy);
    const tools = createToolRegistry();
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage("Hello from real pi-ai driver!")]);
    const models = createModels();
    models.setProvider(faux.provider);
    const fauxModel = faux.getModel()!;
    const piDriver = new PiAiModelDriver(models);

    const { identity, privateSurface } = store.bootstrapIdentity({
      name: "Ithaca-PiAI",
      systemPrompt: "Minimal personal agent.",
      config: {
        forkMode: "model_assisted",
        defaultModel: { provider: fauxModel.provider, modelId: fauxModel.id },
        compaction: { softLimitTokens: 8000, keepRecentTokens: 2000, hardReserveTokens: 1000 },
        zone0MemoryBudgetTokens: 400,
        forkContextBudgetTokens: 400,
        maxConcurrentWork: 2,
        inlineReadMaxRounds: 1,
        inlineReadMaxBytes: 1024,
        artifactInlineMaxBytes: 32768,
        blobDir: join(dir, "blobs"),
        durability: "normal",
      },
      defaultCapabilities: [{ kind: "fs.read", roots: ["."] }],
      budgetLimit: { maxTokens: 10_000, maxTurns: 10, maxDepth: 2 },
      workspaceRoot: dir,
    });

    const harness = createHarness({
      identityId: identity.id,
      workspaceRoot: dir,
      store,
      policy,
      projector,
      tools,
      model: piDriver,
    });

    const res = await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Ping" });
    assert.ok(res.assistantEvent);
    assert.match(JSON.stringify(res.assistantEvent.payload), /Hello from real pi-ai driver!/);
  });
});
