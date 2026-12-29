import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  assistantText,
  assistantToolCalls,
  buildCompactInstruction,
  createHarness,
  createPolicyEngine,
  createProjector,
  createToolRegistry,
  extractJsonObject,
  openSqliteStore,
  parseCompactionOutput,
  ScriptedModelDriver,
  selectSafeCompactionCut,
  type Capability,
  type CheckpointEventPayload,
  type EventRecord,
  type ModelCallInput,
  type SqliteIthacaStore,
  type ToolInvocationRecord,
} from "../src/index.ts";
import type { HarnessEvent } from "../src/harness/harness.ts";

const tempDirs: string[] = [];
const openStores: SqliteIthacaStore[] = [];

afterEach(() => {
  for (const s of openStores.splice(0)) s.close();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeEvent(id: string, kind: EventRecord["kind"], text: string, tokenEstimate: number): EventRecord {
  return {
    id,
    identityId: "id_1",
    surfaceId: "private",
    branchId: "br_1",
    parentEventId: null,
    seq: 1,
    kind,
    payload: { text },
    sourceEventId: null,
    secrecy: ["audience:private"],
    audience: ["audience:private"],
    evidenceKind: kind === "user" ? "user_statement" : "model_inference",
    artifactRefs: [],
    tokenEstimate,
    idempotencyKey: null,
    createdAt: 0,
  };
}

function makeFixture(opts?: {
  softLimitTokens?: number;
  keepRecentTokens?: number;
  hardReserveTokens?: number;
  autoCompactBackground?: boolean;
  autoProposeBackground?: boolean;
  autoDistillBackground?: boolean;
  handler?: (input: ModelCallInput) => AssistantMessage | Promise<AssistantMessage>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "ithaca-compact-"));
  tempDirs.push(dir);
  const store = openSqliteStore(join(dir, "compact.sqlite"), { blobDir: join(dir, "blobs") });
  openStores.push(store);

  const policy = createPolicyEngine();
  const projector = createProjector(policy);
  const tools = createToolRegistry();
  const model = new ScriptedModelDriver(opts?.handler);

  const defaultCapabilities: Capability[] = [
    { kind: "fs.read", roots: ["."] },
    { kind: "fs.write", roots: ["."], mode: "stage_patch" },
    { kind: "branch.fork", allowedRoles: ["work"], maxDepth: 2 },
    { kind: "commit.workspace", roots: ["."] },
    { kind: "commit.memory", scopes: ["personal", "project", "working"], autoApprove: false },
  ];

  const { identity, privateSurface, mainBranch } = store.bootstrapIdentity({
    id: "id_compact",
    name: "Ithaca",
    systemPrompt: "Minimal personal assistant.",
    config: {
      forkMode: "model_assisted",
      defaultModel: { provider: "scripted", modelId: "test-1" },
      compaction: {
        softLimitTokens: opts?.softLimitTokens ?? 900,
        keepRecentTokens: opts?.keepRecentTokens ?? 180,
        hardReserveTokens: opts?.hardReserveTokens ?? 1500,
      },
      zone0MemoryBudgetTokens: 200,
      forkContextBudgetTokens: 200,
      maxConcurrentWork: 4,
      inlineReadMaxRounds: 1,
      inlineReadMaxBytes: 2048,
      artifactInlineMaxBytes: 32768,
      blobDir: join(dir, "blobs"),
      durability: "normal",
    },
    defaultCapabilities,
    budgetLimit: { maxTokens: 200_000, maxTurns: 100, maxDepth: 3 },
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
    autoCompactBackground: opts?.autoCompactBackground ?? true,
    autoProposeBackground: opts?.autoProposeBackground ?? true,
    autoDistillBackground: opts?.autoDistillBackground ?? false,
  });

  return { dir, store, model, harness, identity, privateSurface, mainBranch };
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Compaction Helpers (Pure)", () => {
  it("extracts JSON through <analysis> tags, fenced blocks, and prose with escaped braces", () => {
    const wrapped = [
      "<analysis>Let me review the earlier {constraints} carefully.</analysis>",
      "Here is the checkpoint:",
      "```json",
      JSON.stringify({
        summary: "Settled on {Node 24 + Bun} dual compatibility.",
        userIntentVerbatim: ["Keep recent turns verbatim"],
        activeConstraints: ["Never push directly to main"],
        keyDecisions: ["Use Suffix-Only compaction"],
        openQuestions: ["When to trigger recall?"],
      }),
      "```",
    ].join("\n");

    const parsed = parseCompactionOutput(wrapped, "fallback");
    assert.equal(parsed.summary, "Settled on {Node 24 + Bun} dual compatibility.");
    assert.deepEqual(parsed.userIntentVerbatim, ["Keep recent turns verbatim"]);
    assert.deepEqual(parsed.rescuedConstraints, ["Never push directly to main"]);
    assert.deepEqual(parsed.keyDecisions, ["Use Suffix-Only compaction"]);
    assert.deepEqual(parsed.openQuestions, ["When to trigger recall?"]);

    const proseWrapped = 'Sure! {"summary": "Plain {ok}", "activeConstraints": ["c1"]} Hope this helps.';
    assert.deepEqual(extractJsonObject(proseWrapped), {
      summary: "Plain {ok}",
      activeConstraints: ["c1"],
    });

    const plainFallback = parseCompactionOutput("<thinking>hmm</thinking>\nJust a plain summary.", "fb");
    assert.equal(plainFallback.summary, "Just a plain summary.");
  });

  it("selectSafeCompactionCut preserves keepRecentTokens at a user boundary and never splits a tool group", () => {
    const ancestry: EventRecord[] = [
      makeEvent("e1", "user", "Turn 1 user", 100),
      makeEvent("e2", "assistant", "Turn 1 assistant calling tool", 100),
      makeEvent("e3", "tool_result", "Turn 1 tool result", 100),
      makeEvent("e4", "assistant", "Turn 1 final answer", 100),
      makeEvent("e5", "user", "Turn 2 user", 100),
      makeEvent("e6", "assistant", "Turn 2 assistant", 100),
      makeEvent("e7", "user", "Turn 3 user", 100),
      makeEvent("e8", "assistant", "Turn 3 assistant", 100),
    ];
    const invs: Record<string, ToolInvocationRecord[]> = {
      e2: [
        {
          id: "ti_1",
          identityId: "id_1",
          branchId: "br_1",
          assistantEventId: "e2",
          callIndex: 0,
          toolCallId: "tc_1",
          toolName: "read",
          arguments: { path: "a.ts" },
          replaySafe: true,
          status: "completed",
          runId: "run_1",
          executionGeneration: 1,
          resultEventId: "e3",
          createdAt: 0,
          updatedAt: 0,
        },
      ],
    };

    // keepRecentTokens = 250 -> keeps Turn 3 (e7+e8 = 200 <= 250), cuts cleanly at e6 right before user e7!
    const cut = selectSafeCompactionCut({
      ancestry,
      toolInvocationsByAssistantEvent: invs,
      keepRecentTokens: 250,
    });
    assert.ok(cut);
    assert.equal(cut.coveredThroughEventId, "e6");
    assert.equal(cut.keptCount, 2);

    // Explicit keepRecentEvents landing on e2 (inside tool group e2->e3) must walk back to e1, never e2!
    const safeToolCut = selectSafeCompactionCut({
      ancestry,
      toolInvocationsByAssistantEvent: invs,
      keepRecentTokens: 250,
      keepRecentEvents: 6, // desiredIdx = 1 (e2)
    });
    assert.ok(safeToolCut);
    assert.equal(safeToolCut.coveredThroughEventId, "e1");

    // Prompt builder reflects kept tail and multi-epoch merge.
    const epoch1Prompt = buildCompactInstruction({ prevEpoch: 0, keptEventCount: 2 });
    assert.match(epoch1Prompt, /latest 2 event\(s\) will remain verbatim/);
    assert.doesNotMatch(epoch1Prompt, /earlier <compaction_checkpoint>/);

    const epoch2Prompt = buildCompactInstruction({ prevEpoch: 1, keptEventCount: 2 });
    assert.match(epoch2Prompt, /earlier <compaction_checkpoint> is already present/);
  });
});

