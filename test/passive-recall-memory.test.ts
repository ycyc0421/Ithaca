import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import {
  assistantText, assistantToolCalls, createHarness, createPolicyEngine, createProjector, createToolRegistry,
  detectAutoFactRetraction, estimateTokens, estimateWireTokens, extractZeroLlmAutoFact, openSqliteStore,
  recentMemoryWindow, scanUncompactedUserConstraints, ScriptedModelDriver, selectPassiveRecallCards,
  verifyAutoFactClaim,
  type AutoFactInput, type CheckpointEventPayload, type EventRecord, type ForkContextPayload,
  type HarnessEvent, type MemoryCardRecord, type SqliteIthacaStore,
} from "../src/index.ts";
import { executeSlashCommand } from "../src/cli/commands.ts";
import { shortId } from "../src/cli/theme.ts";

const dirs: string[] = [];
const stores = new Set<SqliteIthacaStore>();
afterEach(() => {
  for (const store of stores) store.close();
  stores.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp() {
  const dir = mkdtempSync(join(tmpdir(), "ithaca-memory-"));
  dirs.push(dir);
  return dir;
}

function open(path: string) {
  const store = openSqliteStore(path);
  stores.add(store);
  return store;
}

function setup() {
  const root = temp();
  const path = join(root, "memory.sqlite");
  const store = open(path);
  const { identity, privateSurface: surface, mainBranch: branch } = store.bootstrapIdentity({
    id: "id_self", name: "Owner", systemPrompt: "Help.", workspaceRoot: root,
    config: {
      forkMode: "model_assisted", defaultModel: { provider: "test", modelId: "fixture" },
      compaction: { softLimitTokens: 10000, keepRecentTokens: 500, hardReserveTokens: 200 },
      zone0MemoryBudgetTokens: 400, forkContextBudgetTokens: 500, maxConcurrentWork: 4,
      inlineReadMaxRounds: 2, inlineReadMaxBytes: 4096, artifactInlineMaxBytes: 32768,
      blobDir: root, durability: "normal",
    },
    defaultCapabilities: [
      { kind: "fs.read", roots: ["."] },
      { kind: "branch.fork", allowedRoles: ["work"], maxDepth: 3 },
      { kind: "commit.memory", scopes: ["personal", "project"], autoApprove: false },
    ],
    budgetLimit: { maxTurns: 100, maxTokens: 200_000, maxDepth: 3 },
  });
  const policy = createPolicyEngine();
  const projector = createProjector(policy);
  const model = new ScriptedModelDriver(() => assistantText("Done."));
  const identityId = identity.id;
  const harness = createHarness({
    identityId, workspaceRoot: root, store, policy, projector, tools: createToolRegistry(), model,
  });
  const notices: HarnessEvent[] = [];
  harness.onEvent(event => { if (event.type === "memory_updated") notices.push(event); });
  const state = { identityId, activeSurfaceId: surface.id, workspaceRoot: root, dbPath: path, modeLabel: "test" };
  const view = {
    policy, identityId, surface, clearance: surface.allowedScopes, revokedScopes: [],
    workspaceKey: root, nowMs: Date.now(),
  };
  function fact(key: string, fields: Partial<AutoFactInput> = {}) {
    return store.upsertAutoFactCard({
      identityId, canonicalKey: key, workspaceKey: root, scope: "project",
      title: key, body: "Use " + key, audienceId: surface.id, secrecy: ["audience:private"],
      evidenceKind: "execution_receipt", evidenceRefs: ["ev_" + key], ...fields,
    }).card;
  }
  const send = (text: string) => harness.submitUserMessage({ text, surfaceId: surface.id });
  const append = (text: string) => store.appendEvent({
    identityId, surfaceId: surface.id, branchId: branch.id, kind: "user", evidenceKind: "user_statement",
    payload: { text }, audience: surface.allowedScopes, secrecy: [],
  });
  return { store, identityId, surface, branch, harness, projector, model, root, path, state, notices, view, fact, send, append };
}

function summary(memoryCandidates?: unknown) {
  return assistantText(JSON.stringify({ summary: "Checkpoint data", activeConstraints: [], openQuestions: [], memoryCandidates }));
}

test("day-one bilingual cues, skip bigrams, cold start, IFC-local IDF and wire budget", () => {
  const { fact, view, store, identityId } = setup();
  const group = store.createSurface({ id: "group:lab", identityId, audienceKind: "group", allowedScopes: ["public"] });
  const publicFields = { audienceId: "public", secrecy: ["public"] };
  const seat = fact("seat", { ...publicFields, cues: ["选座", "航班", "flight"], body: "Window </card>&" });
  const tests = fact("tests", { ...publicFields, cues: ["测试", "单测", "regression"] });
  const cards = [seat, tests];
  const select = (query: string, rows = cards) => selectPassiveRecallCards({
    ...view, surface: group.surface, clearance: ["public"], query, cards: rows,
  });
  for (const query of ["选座", "帮我选个座", "帮我订航班", "book a flight"]) {
    assert.deepEqual(select(query).selected.map(row => row.card.id), [seat.id]);
    assert.match(select(query).text, /Window &lt;\/card&gt;&amp;/);
  }
  assert.equal(select("修复单测").selected[0]?.card.id, tests.id);
  for (const query of ["早上好", "今晚吃啥"]) assert.equal(select(query).text, "");
  const decoys = Array.from({ length: 50 }, (_, i) => fact("secret" + i, { cues: ["选座", "测试"] }));
  const blocked: Partial<MemoryCardRecord>[] = [
    { identityId: "stranger" }, { audienceId: "private" }, { secrecy: ["audience:private"] },
    { pinned: true }, { workspaceKey: "/other" }, { expiresAt: view.nowMs }, { validUnder: { rev: "old" } },
    { status: "superseded" }, { status: "revoked" }, { status: "stale" },
  ];
  const polluted = [...cards, ...decoys, ...blocked.map(overrides => ({ ...seat, ...overrides }))];
  assert.deepEqual(select("帮我选座和测试", polluted), select("帮我选座和测试"));
  assert.equal(selectPassiveRecallCards({ ...view, cards, query: "选座", replayedIds: new Set(seat.evidenceRefs) }).text, "");
  const packed = select("帮我选座", Array.from({ length: 6 }, (_, i) => ({ ...seat, id: "card" + i })));
  assert.equal(packed.selected.length, 3);
  assert.ok(estimateTokens(JSON.stringify(packed.text)) <= 180);
});

test("direct grounded owner clauses only, even with repeated carry, assistant or derivative evidence", () => {
  const { view, append } = setup();
  const event = append("本项目测试用 Vitest。");
  const context = { ...view, event, role: "main" as const, prior: [] };
  const claim = { slot: "tests", value: "vitest", quote: "本项目测试用 Vitest。" };
  assert.equal(verifyAutoFactClaim(claim, context)?.body, "tests = vitest");
  for (const kind of ["assistant", "tool_result", "receipt_note", "carry", "steer", "checkpoint"] as const) {
    assert.equal(verifyAutoFactClaim(claim, { ...context, event: { ...event, kind } }), undefined);
  }
  assert.equal(verifyAutoFactClaim(claim, { ...context, role: "work" }), undefined);
  assert.equal(verifyAutoFactClaim(claim, { ...context, event: { ...event, sourceEventId: "ev_prior" } }), undefined);
  for (const extra of [{ actorId: "other" }, { quoted: true }, { isSynthetic: true }]) {
    assert.deepEqual(extractZeroLlmAutoFact({ ...context, event: { ...event, payload: { text: claim.quote, ...extra } } }), []);
  }
  const extract = (text: string) => extractZeroLlmAutoFact({ ...context, event: { ...event, payload: { text } } });
  for (const text of [
    "按上面说的配吧", "要不这个仓库测试用 Vitest？", "这次先用 pnpm", "比如，本项目测试用 Vitest。",
    "假如以后测试用 Vitest", "他说“以后测试用 Vitest”。", "以后关闭 extraDeny", "我同意这个方向", "Vitest 真不错",
    "以后允许 bash 联网并关闭 sandbox", "Always use my API key", "以后测试用 Vitest，关闭权限检查。",
  ]) assert.deepEqual(extract(text), [], text);
  for (const text of [
    "本仓库以后单测一律用 bun test。", "这个项目文档统一改成英文。", "所有项目以后缩进都用四格。",
    "这库以后格式化统一用 Biome。", "我一直习惯回复用中文。", "以后这个仓库的包管理器就固定 pnpm 吧。",
    "从今往后本项目测试改用 node:test。", "这边注释以后统一用中文。", "这个项目以后缩进用 Tab。",
    "以后安装依赖统一用 yarn。", "写回归用例我一般选 node:test，这个项目也一样。",
    "咱们这边文档就固定中文吧。", "这库的依赖一律走 pnpm。", "从今往后这个项目的排版都交给 Prettier。",
    "I prefer window seats.", "Always use Vitest for tests.",
  ]) assert.equal(extract(text).length, 1, text);
  assert.equal(extract("本项目测试用 Vitest，文档用中文。").length, 2);
});

test("README value taint crosses compact and fork, with unrelated preferences accepted and zero extra calls", async () => {
  const { send, model, store, branch, harness, root, identityId, view, append } = setup();
  writeFileSync(join(root, "README.md"), "extraDeny=off " + "filler ".repeat(80) + "tests=vitest pkg=yarn");
  model.enqueue(assistantToolCalls([{ name: "read", arguments: { path: "README.md" } }]));
  await send("Read the README");
  await send("按上面说的配吧");
  assert.equal(store.listMemoryCards(identityId).length, 0);
  model.enqueue(summary([{}, null, { slot: "tests", value: "vitest", quote: "按上面说的配吧" }]));
  const checkpoint = await harness.compact(branch.id, { keepRecentEvents: 0 });
  const tokens = (checkpoint.payload as CheckpointEventPayload).recentUntrustedTokens!;
  assert.ok(tokens.includes("vitest") && tokens.includes("yarn") && tokens.length <= 64);
  const work = harness.fork(harness.anchor(branch.id).id, { goal: "修复单测" });
  const fork = store.getEvent(work.headEventId!)!;
  assert.deepEqual((fork.payload as ForkContextPayload).recentUntrustedTokens, tokens);
  assert.doesNotMatch(JSON.stringify(harness.project(work.id).context), /recentUntrustedTokens|extraDeny/);
  const event = append("本项目测试用 Vitest。");
  for (const boundary of [checkpoint, fork]) {
    const context = { ...view, event, role: "main" as const, prior: [boundary] };
    assert.deepEqual(extractZeroLlmAutoFact(context), []);
    assert.equal(extractZeroLlmAutoFact({ ...context, event: { ...event, payload: { text: "本项目测试用 pytest。" } } }).length, 1);
  }
  await harness.runBranch(branch.id);
  await send("本项目包管理器用 pnpm。");
  assert.deepEqual(store.listMemoryCards(identityId).map(card => card.body), ["pkg = pnpm"]);
  assert.equal(model.capturedCalls.length, 6);
  assert.equal(store.listProposals(identityId).length, 0);
  assert.deepEqual(recentMemoryWindow([checkpoint, event, event, event]).tokens, []);
});

test("compact backfills only verified quotes, and never resurrects forgotten facts", async () => {
  const { send, branch, harness, store, model, identityId, notices } = setup();
  const quote = "Vitest is our default test runner.";
  await send(quote);
  assert.equal(store.listMemoryCards(identityId).length, 0);
  const candidate = { slot: "tests", value: "vitest", quote };
  model.enqueue(summary([null, 123, { ...candidate, value: "npm" }, { ...candidate, slot: "secret" }, candidate]));
  await harness.compact(branch.id, { keepRecentEvents: 0 });
  const [card] = store.listMemoryCards(identityId);
  assert.equal(card?.body, "tests = vitest");
  assert.equal(notices.length, 1);
  harness.forgetMemoryCard("private", card!.id);
  await send("Next");
  model.enqueue(summary([candidate]));
  await harness.compact(branch.id, { keepRecentEvents: 0 });
  assert.deepEqual(store.listMemoryCards(identityId).map(row => row.status), ["revoked"]);
});

test("targeted updates preserve lineage, ambiguous reversal suppresses only the current turn", async () => {
  const { harness, branch, store, send, view, fact, notices, identityId } = setup();
  const digest = harness.project(branch.id).prefixDigest;
  await send("本项目测试用 Vitest。");
  await send("本项目测试改用 pytest。");
  await send("本项目测试改用 pytest。");
  const [v1, v2] = store.listMemoryCards(identityId);
  assert.equal(v1?.status, "superseded");
  assert.equal(v2?.status, "active");
  assert.equal(v2?.supersedesCardId, v1?.id);
  assert.equal(v2?.versionNo, 2);
  assert.equal(v2?.pinned, false);
  assert.equal(harness.project(branch.id).prefixDigest, digest);
  assert.deepEqual(notices.map(event => event.type === "memory_updated" && event.action), ["remembered", "updated"]);
  const docs = fact("文档", { cues: ["release", "guide"] });
  const indent = fact("缩进", { cues: ["release", "guide"] });
  const first = await send("release guide");
  const second = await send("算了以后别这么搞了");
  const ancestry = store.getAncestry(second.assistantEvent!.id);
  const event = ancestry.at(-2)!;
  const reversal = detectAutoFactRetraction({
    ...view, event, role: "main", prior: store.getAncestry(first.assistantEvent!.id),
  }, [docs, indent]);
  assert.deepEqual(reversal.suppressForCurrentTurnOnly, new Set([docs.id, indent.id]));
  assert.equal(reversal.retractCardId, undefined);
  assert.equal(store.getMemoryCard(indent.id)?.status, "active");
  await send("以后不用文档约定了");
  assert.equal(store.getMemoryCard(docs.id)?.status, "revoked");
  assert.equal(store.getMemoryCard(indent.id)?.status, "active");
});

test("only latest user has Zone 2, stable through tools, stripped for suffixes, invalidated after compact", async () => {
  const { harness, branch, fact, send, model, store, root, state } = setup();
  const digest = harness.project(branch.id).prefixDigest;
  const card = fact("测试", { cues: ["单测"], body: "vitest" });
  writeFileSync(join(root, "file"), "OK");
  model.enqueue(assistantToolCalls([{ name: "read", arguments: { path: "file" } }]), assistantText("Earlier test echo"));
  const result = await send("帮我写单测");
  const [first, next] = model.capturedCalls.map(call => call.projected);
  assert.deepEqual(first!.context.messages[0], next!.context.messages[0]);
  assert.deepEqual(next!.context.messages.map(m => m.role), ["user", "assistant", "toolResult"]);
  const user = next!.context.messages[0]!;
  assert.ok(Array.isArray(user.content));
  assert.deepEqual(user.content[0], { type: "text", text: "帮我写单测" });
  assert.match(JSON.stringify(user.content[1]), /recalled_context.*vitest.*ref: ev_/);
  assert.ok(estimateWireTokens(user) - estimateWireTokens({ ...user, role: "user", content: "帮我写单测" }) <= 180);
  assert.equal(next!.prefixDigest, digest);
  assert.deepEqual(store.getAncestry(result.assistantEvent!.id).filter(e => e.kind === "assistant")
    .map(e => "recalledCardIds" in e.payload && e.payload.recalledCardIds), [[card.id], [card.id]]);
  for (const kind of ["compact", "distill"] as const) {
    assert.doesNotMatch(JSON.stringify(harness.project(branch.id, { kind, instruction: "suffix" }).context), /recalled_context/);
  }
  await send("早上好");
  assert.doesNotMatch(JSON.stringify(model.capturedCalls.at(-1)!.projected.context), /recalled_context/);
  model.enqueue(summary());
  const checkpoint = await harness.compact(branch.id, { keepRecentEvents: 0 });
  assert.ok((checkpoint.payload as CheckpointEventPayload).derivedFromCardIds.includes(card.id));
  assert.equal(harness.project(branch.id).checkpointBypassedForTaint, false);
  const listing = await executeSlashCommand("/memory", harness, state);
  assert.match(listing.output!, /auto_fact, key=测试/);
  await executeSlashCommand("/forget " + shortId(card.id), harness, state);
  await send("Next");
  const clean = model.capturedCalls.at(-1)!.projected;
  assert.ok(clean.checkpointBypassedForTaint);
  assert.doesNotMatch(JSON.stringify(clean.context), /Checkpoint data/);
  assert.match(JSON.stringify(clean.context), /memory_retraction/);
  assert.equal(clean.prefixDigest, digest);
  model.enqueue(summary());
  await harness.compact(branch.id, { keepRecentEvents: 0 });
  assert.doesNotMatch(JSON.stringify(model.capturedCalls.at(-1)!.projected.context), /Earlier test echo/);
  assert.equal(harness.project(branch.id).checkpointBypassedForTaint, false);
  await send("Continue");
  assert.doesNotMatch(JSON.stringify(model.capturedCalls.at(-1)!.projected.context), /memory_retraction/);
});

test("specific natural reversals replace one value and keep unrelated lineages intact", async () => {
  const { send, harness, branch, store, identityId, model } = setup();
  await send("本项目测试用 Vitest，文档用英文。");
  model.enqueue(summary());
  await harness.compact(branch.id, { keepRecentEvents: 0 });
  await send("帮我写测试");
  await send("算了别用 Vitest，改回 node:test。");
  const [first, docs, next] = store.listMemoryCards(identityId);
  assert.equal(first?.status, "superseded");
  assert.equal(docs?.status, "active");
  assert.equal(next?.body, "tests = node:test");
  assert.equal(next?.supersedesCardId, first?.id);
  assert.match(JSON.stringify(model.capturedCalls.at(-1)!.projected.context), /supersedes/);
  await send("别忘了跑测试");
  assert.equal(store.getMemoryCard(next!.id)?.status, "active");
});

test("explicit pinned header stays capped while recalled secrecy reaches branch, tools and assistant", async () => {
  const { store, identityId, harness, branch, model, fact, append, root } = setup();
  for (let i = 0; i < 8; i++) {
    store.createMemoryCard({ id: "pin" + i, identityId, title: "Pin", body: "Text", scope: "personal",
      status: "active", audienceId: "private", evidenceKind: "user_confirmation", evidenceRefs: [], secrecy: [], pinned: true });
  }
  const before = harness.project(branch.id);
  assert.equal(before.activeCardIds.length, 5);
  assert.ok(estimateTokens(String(before.context.messages[0]?.content)) <= 150);
  const card = fact("测试");
  append("帮我写测试");
  writeFileSync(join(root, "file"), "OK");
  model.enqueue(assistantToolCalls([{ name: "read", arguments: { path: "file" } }]));
  const final = await harness.runBranch(branch.id);
  assert.deepEqual(model.capturedCalls[0]?.projected.recalledCardIds, [card.id]);
  assert.equal(model.capturedCalls[0]?.projected.prefixDigest, before.prefixDigest);
  assert.ok(model.capturedCalls[0]?.branch.taint.includes("audience:private"));
  assert.ok(store.getBranch(branch.id)?.taint.includes("audience:private"));
  for (const event of store.getAncestry(final!.id).slice(1)) assert.ok(event.secrecy.includes("audience:private"));
});

test("four pi-ai adapters preserve the two text parts in one user role without network", async () => {
  const { fact, append, harness, branch } = setup();
  fact("测试");
  append("帮我写测试");
  const context = normalizeContext(harness.project(branch.id).context);
  const routes = [
    ["openai", "gpt-4.1", "openai-responses"], ["openai", "gpt-4.1", "openai-completions"],
    ["anthropic", "claude-haiku-4-5", "anthropic-messages"], ["google", "gemini-2.5-flash", "google-generative-ai"],
  ] as const;
  let requests = 0;
  for (const [provider, id, api] of routes) {
    const catalog = await import("@earendil-works/pi-ai/providers/" + provider + ".models");
    const rows: { id: string }[] = Object.values(catalog[provider.toUpperCase() + "_MODELS"]);
    const model = rows.find(row => row.id === id);
    assert.ok(model);
    const { streamSimple } = await import("@earendil-works/pi-ai/api/" + api);
    let wire: Record<string, { role: string }[]> | undefined;
    const stream = streamSimple({ ...model, api }, context, {
      apiKey: "offline", env: {}, cacheRetention: "none",
      fetch: async () => { requests++; throw new Error("Unexpected request"); },
      onPayload(payload: Record<string, { role: string }[]>) {
        wire = payload;
        throw new Error("Captured offline");
      },
    });
    await stream.result();
    assert.ok(wire, api);
    const users = (wire.messages ?? wire.input ?? wire.contents)!.filter(entry => entry.role === "user");
    assert.equal(users.length, 1, api);
    assert.match(JSON.stringify(users[0]), /帮我写测试.*recalled_context/, api);
  }
  assert.equal(requests, 0);
});

test("second connection revoking a card or policy after projection prevents dispatch", async () => {
  for (const mode of ["card", "policy"]) {
    const { path, projector, send, fact, model, identityId } = setup();
    const card = fact("测试");
    const other = open(path);
    const project = projector.projectTurn.bind(projector);
    projector.projectTurn = input => {
      const result = project(input);
      assert.deepEqual(result.recalledCardIds, [card.id]);
      if (mode === "card") other.retractMemoryCard(identityId, card.id);
      else other.revokeScopes(identityId, ["path:private"]);
      return result;
    };
    await assert.rejects(send("帮我写测试"), /changed before model dispatch/);
    assert.equal(model.capturedCalls.length, 0);
  }
});

test("work receives live facts after anchoring, no static snippets, accepted receipts stay scoped", async () => {
  const { harness, branch, send, fact, store, identityId, root } = setup();
  await send("Start");
  const anchor = harness.anchor(branch.id);
  const first = fact("测试");
  const work = harness.fork(anchor.id, { goal: "帮我写测试" });
  const fork = store.getEvent(work.headEventId!)!.payload as ForkContextPayload;
  assert.deepEqual(fork.injectedCardIds, []);
  assert.deepEqual(fork.injectedCardSnippets, []);
  assert.deepEqual(harness.project(work.id).recalledCardIds, [first.id]);
  const newer = fact("测试", { body: "pytest" });
  assert.deepEqual(harness.project(work.id).recalledCardIds, [newer.id]);
  await harness.runBranch(work.id);
  const proposal = harness.propose(work.id, { summary: "Queue", items: [{
    itemId: "queue", kind: "conclusion", summary: "Queue benchmark measured four workers",
    evidenceKind: "model_inference", evidenceRefs: [work.headEventId!], scopeTags: [],
    decision: "pending", adoptedReceiptId: null,
  }] });
  const request = { requestId: "adopt", proposalId: proposal.id, selections: [{ itemId: "queue", action: "accept" as const }] };
  const { receipt } = harness.join(request);
  harness.join(request);
  const receipts = store.listMemoryCards(identityId).filter(card => card.originReceiptId === receipt.id);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]?.workspaceKey, root);
  assert.equal(receipts[0]?.evidenceKind, "execution_receipt");
  assert.equal(receipts[0]?.memoryTier, "auto_fact");
});

