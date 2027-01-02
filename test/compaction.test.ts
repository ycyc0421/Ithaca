import { CompactionFixtureDriver } from "./compaction-fixtures.ts";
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
  identityId?: string;
  maxTurns?: number;
  softLimitTokens?: number;
  keepRecentTokens?: number;
  hardReserveTokens?: number;
  autoCompactBackground?: boolean;
  autoCompactOnIdle?: boolean;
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
  const model = new CompactionFixtureDriver(opts?.handler);

  const defaultCapabilities: Capability[] = [
    { kind: "fs.read", roots: ["."] },
    { kind: "fs.write", roots: ["."], mode: "stage_patch" },
    { kind: "branch.fork", allowedRoles: ["work"], maxDepth: 2 },
    { kind: "commit.workspace", roots: ["."] },
    { kind: "commit.memory", scopes: ["personal", "project", "working"], autoApprove: false },
  ];

  const { identity, privateSurface, mainBranch } = store.bootstrapIdentity({
    id: opts?.identityId ?? "id_compact",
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
    budgetLimit: { maxTokens: 200_000, maxTurns: opts?.maxTurns ?? 100, maxDepth: 3 },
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
    autoCompactOnIdle: opts?.autoCompactOnIdle,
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
  });

  it("rejects missing structure, malformed fields and placeholder summaries", () => {
    const valid = { summary: "Actual summary", activeConstraints: [], openQuestions: [] };
    for (const raw of [
      "", "<thinking>hmm</thinking>\nJust a plain summary.", "{}", '{"summary":"Only text"}',
      JSON.stringify([valid]), `{"partial":${JSON.stringify(valid)}`,
      JSON.stringify({ ...valid, summary: "  " }),
      JSON.stringify({ ...valid, summary: "Compacted history through e2" }),
      JSON.stringify({ ...valid, summary: "fallback" }),
      JSON.stringify({ ...valid, activeConstraints: "wrong" }),
      JSON.stringify({ ...valid, openQuestions: [1] }),
      JSON.stringify({ ...valid, keyDecisions: null }),
    ]) {
      assert.throws(() => parseCompactionOutput(raw, "fallback"), /Invalid compaction checkpoint/);
    }
    assert.equal(parseCompactionOutput(JSON.stringify(valid), "fallback").summary, valid.summary);
  });

  it("keeps every unanswered prompt, including across hidden checkpoints and forced cuts", () => {
    const ancestry = [
      makeEvent("u1", "user", "first", 20),
      makeEvent("a1", "assistant", "answered", 20),
      makeEvent("c", "checkpoint", "invisible", 5000),
      makeEvent("u2", "user", "pending", 20),
      makeEvent("u3", "user", "also pending", 20),
    ];
    const input = { ancestry, toolInvocationsByAssistantEvent: {}, keepRecentTokens: 0 };
    assert.deepEqual(selectSafeCompactionCut(input), { coveredThroughEventId: "a1", cutIndex: 1, keptCount: 3 });
    assert.equal(selectSafeCompactionCut({ ...input, keepRecentEvents: 0 })?.coveredThroughEventId, "a1");
    assert.equal(selectSafeCompactionCut({ ...input, explicitCoveredThroughEventId: "u2" }), null);
    assert.equal(selectSafeCompactionCut({ ...input, force: true, prevCoveredThroughEventId: "a1" }), null);
    assert.equal(selectSafeCompactionCut({ ...input, keepRecentTokens: 80 }), null);
    assert.equal(selectSafeCompactionCut({ ...input, keepRecentTokens: 81, force: true })?.coveredThroughEventId, "a1");
    assert.equal(selectSafeCompactionCut({ ...input, ancestry: ancestry.slice(0, 2) })?.coveredThroughEventId, "a1");
    assert.equal(selectSafeCompactionCut({ ...input, ancestry: ancestry.slice(0, 2), keepRecentTokens: 1 }), null);
    assert.equal(selectSafeCompactionCut({ ...input, explicitCoveredThroughEventId: "u1" }), null);
  });

  it("re-estimates stored assistant signatures and legacy CJK costs for the active epoch", () => {
    const message = assistantText("done");
    message.content.unshift({ type: "thinking", thinking: "plan", thinkingSignature: "s".repeat(50000) });
    const response = { ...makeEvent("a", "assistant", "", 15000), payload: { message } };
    const prompt = makeEvent("pending", "user", "next", 10);
    const ancestry = [
      makeEvent("previous", "assistant", "covered", 50000),
      makeEvent("q", "user", "x", 10), response, prompt,
    ];
    const input = { ancestry, prevCoveredThroughEventId: "previous", toolInvocationsByAssistantEvent: {}, keepRecentTokens: 150 };
    assert.equal(selectSafeCompactionCut(input), null);
    prompt.payload = { text: "中".repeat(300) };
    prompt.tokenEstimate = Math.ceil(JSON.stringify(prompt.payload).length / 4);
    assert.equal(selectSafeCompactionCut(input)?.coveredThroughEventId, "a");
  });

  it("cannot force a checkpoint through failed answers or missing tool invocations", () => {
    for (const message of [
      assistantText("partial", { stopReason: "aborted" }),
      assistantText("failed", { stopReason: "error" }),
      assistantToolCalls([{ name: "read", arguments: { path: "a.ts" } }]),
    ]) {
      const ancestry = [
        makeEvent("q", "user", "pending", 20),
        { ...makeEvent("a", "assistant", "", 20), payload: { message } },
      ];
      assert.equal(selectSafeCompactionCut({
        ancestry, toolInvocationsByAssistantEvent: {}, keepRecentTokens: 0, force: true,
      }), null);
    }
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

    // Cutting at e2 splits the group. Cutting at e1 would leave a dangling assistant.
    const safeToolCut = selectSafeCompactionCut({
      ancestry,
      toolInvocationsByAssistantEvent: invs,
      keepRecentTokens: 250,
      keepRecentEvents: 6, // desiredIdx = 1 (e2)
    });
    assert.equal(safeToolCut, null);
    assert.equal(selectSafeCompactionCut({
      ancestry, toolInvocationsByAssistantEvent: invs, keepRecentTokens: 0, explicitCoveredThroughEventId: "e2",
    }), null);

    // Prompt builder reflects kept tail and multi-epoch merge.
    const keptSlice = [makeEvent("hidden", "checkpoint", "", 0), ...ancestry.slice(6)];
    const epoch1Prompt = buildCompactInstruction({ prevEpoch: 0, keptEventCount: 3, keptSlice });
    assert.match(epoch1Prompt, /user event e7 \("Turn 3 user"\) onward remains verbatim/);
    assert.doesNotMatch(epoch1Prompt, /earlier <compaction_checkpoint>/);

    const epoch2Prompt = buildCompactInstruction({ prevEpoch: 1, keptEventCount: 3, keptSlice });
    assert.match(epoch2Prompt, /earlier <compaction_checkpoint> is already present/);
  });
});