describe("Background Async Compaction & Streamlined Work Finalization", () => {
  it("runs soft-threshold async compaction without blocking foreground, preserves concurrent new turns, and supports multi-epoch merge", async () => {
    const compactGate1 = deferred<AssistantMessage>();
    const compactGate2 = deferred<AssistantMessage>();
    const compactCalls: ModelCallInput[] = [];
    let turnNum = 0;

    const { harness, store, privateSurface, mainBranch } = makeFixture({
      softLimitTokens: 900,
      keepRecentTokens: 160,
      hardReserveTokens: 5000,
      autoCompactBackground: true,
      handler: async (input) => {
        if (input.projected.suffixOnly) {
          compactCalls.push(input);
          if (compactCalls.length === 1) return compactGate1.promise;
          return compactGate2.promise;
        }
        turnNum++;
        return assistantText(`Foreground reply #${turnNum}: ${"detail ".repeat(45)}`);
      },
    });

    const events: HarnessEvent[] = [];
    harness.onEvent((ev) => events.push(ev));

    // Send 3 substantial turns to push foreground past softLimitTokens (900).
    for (let i = 1; i <= 3; i++) {
      await harness.submitUserMessage({
        surfaceId: privateSurface.id,
        text: `Topic ${i}: ${"discussion ".repeat(35)}`,
      });
    }

    // Async background compaction must now be in flight while foreground stays completely IDLE!
    assert.equal(compactCalls.length, 1);
    assert.equal(harness.isCompacting(mainBranch.id), true);
    assert.equal(store.getBranch(mainBranch.id)!.runStatus, "idle");
    assert.ok(events.some((e) => e.type === "compaction_started" && e.mode === "async"));

    // User keeps chatting WHILE background compaction is still running -> zero blocking!
    await harness.submitUserMessage({
      surfaceId: privateSurface.id,
      text: "Concurrent message sent while compacting!",
    });
    assert.equal(turnNum, 4);

    // Release Epoch 1 compaction -> commits cleanly and preserves both recent tail AND concurrent turn!
    compactGate1.resolve(
      assistantText(
        JSON.stringify({
          summary: "Epoch 1 summary of topics 1-2.",
          userIntentVerbatim: ["Topic 1 core question"],
          activeConstraints: ["Keep recent turns verbatim"],
          keyDecisions: ["Use async background compaction"],
          openQuestions: ["Follow-up on topic 2"],
        }),
      ),
    );
    await harness.waitForBackgroundWork();

    assert.equal(harness.isCompacting(mainBranch.id), false);
    const afterEpoch1 = store.getBranch(mainBranch.id)!;
    assert.ok(afterEpoch1.activeCheckpointEventId);
    const ckpt1 = store.getEvent(afterEpoch1.activeCheckpointEventId!)!.payload as CheckpointEventPayload;
    assert.equal(ckpt1.epochNo, 1);
    assert.deepEqual(ckpt1.keyDecisions, ["Use async background compaction"]);
    assert.deepEqual(ckpt1.userIntentVerbatim, ["Topic 1 core question"]);

    // Verify next foreground projection contains <compaction_checkpoint> AND the concurrent message verbatim!
    const projAfter1 = harness.project(mainBranch.id);
    const serialized1 = JSON.stringify(projAfter1.context.messages);
    assert.match(serialized1, /compaction_checkpoint/);
    assert.match(serialized1, /Use async background compaction/);
    assert.match(serialized1, /Concurrent message sent while compacting!/);

    // Push past softLimitTokens again to trigger Epoch 2 incremental merge!
    for (let i = 5; i <= 7; i++) {
      await harness.submitUserMessage({
        surfaceId: privateSurface.id,
        text: `Topic ${i}: ${"more discussion ".repeat(35)}`,
      });
    }
    assert.equal(compactCalls.length, 2);
    const epoch2Suffix = JSON.stringify(compactCalls[1]!.projected.context.messages.at(-1));
    assert.match(epoch2Suffix, /earlier <compaction_checkpoint> is already present/);

    compactGate2.resolve(
      assistantText(
        JSON.stringify({
          summary: "Epoch 2 merged summary covering topics 1-5.",
          userIntentVerbatim: ["Topic 1 core question", "Concurrent message sent while compacting!"],
          activeConstraints: ["Keep recent turns verbatim"],
          keyDecisions: ["Use async background compaction"],
          openQuestions: [],
        }),
      ),
    );
    await harness.waitForBackgroundWork();

    const afterEpoch2 = store.getBranch(mainBranch.id)!;
    const ckpt2 = store.getEvent(afterEpoch2.activeCheckpointEventId!)!.payload as CheckpointEventPayload;
    assert.equal(ckpt2.epochNo, 2);
    assert.notEqual(ckpt2.coveredThroughEventId, ckpt1.coveredThroughEventId);
  });

  it("discards in-flight async compaction cleanly when foreground splits or policy is revoked (T11)", async () => {
    // 1. Split invalidation
    const gateSplit = deferred<AssistantMessage>();
    const fx1 = makeFixture({
      softLimitTokens: 850,
      keepRecentTokens: 120,
      hardReserveTokens: 5000,
      autoCompactBackground: true,
      handler: async (input) => {
        if (input.projected.suffixOnly) return gateSplit.promise;
        return assistantText(`Reply: ${"word ".repeat(55)}`);
      },
    });
    const evs1: HarnessEvent[] = [];
    fx1.harness.onEvent((e) => evs1.push(e));

    for (let i = 0; i < 3; i++) {
      await fx1.harness.submitUserMessage({
        surfaceId: fx1.privateSurface.id,
        text: `Msg ${i}: ${"context ".repeat(40)}`,
      });
    }
    assert.equal(fx1.harness.isCompacting(fx1.mainBranch.id), true);

    const anchor = fx1.harness.anchor(fx1.mainBranch.id);
    const splitRes = fx1.harness.split({
      surfaceId: fx1.privateSurface.id,
      oldBranchId: fx1.mainBranch.id,
      anchorId: anchor.id,
      keepEventIds: [],
      workerGoal: "Demoted to work",
    });
    gateSplit.resolve(assistantText(JSON.stringify({ summary: "Should be discarded" })));
    await fx1.harness.waitForBackgroundWork();

    assert.equal(fx1.store.getBranch(splitRes.workerBranch.id)!.activeCheckpointEventId, null);
    assert.equal(fx1.store.getBranch(splitRes.newForegroundBranch.id)!.activeCheckpointEventId, null);
    assert.ok(evs1.some((e) => e.type === "compaction_discarded"));

    // 2. Policy revocation (T11) while async compaction is in flight
    const gateRevoke = deferred<AssistantMessage>();
    const fx2 = makeFixture({
      softLimitTokens: 850,
      keepRecentTokens: 120,
      hardReserveTokens: 5000,
      autoCompactBackground: true,
      handler: async (input) => {
        if (input.projected.suffixOnly) return gateRevoke.promise;
        return assistantText(`Reply: ${"word ".repeat(55)}`);
      },
    });
    const evs2: HarnessEvent[] = [];
    fx2.harness.onEvent((e) => evs2.push(e));

    for (let i = 0; i < 3; i++) {
      await fx2.harness.submitUserMessage({
        surfaceId: fx2.privateSurface.id,
        text: `Msg ${i}: ${"context ".repeat(40)}`,
      });
    }
    assert.equal(fx2.harness.isCompacting(fx2.mainBranch.id), true);

    fx2.store.revokeScopes(fx2.identity.id, ["path:secret/**"], "T11 live revoke during compact");
    gateRevoke.resolve(assistantText(JSON.stringify({ summary: "Stale policy checkpoint" })));
    await fx2.harness.waitForBackgroundWork();

    assert.equal(fx2.store.getBranch(fx2.mainBranch.id)!.activeCheckpointEventId, null);
    assert.ok(evs2.some((e) => e.type === "compaction_discarded"));
  });

  it("falls back to synchronous compaction before model call when foreground exceeds hard limit", async () => {
    const seenModes: string[] = [];
    let mainTokenCountOnFinalTurn = 0;

    // softLimit=900, hardReserve=200 -> hardLimit=1100
    const { harness, store, privateSurface, mainBranch } = makeFixture({
      softLimitTokens: 900,
      keepRecentTokens: 150,
      hardReserveTokens: 200,
      autoCompactBackground: true,
      handler: async (input) => {
        if (input.projected.suffixOnly) {
          return assistantText(
            JSON.stringify({
              summary: "Hard-limit compacted summary.",
              activeConstraints: ["stay compact"],
              openQuestions: [],
            }),
          );
        }
        mainTokenCountOnFinalTurn = input.projected.tokenEstimate;
        return assistantText(`Ack: ${"text ".repeat(35)}`);
      },
    });
    harness.onEvent((e) => {
      if (e.type === "compaction_started") seenModes.push(e.mode);
    });

    // Turn 1 stays under softLimit; Turn 2 spikes directly past hardLimit=1100!
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "First turn: " + "alpha ".repeat(25) });
    assert.equal(store.getBranch(mainBranch.id)!.activeCheckpointEventId, null);

    await harness.submitUserMessage({
      surfaceId: privateSurface.id,
      text: "Huge second turn: " + "beta ".repeat(450),
    });

    assert.ok(seenModes.includes("sync_hard_limit"));
    assert.ok(store.getBranch(mainBranch.id)!.activeCheckpointEventId);
    // Main model received compacted context (containing checkpoint)!
    assert.ok(mainTokenCountOnFinalTurn > 0);
    const msgs = JSON.stringify(harness.project(mainBranch.id).context.messages);
    assert.match(msgs, /Hard-limit compacted summary/);
  });

  it("autoProposeBackground packages work branch reply + staged patches directly without an extra LLM distill turn", async () => {
    let workCalls = 0;
    let suffixCalls = 0;
    const { dir, harness, store, privateSurface } = makeFixture({
      autoCompactBackground: false,
      autoProposeBackground: true,
      autoDistillBackground: false,
      handler: async (input) => {
        if (input.projected.suffixOnly) {
          suffixCalls++;
          throw new Error("Should not run extra distill LLM call when autoDistillBackground is false");
        }
        if (input.branch.role === "work") {
          workCalls++;
          if (workCalls === 1) {
            return assistantToolCalls([
              { name: "edit", arguments: { path: "note.txt", oldText: "v1", newText: "v2" } },
            ]);
          }
          return assistantText("Updated note.txt from v1 to v2 in virtual_overlay.");
        }
        const last = input.projected.context.messages.at(-1);
        if (last?.role === "toolResult" || (typeof last?.content === "string" && last.content.includes("<active_work>"))) {
          return assistantText("Forked background work.");
        }
        return assistantToolCalls([{ name: "fork", arguments: { goal: "Update note.txt" } }]);
      },
    });
    writeFileSync(join(dir, "note.txt"), "v1\n", "utf8");

    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Update note.txt" });
    await harness.waitForBackgroundWork();

    assert.equal(suffixCalls, 0);
    assert.equal(workCalls, 2);
    const proposals = store.listProposals("id_compact", { status: "open" });
    assert.equal(proposals.length, 1);
    const proposal = proposals[0]!;
    assert.equal(proposal.summary, "Updated note.txt from v1 to v2 in virtual_overlay.");
    assert.deepEqual(
      proposal.items.map((i) => i.kind),
      ["conclusion", "patch"],
    );
  });
});