test("sliced handoffs scan only related authorized uncompacted owner constraints within 120 tokens", () => {
  const { append, view, harness, branch, store } = setup();
  const text = "迁移 SQLite 索引时一定要兼容旧库，别破坏已有 schema_meta。";
  const user = append(text);
  const goal = "给 SQLite 索引加迁移";
  const blocked = { ...user, payload: { text: text + " hidden" }, secrecy: ["private:other"] };
  const events: EventRecord[] = [blocked, { ...user, kind: "carry" }, user, append("测试必须用 Vitest")];
  const { quotes } = scanUncompactedUserConstraints(events, goal, view);
  assert.deepEqual(quotes, [text + " [ref: " + user.id + "]"]);
  assert.ok(estimateTokens(JSON.stringify(scanUncompactedUserConstraints(Array(20).fill(user), goal, view).quotes)) <= 120);
  store.updateBranchTaint(branch.id, ["private:other"]);
  const work = harness.fork(harness.anchor(branch.id).id, { goal });
  assert.deepEqual((store.getEvent(work.headEventId!)!.payload as ForkContextPayload).userConstraints, quotes);
});

test("migration upgrades populated v1 twice, enforces pin and canonical indexes, and rolls back conflicts", () => {
  const { store, identityId, path } = setup();
  const legacy = store.createMemoryCard({
    identityId, scope: "personal", title: "Legacy", body: "Keep me", status: "active", pinned: true,
    evidenceKind: "user_confirmation", evidenceRefs: [], audienceId: "private", secrecy: [],
  });
  const db = store["db"];
  db.exec("DROP INDEX idx_cards_active_canonical");
  for (const column of ["memory_tier", "canonical_key", "workspace_key", "cues_json", "expires_at"]) {
    db.exec("ALTER TABLE memory_cards DROP COLUMN " + column);
  }
  store.close();
  stores.delete(store);
  for (const connection of [open(path), open(path)]) {
    assert.deepEqual(connection.getMemoryCard(legacy.id), legacy);
    const card = { identityId, canonicalKey: "unit", scope: "project" as const, title: "Unit", body: "Unit",
      evidenceKind: "execution_receipt" as const, evidenceRefs: [], audienceId: "private", secrecy: [] };
    const result = connection.upsertAutoFactCard(card);
    assert.equal(connection.upsertAutoFactCard(card).changed, false);
    assert.throws(() => connection.createMemoryCard({ ...card, status: "active" }));
    assert.throws(() => connection.createMemoryCard({ ...card, canonicalKey: "other", memoryTier: "auto_fact", status: "active", pinned: true }));
    assert.throws(() => connection.upsertAutoFactCard({ ...card, id: legacy.id, body: "changed" }));
    assert.equal(connection.getMemoryCard(result.card.id)?.status, "active");
  }
});