describe("Background Async Compaction & Streamlined Work Finalization", () => {
  it("anchors a kept turn across checkpoint commits and rejects invalid output before advancing", async () => {
    const { harness, model, store, mainBranch, privateSurface } = makeFixture({ autoCompactBackground: false });
    const valid = assistantText(JSON.stringify({ summary: "Saved turn", activeConstraints: [], openQuestions: [] }));
    const send = async (text: string) => {
      model.enqueue(assistantText("reply ".repeat(50)));
      await harness.submitUserMessage({ surfaceId: privateSurface.id, text });
    };
    await send("one");
    await send("two");
    model.enqueue(valid);
    const checkpoint = await harness.compact(mainBranch.id, { keepRecentEvents: 2 });
    const latest = 'third "question"\n' + "中".repeat(80);
    await send(latest);
    const events = store.getAncestry(store.getBranch(mainBranch.id)!.headEventId!);
    const user = events.findLast(event => event.kind === "user")!;
    model.enqueue(assistantText("Plain prose"));
    await assert.rejects(harness.compact(mainBranch.id, { keepRecentEvents: 2 }), /Invalid compaction checkpoint/);
    assert.equal(store.getBranch(mainBranch.id)!.activeCheckpointEventId, checkpoint.id);
    const suffix = String(model.capturedCalls.at(-1)!.projected.context.messages.at(-1)?.content);
    assert.ok(suffix.includes(`user event ${user.id} (${JSON.stringify(latest.slice(0, 48) + "…")})`));
    assert.doesNotMatch(suffix, /compaction_boundary/);
  });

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
          if (compactCalls.length === 1) {
            return new Promise<never>((_, reject) => input.signal!.addEventListener("abort", () => reject(input.signal!.reason)));
          }
          if (compactCalls.length === 2) return compactGate1.promise;
          return compactGate2.promise;
        }
        turnNum++;
        return assistantText(`Foreground reply #${turnNum}: ${"detail ".repeat(45)}`);
      },
    });

    const events: HarnessEvent[] = [];
    harness.onEvent((ev) => events.push(ev));

    // Stop on the first idle compaction regardless of schema size.
    for (let i = 1; i <= 4 && !harness.isCompacting(mainBranch.id); i++) {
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

    // Sending input cancels the old idle compaction before dispatching another model call.
    const before = turnNum;
    const turn = await harness.submitUserMessage({
      surfaceId: privateSurface.id,
      text: "Concurrent message sent while compacting!",
    });
    assert.equal(turn.didSplit, false);
    assert.equal(compactCalls[0]!.signal!.aborted, true);
    assert.equal(turnNum, before + 1);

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

    // The view replays folds and retains concurrent messages verbatim.
    const projAfter1 = harness.project(mainBranch.id);
    const serialized1 = JSON.stringify(projAfter1.context.messages);
    assert.match(serialized1, /context_fold/);
    assert.match(serialized1, /Epoch 1 summary of topics 1-2/);
    assert.match(serialized1, /Concurrent message sent while compacting!/);

    // Push past softLimitTokens again to trigger Epoch 2 incremental merge!
    for (let i = 5; i <= 10 && !harness.isCompacting(mainBranch.id); i++) {
      await harness.submitUserMessage({
        surfaceId: privateSurface.id,
        text: `Topic ${i}: ${"more discussion ".repeat(35)}`,
      });
    }
    assert.equal(compactCalls.length, 3);
    const epoch2Suffix = JSON.stringify(compactCalls[2]!.projected.context.messages.at(-1));
    assert.match(epoch2Suffix, /Preserve prior context folds/);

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

    for (let i = 0; i < 4 && !fx1.harness.isCompacting(fx1.mainBranch.id); i++) {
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
    gateSplit.resolve(assistantText(JSON.stringify({ summary: "Should be discarded", activeConstraints: [], openQuestions: [] })));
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

    for (let i = 0; i < 4 && !fx2.harness.isCompacting(fx2.mainBranch.id); i++) {
      await fx2.harness.submitUserMessage({
        surfaceId: fx2.privateSurface.id,
        text: `Msg ${i}: ${"context ".repeat(40)}`,
      });
    }
    assert.equal(fx2.harness.isCompacting(fx2.mainBranch.id), true);

    fx2.store.revokeScopes(fx2.identity.id, ["path:secret/**"], "T11 live revoke during compact");
    gateRevoke.resolve(assistantText(JSON.stringify({ summary: "Stale policy checkpoint", activeConstraints: [], openQuestions: [] })));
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
        const last = input.projected.context.messages.findLast(message => message.role === "toolResult");
        if (last?.role === "toolResult") {
          return assistantText("Forked background work.");
        }
        return assistantToolCalls([{ name: "fork", arguments: { goal: "Update note.txt", mode: "background" } }]);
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

for (const identityId of ["id_self", "id_compact"]) {
  it("isolates fork sessions and charges suffix calls only for tokens on " + identityId, async () => {
    const { harness, model, store, mainBranch, privateSurface } = makeFixture({
      identityId, maxTurns: 4, autoCompactBackground: false,
    });
    const events: HarnessEvent[] = [];
    harness.onEvent(event => events.push(event));
    const compact = assistantText(JSON.stringify({ summary: "Saved turn", activeConstraints: [], openQuestions: [] }));
    const distill = assistantText(JSON.stringify({ conclusion: "Done", evidence: [], proposedCards: [] }));
    for (const message of [compact, distill]) {
      Object.assign(message.usage, { input: 23, output: 7, cacheRead: 5, cacheWrite: 2 });
    }
    model.enqueue(assistantText("first ".repeat(50)), assistantText("second"),
      assistantToolCalls([{ name: "ls", arguments: {} }]), assistantText("worker"), compact, distill);
    for (const text of ["one", "two"]) await harness.submitUserMessage({ surfaceId: privateSurface.id, text });
    const worker = harness.fork(harness.anchor(mainBranch.id).id, { goal: "Explore", budgetLimit: { maxTurns: 2 } });
    await harness.runBranch(worker.id);
    const before = store.getIdentity(identityId)!.budgetUsed;
    assert.equal(before.turns, 4);
    await harness.compact(mainBranch.id, { keepRecentEvents: 2 });
    await harness.distill(worker.id);

    assert.equal(model.capturedCalls[2]!.projected.prefixDigest, model.capturedCalls[1]!.projected.prefixDigest);
    assert.deepEqual(model.capturedCalls.map(call => call.sessionId),
      [mainBranch.id, mainBranch.id, mainBranch.id, worker.id, mainBranch.id, worker.id]);
    assert.deepEqual(model.capturedCalls.map(call => !!call.disableContinuation), [false, false, true, false, true, true]);
    assert.deepEqual(store.getIdentity(identityId)!.budgetUsed, {
      inputTokens: before.inputTokens + 46, outputTokens: before.outputTokens + 14,
      cacheReadTokens: before.cacheReadTokens + 10, cacheWriteTokens: before.cacheWriteTokens + 4, turns: 4,
    });
    assert.equal(store.getBranch(worker.id)!.budgetUsed.turns, 2);
    assert.equal(store.getBranch(mainBranch.id)!.budgetUsed.turns, 4);
    const usage = events.filter(event => event.type === "model_usage");
    assert.deepEqual(usage.slice(-2).map(event => [event.role, event.inputTokens]), [["compact", 23], ["distill", 23]]);
    assert.throws(() => store.reserveBudget(worker.id, 1), /Budget exceeded/);
  });
}

it("enforces token and deadline limits on suffix calls before dispatch", async () => {
  const { harness, model, mainBranch, privateSurface } = makeFixture();
  model.enqueue(assistantText("ready"));
  await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "hello" });
  const anchor = harness.anchor(mainBranch.id);
  for (const budgetLimit of [{ maxTokens: 1 }, { deadlineAt: Date.now() - 1 }]) {
    const child = harness.fork(anchor.id, { goal: "limited", budgetLimit });
    await assert.rejects(harness.distill(child.id), /Budget exceeded/);
  }
  assert.equal(model.capturedCalls.length, 1);
});

it("commits soft compaction between closed worker rounds and schedules none after a final answer", async () => {
  let step = 0;
  const { dir, harness, store, mainBranch, privateSurface, model } = makeFixture({
    softLimitTokens: 1_000, hardReserveTokens: 20_000, keepRecentTokens: 100,
    handler: input => {
      if (input.projected.suffixOnly) {
        return assistantText(JSON.stringify({ summary: "Saved tool observations", activeConstraints: [], openQuestions: [] }));
      }
      if (input.branch.role === "main") return assistantText("Started");
      if (input.branch.goal === "single reply") return assistantText("final ".repeat(1000));
      if (++step <= 4) return assistantToolCalls([{ name: "read", arguments: { path: "sample" } }]);
      return assistantText("complete");
    },
  });
  writeFileSync(join(dir, "sample"), "x".repeat(2000));
  await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Run checks" });
  const events: HarnessEvent[] = [];
  harness.onEvent(event => events.push(event));
  const anchor = harness.anchor(mainBranch.id);
  const worker = harness.fork(anchor.id, { goal: "multiple tool rounds" });
  await harness.runBranch(worker.id);
  await harness.waitForBackgroundWork();
  const started = events.filter(e => e.type === "compaction_started");
  assert.ok(started.length > 0);
  assert.ok(started.every(e => e.mode === "sync_soft_limit" && e.branchId === worker.id));
  assert.ok(store.getBranch(worker.id)!.activeCheckpointEventId);
  assert.ok(model.capturedCalls.some(call => call.branch.id === worker.id &&
    !call.projected.suffixOnly && call.branch.activeCheckpointEventId));
  const single = harness.fork(anchor.id, { goal: "single reply" });
  await harness.runBranch(single.id);
  await harness.waitForBackgroundWork();
  assert.ok(harness.project(single.id).tokenEstimate >= 1_000);
  assert.equal(model.capturedCalls.filter(call => call.branch.id === single.id).length, 1);
});