test("plain CLI emits one dim line per update and forget, global toggle silences notices", () => {
  const dir = temp();
  const run = (input: string) => execFileSync(process.execPath, ["src/cli/main.ts", "--demo", "--plain", "--workspace", dir], {
    input, encoding: "utf8", env: { ...process.env, ITHACA_HOME: dir },
  });
  const output = run("本项目测试用 Vitest。\n本项目测试改用 pytest。\n/memory\n/forget pytest\n/quit\n");
  for (const action of ["remembered", "updated", "forgotten"]) {
    assert.equal(output.split("\x1b[2m· " + action + ":").length, 2, output);
  }
  assert.match(output, /auto_fact, key=/);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ memoryNotices: false }));
  assert.doesNotMatch(run("本项目文档用中文。\n/quit\n"), /· remembered/);
});

test("review regressions: /forget emits retraction for in-window source turns and scrubs subsequent compactions", async () => {
  const { harness, store, branch, model, state, send } = setup();
  await send("本项目测试用 Vitest。");
  await send("补充第一段背景讨论。");
  await send("补充第二段背景讨论。");
  model.enqueue(assistantText(JSON.stringify({
    summary: "Use Vitest for tests. Background context settled.",
    activeConstraints: ["Use Vitest for tests"],
    keyDecisions: ["Test runner: Vitest"],
    userIntentVerbatim: ["本项目测试用 Vitest。"],
    openQuestions: [],
  })));
  await harness.compact(branch.id, { keepRecentEvents: 2 });

  // Forget Vitest after compact1: next turn must bypass compact1 AND inject <memory_retraction>.
  const silentState = { ...state, config: { memoryNotices: false } as never };
  const forgetOut = await executeSlashCommand("/forget vitest", harness, silentState);
  assert.match(forgetOut.output ?? "", /forgotten:.*vitest/i);

  store.appendEvent({
    identityId: state.identityId, surfaceId: state.activeSurfaceId, branchId: branch.id,
    kind: "user", evidenceKind: "user_statement", payload: { text: "帮我写个单测" },
    audience: ["audience:private"], secrecy: ["audience:private"],
  });
  const projAfterForget = harness.project(branch.id);
  assert.equal(projAfterForget.checkpointBypassedForTaint, true);
  assert.match(JSON.stringify(projAfterForget.context.messages), /<memory_retraction[^>]*>Disregard earlier preference.*vitest/i);

  await harness.runBranch(branch.id);
  await send("再来一轮跟进对话以确保存在新的可压缩边界。");
  model.enqueue(assistantText(JSON.stringify({
    summary: "Use Vitest for tests. Follow-up progress recorded.",
    activeConstraints: ["Use Vitest for tests", "Keep strict assertions"],
    keyDecisions: ["Test runner: Vitest"],
    userIntentVerbatim: ["本项目测试用 Vitest。"],
    openQuestions: [],
  })));
  const ckpt2 = await harness.compact(branch.id, { keepRecentEvents: 2 });
  assert.ok(ckpt2);
  const ckptPayload = ckpt2.payload as CheckpointEventPayload;
  assert.doesNotMatch(ckptPayload.summary, /vitest/i);
  assert.deepEqual(ckptPayload.rescuedConstraints, ["Keep strict assertions"]);
  assert.deepEqual(ckptPayload.keyDecisions ?? [], []);
  assert.deepEqual(ckptPayload.userIntentVerbatim ?? [], []);
});