it("calibrates against cached provider usage and resets the measurement after a checkpoint", async () => {
  const { harness, model, mainBranch, privateSurface } = makeFixture({
    softLimitTokens: 112_000, hardReserveTokens: 48_000, autoCompactOnIdle: false,
  });
  Object.assign(model, { getContextWindow: () => 128_000 });
  const large = assistantToolCalls([{ name: "ls", arguments: {} }]);
  Object.assign(large.usage, { input: 500, cacheRead: 60_000, cacheWrite: 9_800, output: 200 });
  const events: HarnessEvent[] = [];
  harness.onEvent(e => events.push(e));
  model.enqueue(assistantText("first ".repeat(100)), large,
    assistantText(JSON.stringify({ summary: "Saved earlier details", activeConstraints: [], openQuestions: [] })),
    assistantText("done"), assistantText("next"));
  for (const text of ["first", "inspect", "again"]) {
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text });
  }
  const started = events.filter(e => e.type === "compaction_started");
  assert.deepEqual(started.map(e => [e.mode, e.softLimitTokens]), [["sync_soft_limit", 70_400]]);
  assert.deepEqual(model.capturedCalls.map(c => c.role), ["main", "main", "compact", "main", "main"]);
  assert.equal(model.capturedCalls[2]!.projected.toolChoice, "none");
  assert.ok(model.capturedCalls[3]!.branch.activeCheckpointEventId);
  assert.equal(harness.maybeScheduleBackgroundCompaction(mainBranch.id), null);
});

for (const reason of ["413 Request Entity Too Large", "context_length_exceeded"]) {
  it(`reprojects after a single emergency major compaction for ${reason}`, async () => {
    const { harness, model, privateSurface } = makeFixture({ autoCompactBackground: false });
    const overflow = () => {
      if (reason.startsWith("413")) throw new Error(reason);
      return assistantText("", { stopReason: "error", errorMessage: reason });
    };
    model.enqueue(assistantText("first"), assistantText("second"), overflow,
      assistantText(JSON.stringify({ summary: "Recovered history", activeConstraints: [], openQuestions: [] })),
      assistantText("done"));
    for (const text of ["first", "second", "current"]) {
      await harness.submitUserMessage({ surfaceId: privateSurface.id, text });
    }
    assert.deepEqual(model.capturedCalls.map(c => c.role), ["main", "main", "main", "compact", "main"]);
    assert.match(JSON.stringify(model.capturedCalls[3]!.projected.context.messages.at(-1)), /Re-fold the full manifest/);
    assert.match(JSON.stringify(model.capturedCalls[4]!.projected.context.messages), /Recovered history.*current/);
  });
}

it("treats idle compaction errors as discarded housekeeping", async () => {
  const { harness, model, privateSurface } = makeFixture({
    softLimitTokens: 200, keepRecentTokens: 0, hardReserveTokens: 10_000,
  });
  const events: HarnessEvent[] = [];
  harness.onEvent(e => events.push(e));
  model.enqueue(assistantText("complete"), () => { throw new Error("compactor unavailable"); });
  await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "question" });
  await harness.waitForBackgroundWork();
  assert.ok(events.some(e => e.type === "compaction_discarded" && e.reason === "compactor unavailable"));
  assert.ok(!events.some(e => e.type === "branch_error"));
});

it("avoids every-turn Major thrashing under sync_soft_limit, omits toolChoice on 0-tool branches, and trims emergency 413 compaction prompts (Neon P0-3, P1-1, P1-2, P1-3)", async () => {
  const { dir, harness, store, identity, mainBranch, model, privateSurface } = makeFixture({
    softLimitTokens: 900, keepRecentTokens: 150, hardReserveTokens: 5_000, autoCompactOnIdle: false,
  });
  writeFileSync(join(dir, "big.txt"), "Verbose log line ".repeat(60));
  // P1-3: 0-tool projection must omit toolChoice: "none" so Anthropic/OpenAI Completions never 400.
  const noToolsProjected = harness.projector.projectTurn({
    identity: store.getIdentity(identity.id)!,
    surface: privateSurface,
    branch: { ...mainBranch, capabilities: [] },
    ancestryEvents: [],
    activeCheckpoint: null,
    cards: [],
    removedCardIds: [],
    activeBackgroundBranches: [],
    toolInvocationsByAssistantEvent: {},
    modelTools: [],
    suffixInstruction: { kind: "compact", instruction: "summarize" },
  });
  assert.equal(noToolsProjected.toolChoice, undefined);

  // P0-3: sync_soft_limit respects hysteresis and does NOT run Major on every subsequent round.
  const compactModes: Array<{ epoch: number; base: string | null | undefined }> = [];
  const discards: string[] = [];
  harness.onEvent(e => {
    if (e.type === "compaction_discarded") discards.push(e.reason);
    if (e.type === "checkpoint_committed") {
      const ck = store.getEvent(e.eventId)!;
      const view = (ck.payload as { view?: { baseCheckpointEventId: string | null } }).view;
      compactModes.push({ epoch: e.epochNo, base: view?.baseCheckpointEventId });
    }
  });
  const bigTask = "Spec details ".repeat(110);
  const bigRead = (n: number) => {
    const call = assistantToolCalls([{ name: "read", id: `r_${n}`, arguments: { path: "big.txt" } }]);
    Object.assign(call.usage, { input: 300, cacheRead: 950, cacheWrite: 0, output: 80 });
    return call;
  };
  const tinyStep = (n: number) => {
    const call = assistantToolCalls([{ name: "ls", id: `ls_${n}`, arguments: {} }]);
    Object.assign(call.usage, { input: 50, cacheRead: 950, cacheWrite: 0, output: 20 });
    return call;
  };
  model.enqueue(
    bigRead(1),
    tinyStep(2),
    // Epoch 1 compact runs once [T2] exists (leaving [T1] bigTask verbatim -> frozenTokens > 0.4 * softLimit)
    assistantText(JSON.stringify({
      summary: "Folded step 1", activeConstraints: [], openQuestions: [],
      folds: [{ fromTurn: 2, toTurn: 2, summary: "read big.txt" }],
    })),
    tinyStep(3),
    tinyStep(4),
    assistantText("finished cleanly"),
  );
  await harness.submitUserMessage({ surfaceId: privateSurface.id, text: bigTask });
  assert.equal(compactModes.length, 1);
  assert.equal(compactModes[0]!.base, null);
  assert.deepEqual(discards, [], "soft-limit hysteresis is not a failed compaction");

  // P1-1: Emergency 413 recovery shrinks the compaction request below the overflowing prompt size
  // and falls back deterministically even if the compactor itself rejects with 413!
  const { harness: h2, model: m2, privateSurface: s2 } = makeFixture({ autoCompactBackground: false });
  let failedBytes = 0;
  let compactBytes = 0;
  m2.enqueue(
    assistantText("A".repeat(4_000)),
    assistantText("B".repeat(4_000)),
    (input) => {
      failedBytes = JSON.stringify(input.projected.context.messages).length;
      throw new Error("413 Request Entity Too Large");
    },
    (input) => {
      compactBytes = JSON.stringify(input.projected.context.messages).length;
      return assistantText(JSON.stringify({ summary: "Shrunk emergency checkpoint", activeConstraints: [], openQuestions: [] }));
    },
    assistantText("recovered answer"),
  );
  await h2.submitUserMessage({ surfaceId: s2.id, text: "first huge turn " + "X".repeat(2_000) });
  await h2.submitUserMessage({ surfaceId: s2.id, text: "second huge turn " + "Y".repeat(2_000) });
  await h2.submitUserMessage({ surfaceId: s2.id, text: "trigger overflow" });
  assert.ok(compactBytes > 0 && compactBytes < failedBytes, `expected ${compactBytes} < ${failedBytes}`);
});