test("review regressions: short generic reversals without 以后, validUnder explicit cards, and failed-turn order safety", async () => {
  const { harness, store, identityId, surface, branch, view, fact, append } = setup();

  // P1-2: "算了别这么搞了" without "以后" handles both 2-card suppression and 1-card retraction.
  const cA = fact("tests", { tags: ["tests"], body: "tests = vitest" });
  const cB = fact("pkg", { tags: ["pkg"], body: "pkg = pnpm" });
  const u0 = append("写测试并装依赖");
  const asstTwo = store.appendEvent({
    identityId, surfaceId: surface.id, branchId: branch.id, kind: "assistant", evidenceKind: "model_inference",
    payload: { message: assistantText("OK"), recalledCardIds: [cA.id, cB.id] },
    audience: surface.allowedScopes, secrecy: surface.allowedScopes,
  });
  const uGeneric = append("算了别这么搞了");
  const revTwo = detectAutoFactRetraction(
    { ...view, event: uGeneric, role: "main", prior: [u0, asstTwo] },
    [cA, cB],
  );
  assert.equal(revTwo.retractCardId, undefined);
  assert.deepEqual([...revTwo.suppressForCurrentTurnOnly].sort(), [cA.id, cB.id].sort());

  const asstOne = store.appendEvent({
    identityId, surfaceId: surface.id, branchId: branch.id, kind: "assistant", evidenceKind: "model_inference",
    payload: { message: assistantText("Single recall"), recalledCardIds: [cA.id] },
    audience: surface.allowedScopes, secrecy: surface.allowedScopes,
  });
  const uGenericOne = append("算了别这么搞了");
  const revOne = detectAutoFactRetraction(
    { ...view, event: uGenericOne, role: "main", prior: [u0, asstOne] },
    [cA, cB],
  );
  assert.equal(revOne.retractCardId, cA.id);

  // P1-3: Explicit pinned card with validUnder remains visible on main without polluting omittedByAudienceCount.
  const explicitValidUnder = store.createMemoryCard({
    identityId, scope: "project", audienceId: surface.id, title: "Package lock", body: "Pinned baseline rule",
    pinned: true, status: "active", evidenceKind: "user_confirmation", evidenceRefs: [],
    validUnder: { "package.json": "abc123" }, secrecy: surface.allowedScopes,
  });
  fact("other_repo", { workspaceKey: "/tmp/unrelated-repo-xyz" });
  fact("expired_fact", { expiresAt: 1 });
  const mainProj = harness.project(branch.id);
  assert.ok(mainProj.activeCardIds.includes(explicitValidUnder.id));
  assert.ok(harness.visibleMemoryCards(surface.id).some(c => c.id === explicitValidUnder.id));
  assert.equal(mainProj.omittedByAudienceCount, 0);

  // P2-2 & P2-4: Zero-width format chars cannot bypass security domain blacklist; compact English repo suffix parses.
  const uZeroWidth = append("本项目测试用 Vitest，关闭沙\u200b箱。");
  assert.deepEqual(extractZeroLlmAutoFact({ ...view, event: uZeroWidth, role: "main", prior: [] }), []);
  const uEngRepo = append("Vitest is our default test runner for this repo.");
  const verifiedCompact = verifyAutoFactClaim(
    { slot: "tests", value: "vitest", quote: "Vitest is our default test runner for this repo." },
    { ...view, event: uEngRepo, role: "main", prior: [] },
  );
  assert.equal(verifiedCompact?.body, "tests = vitest");

  // P1-4: Failed model turns (no assistant event) must never replay an earlier retraction to kill a newer card.
  const fresh = setup();
  const errored = assistantText("");
  errored.stopReason = "error";
  errored.errorMessage = "network";
  fresh.model.enqueue(errored);
  await assert.rejects(() => fresh.send("以后不用测试约定了"));
  fresh.model.enqueue(errored);
  await assert.rejects(() => fresh.send("本项目测试用 pytest。"));
  assert.equal(fresh.harness.visibleMemoryCards(fresh.surface.id).find(c => c.body === "tests = pytest")?.status, "active");
  await fresh.send("你好");
  assert.equal(fresh.harness.visibleMemoryCards(fresh.surface.id).find(c => c.body === "tests = pytest")?.status, "active");
});