describe("P0 compaction hard-limit backoff, major ratchet, effort downgrade & manifest protection", () => {
  it("backs off repeated sync_hard_limit failures instead of thrashing every round, and persists across runBranch calls", async () => {
    let compactAttempts = 0;
    const seenEfforts: Array<string | undefined> = [];
    const seenManifestTexts: string[] = [];
    const { harness, store, identity, privateSurface, mainBranch } = makeFixture({
      softLimitTokens: 300,
      keepRecentTokens: 80,
      hardReserveTokens: 100, // hardLimit = 400
      autoCompactBackground: true,
      autoCompactOnIdle: false,
      handler: async (input) => {
        if (input.projected.suffixOnly) {
          compactAttempts++;
          seenEfforts.push(input.reasoningEffort);
          const last = input.projected.context.messages.at(-1);
          seenManifestTexts.push(JSON.stringify(last?.content ?? ""));
          // Simulate repeated invalid fold covering protected [T1]
          return assistantText(JSON.stringify({
            summary: "Bad fold",
            activeConstraints: [],
            openQuestions: [],
            folds: [{ fromTurn: 1, toTurn: 1, summary: "folded T1" }],
          }));
        }
        return assistantText("ok " + "z".repeat(40));
      },
    });
    store.updateIdentityConfig(identity.id, { ...identity.config, reasoningEffort: "max" });

    // Turn 1: initial task well above hardLimit=400 once reply arrives
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Initial task " + "spec ".repeat(120) });
    // Turns 2..5: each turn starts above hardLimit; backoff must prevent every-turn thrashing
    for (let i = 0; i < 4; i++) {
      await harness.submitUserMessage({ surfaceId: privateSurface.id, text: `follow-up ${i}` });
    }

    // Without backoff this would attempt 4+ times (every turn). With 2^1=2, 2^2=4 turn backoff, at most 2 attempts.
    assert.ok(compactAttempts >= 1 && compactAttempts <= 2, `expected 1..2 compact attempts, got ${compactAttempts}`);
    // Compactor must NOT inherit main's "max" reasoningEffort when roleModels.compact is unset.
    assert.ok(seenEfforts.every(e => e === "low"), `expected compactor effort downgraded to low, got ${JSON.stringify(seenEfforts)}`);
    // Manifest must explicitly tag [T1] as protected.
    assert.ok(seenManifestTexts.some(t => t.includes("[PROTECTED - DO NOT FOLD]")), "expected [PROTECTED - DO NOT FOLD] in turn manifest");
    assert.equal(store.getBranch(mainBranch.id)!.activeCheckpointEventId, null);
  });

  it("promotes sync_hard_limit to major when frozenTokens alone breach hardLimit", async () => {
    const { dir, harness, store, privateSurface, mainBranch, model } = makeFixture({
      softLimitTokens: 300,
      keepRecentTokens: 80,
      hardReserveTokens: 200, // hardLimit = 500
      autoCompactBackground: true,
      autoCompactOnIdle: false,
    });
    writeFileSync(join(dir, "big.txt"), "data ".repeat(160));
    const committedBases: Array<string | null | undefined> = [];
    harness.onEvent(e => {
      if (e.type === "checkpoint_committed") {
        const ck = store.getEvent(e.eventId)!;
        committedBases.push((ck.payload as CheckpointEventPayload).view?.baseCheckpointEventId);
      }
    });

    // Build initial turn + 2 tool rounds, commit epoch 1 leaving a large frozen verbatim chunk (>500 tokens)
    model.enqueue(
      assistantToolCalls([{ name: "read", id: "r1", arguments: { path: "big.txt" } }]),
      assistantToolCalls([{ name: "read", id: "r2", arguments: { path: "big.txt" } }]),
      // Epoch 1 compact (folds T2 only; T1 + T3 stay verbatim so frozenTokens >= hardLimit=500)
      assistantText(JSON.stringify({
        summary: "Epoch 1",
        activeConstraints: [],
        openQuestions: [],
        folds: [{ fromTurn: 2, toTurn: 2, summary: "read 1" }],
      })),
      assistantText("done 1"),
    );
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Task " + "spec ".repeat(450) });
    assert.equal(committedBases.length, 1);
    const projAfter1 = harness.project(mainBranch.id);
    assert.ok((projAfter1.frozenTokens ?? 0) >= 500, `expected frozenTokens >= 500, got ${projAfter1.frozenTokens}`);

    // Meaningful new tail growth bypasses the post-success cooldown. Because
    // frozenTokens >= hardLimit, it must promote to major (base === null)
    // and allow re-folding earlier turns (including T2..T3) instead of failing with No eligible safe cut.
    model.enqueue(
      assistantText(JSON.stringify({
        summary: "Epoch 2 major",
        activeConstraints: [],
        openQuestions: [],
        folds: [{ fromTurn: 2, toTurn: 3, summary: "consolidated earlier reads" }],
      })),
      assistantText("done 2"),
    );
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "trigger hard limit ".repeat(2_000) });

    assert.equal(committedBases.length, 2, `expected 2 checkpoints, got ${committedBases.length}`);
    assert.equal(committedBases[1], null, "expected hard-limit frozen breach to promote to major checkpoint");
    assert.ok(store.getBranch(mainBranch.id)!.activeCheckpointEventId);
  });

  it("keeps a closed single tool round eligible only with keepRecentEvents: 0", async () => {
    const { dir, harness, store, privateSurface, mainBranch, model } = makeFixture({ autoCompactBackground: false });
    writeFileSync(join(dir, "trace"), "log ".repeat(1_000));
    model.enqueue(
      assistantToolCalls([{ name: "read", arguments: { path: "trace" } }]),
      overflow,
      assistantText("recovered after deterministic fallback"),
    );
    const res = await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Read the trace" });
    assert.ok(res.assistantEvent);
    const checkpoint = store.getEvent(store.getBranch(mainBranch.id)!.activeCheckpointEventId!)!.payload as CheckpointEventPayload;
    const ancestry = store.getAncestry(checkpoint.inputHeadEventId);
    assert.deepEqual(ancestry.map(event => event.kind), ["user", "assistant", "tool_result"]);
    const toolInvocationsByAssistantEvent = store.getToolInvocationsForEvents([ancestry[1]!.id]);
    const selection = { ancestry, toolInvocationsByAssistantEvent, keepRecentTokens: 0 };
    assert.equal(selectSafeCompactionCut({ ...selection, keepRecentEvents: 1 }), null);
    assert.equal(selectSafeCompactionCut({ ...selection, keepRecentEvents: 0 })?.coveredThroughEventId, ancestry[2]!.id);
    assert.equal(checkpoint.coveredThroughEventId, ancestry[2]!.id);
    assert.ok(model.capturedCalls.every(call => call.role === "main"));
  });
});

function overflow(): never {
  throw Object.assign(new Error("Request too large"), { status: 413 });
}

function summary(text: string) {
  return assistantText(JSON.stringify({ summary: text, activeConstraints: [], openQuestions: [] }));
}

describe("Compaction pressure and bounded overflow recovery", () => {
  it("paces successful Majors when a protected prefix stays above hardLimit for 125 rounds", async () => {
    let steps = 0;
    const { harness, mainBranch, privateSurface, model } = makeFixture({
      softLimitTokens: 300, hardReserveTokens: 200, keepRecentTokens: 0, maxTurns: 140, autoCompactOnIdle: false,
      handler: input => {
        if (input.role === "compact") return summary("Earlier checks passed");
        return ++steps < 125
          ? assistantToolCalls([{ id: "ls_" + steps, name: "ls", arguments: {} }])
          : assistantText("finished");
      },
    });
    const commits: number[] = [];
    harness.onEvent(event => {
      if (event.type === "checkpoint_committed") commits.push(steps);
    });
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "protected task ".repeat(250) });
    assert.equal(steps, 125);
    assert.ok((harness.project(mainBranch.id).frozenTokens ?? 0) >= 500);
    assert.ok(commits.length > 1 && commits.length <= 10, "commit rounds: " + commits.join(", "));
    assert.equal(model.capturedCalls.filter(call => call.role === "compact").length, commits.length);
  });

  it("counts only the branch's own turns and permits idle compaction as soon as backoff expires", async () => {
    const { harness, store, mainBranch, privateSurface } = makeFixture({
      softLimitTokens: 100, hardReserveTokens: 50, keepRecentTokens: 0,
      handler: input => input.role === "compact" ? summary("Progress so far") : assistantText("detail ".repeat(100)),
    });
    const modes: string[] = [];
    harness.onEvent(event => {
      if (event.type === "compaction_started" && event.branchId === mainBranch.id) modes.push(event.mode);
    });
    // No cut on the first turn: two local completions must pass before retry.
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "initial" });
    const child = harness.fork(harness.anchor(mainBranch.id).id, { goal: "child work" });
    await harness.runBranch(child.id);
    assert.equal(store.getBranch(mainBranch.id)!.budgetUsed.turns, 2);
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "follow up" });
    await harness.waitForBackgroundWork();
    assert.deepEqual(modes, ["async"]);
    assert.ok(store.getBranch(mainBranch.id)!.activeCheckpointEventId);
  });

  it("re-folds a large frozen prefix in place when only an unanswered user follows it", async () => {
    const { harness, store, identity, mainBranch, privateSurface, model } = makeFixture({
      softLimitTokens: 20_000, autoCompactOnIdle: false,
    });
    model.enqueue(assistantText("verbose ".repeat(1_000)), assistantText("second ".repeat(200)),
      assistantText(JSON.stringify({
        summary: "Partial", activeConstraints: [], openQuestions: [],
        folds: [{ fromTurn: 3, toTurn: 3, summary: "Second turn" }],
      })));
    for (const text of ["initial", "next"]) await harness.submitUserMessage({ surfaceId: privateSurface.id, text });
    const first = await harness.compact(mainBranch.id, { keepRecentEvents: 0 });
    const before = harness.project(mainBranch.id);
    store.updateIdentityConfig(identity.id, {
      ...identity.config, compaction: { softLimitTokens: 500, hardReserveTokens: 100, keepRecentTokens: 0 },
    });
    assert.ok((before.frozenTokens ?? 0) > 600);
    model.enqueue(summary("History consolidated"), assistantText("done"));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "unanswered" });
    const active = store.getEvent(store.getBranch(mainBranch.id)!.activeCheckpointEventId!)!.payload as CheckpointEventPayload;
    assert.equal(active.epochNo, 2);
    assert.equal(active.coveredThroughEventId, (first.payload as CheckpointEventPayload).coveredThroughEventId);
    assert.equal(active.view?.baseCheckpointEventId, null);
    assert.equal(store.getEvent(active.inputHeadEventId)!.kind, "user");
    const dispatch = model.capturedCalls.at(-1)!.projected;
    assert.ok(dispatch.tokenEstimate < before.tokenEstimate);
    assert.match(JSON.stringify(dispatch.context.messages), /History consolidated.*unanswered/);
  });

  it("does not erase history or bypass backoff on a validation failure above 90% of the window", async () => {
    const { harness, mainBranch, privateSurface, model, store } = makeFixture({
      softLimitTokens: 10_000, autoCompactOnIdle: false,
    });
    Object.assign(model, { getContextWindow: () => 4_000 });
    model.enqueue(assistantText("original ".repeat(2_000)), assistantText("not valid JSON"), assistantText("ok"), assistantText("ok"));
    for (const text of ["first", "next", "again"]) await harness.submitUserMessage({ surfaceId: privateSurface.id, text });
    assert.deepEqual(model.capturedCalls.map(call => call.role), ["main", "compact", "main", "main"]);
    assert.equal(store.getBranch(mainBranch.id)!.activeCheckpointEventId, null);
    assert.match(JSON.stringify(model.capturedCalls.at(-1)!.projected.context), /original original/);
  });

  it("recovers a proactive 413 with a trimmed emergency compact before foreground dispatch", async () => {
    const { harness, privateSurface, model } = makeFixture({
      softLimitTokens: 2_000, hardReserveTokens: 1_000, autoCompactOnIdle: false,
    });
    model.enqueue(assistantText("history ".repeat(2_000)), overflow, summary("Recovered proactively"), assistantText("done"));
    const task = "Task ".repeat(200) + "preserve the last clause";
    for (const text of [task, "current"]) await harness.submitUserMessage({ surfaceId: privateSurface.id, text });
    assert.deepEqual(model.capturedCalls.map(call => call.role), ["main", "compact", "compact", "main"]);
    const emergency = model.capturedCalls[2]!.projected;
    assert.ok(emergency.tokenEstimate < model.capturedCalls[1]!.projected.tokenEstimate);
    assert.match(String(emergency.context.messages.at(-1)!.content), /Optional "folds"/);
    const retry = JSON.stringify(model.capturedCalls.at(-1)!.projected.context);
    assert.match(retry, /Recovered proactively.*current/);
    assert.ok(retry.includes(task));
  });

  it("falls back deterministically when both proactive and trimmed compaction overflow", async () => {
    const { harness, privateSurface, model } = makeFixture({
      softLimitTokens: 2_000, hardReserveTokens: 1_000, autoCompactOnIdle: false,
    });
    model.enqueue(assistantText("history ".repeat(2_000)), overflow, overflow, assistantText("done"));
    for (const text of ["first", "current"]) await harness.submitUserMessage({ surfaceId: privateSurface.id, text });
    assert.deepEqual(model.capturedCalls.map(call => call.role), ["main", "compact", "compact", "main"]);
    const retry = model.capturedCalls.at(-1)!;
    assert.ok(retry.branch.activeCheckpointEventId);
    assert.match(JSON.stringify(retry.projected.context), /first.*context-window overflow.*current/);
  });

  it("honors cancellation during proactive 413 recovery without falling back or dispatching", async () => {
    const { harness, privateSurface, mainBranch, store, model } = makeFixture({
      softLimitTokens: 2_000, hardReserveTokens: 1_000, autoCompactOnIdle: false,
    });
    model.enqueue(assistantText("history ".repeat(2_000)), overflow, () => {
      harness.abortActiveTurn(mainBranch.id);
      return overflow();
    });
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "first" });
    const reply = await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "current" });
    assert.equal(reply.assistantEvent, null);
    assert.equal(store.getBranch(mainBranch.id)!.activeCheckpointEventId, null);
    assert.deepEqual(model.capturedCalls.map(call => call.role), ["main", "compact", "compact"]);
  });

  it("rebuilds deterministic overflow state from authorized replay, never from a T11-bypassed checkpoint", async () => {
    const { harness, store, mainBranch, privateSurface, model, identity } = makeFixture({ autoCompactBackground: false });
    const task = "First task ".repeat(150) + "EXACT END: <keep> & verify.";
    model.enqueue(assistantText("history ".repeat(1_000)), assistantText(JSON.stringify({
      summary: "REVOKED summary", activeConstraints: ["REVOKED constraint"], openQuestions: ["REVOKED question"],
      keyDecisions: ["REVOKED decision"], userIntentVerbatim: ["REVOKED intent"],
    })));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: task });
    const old = await harness.compact(mainBranch.id, { keepRecentEvents: 0 });
    store.revokeScopes(identity.id, ["path:private/**"]);
    assert.equal(harness.project(mainBranch.id).checkpointBypassedForTaint, true);
    model.enqueue(overflow, overflow, assistantText("recovered"));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "next request" });
    const payload = store.getEvent(store.getBranch(mainBranch.id)!.activeCheckpointEventId!)!.payload as CheckpointEventPayload;
    assert.equal(payload.epochNo, 2);
    assert.ok(!payload.derivedFromEventIds.includes(old.id));
    assert.deepEqual(payload.userIntentVerbatim, [task]);
    assert.doesNotMatch(JSON.stringify(payload), /REVOKED/);
    const retry = model.capturedCalls.at(-1)!.projected;
    assert.equal(retry.checkpointBypassedForTaint, false);
    assert.ok(retry.context.messages.some(message => message.content === task));
    assert.doesNotMatch(JSON.stringify(retry.context), /REVOKED/);
  });

  for (const failsAgain of [false, true]) {
    it("allows one strictly tighter emergency cut, then " + (failsAgain ? "stops" : "resumes"), async () => {
      const { harness, privateSurface, model } = makeFixture({ autoCompactBackground: false });
      model.enqueue(assistantText("first ".repeat(1_000)), assistantText("second ".repeat(1_000)),
        overflow, summary("First rescue"), overflow, summary("Tighter rescue"), failsAgain ? overflow : assistantText("done"));
      for (const text of ["one", "two"]) await harness.submitUserMessage({ surfaceId: privateSurface.id, text });
      const result = harness.submitUserMessage({ surfaceId: privateSurface.id, text: "pending" });
      if (failsAgain) await assert.rejects(result, /Request too large/);
      else assert.ok((await result).assistantEvent);
      const calls = model.capturedCalls.slice(2);
      assert.deepEqual(calls.map(call => call.role), ["main", "compact", "main", "compact", "main"]);
      assert.ok(calls[4]!.projected.tokenEstimate < calls[2]!.projected.tokenEstimate);
      assert.match(JSON.stringify(calls[4]!.projected.context), /Tighter rescue.*pending/);
    });
  }

  it("does not repeat an overflow recovery without a newer safe cut", async () => {
    const { harness, privateSurface, model } = makeFixture({ autoCompactBackground: false });
    model.enqueue(assistantText("first ".repeat(1_000)), overflow, summary("Recovered once"), overflow);
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "one" });
    await assert.rejects(harness.submitUserMessage({ surfaceId: privateSurface.id, text: "pending" }), /Request too large/);
    assert.deepEqual(model.capturedCalls.map(call => call.role), ["main", "main", "compact", "main"]);
  });
});
