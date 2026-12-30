import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  assistantText, assistantToolCalls, createToolRegistry, createWorkspaceView, openSqliteStore,
  type MemoryCardRecord,
} from "../src/index.ts";
import { startDaemon, type DaemonOptions } from "../src/server/daemon.ts";
import { readDiscovery } from "../src/server/discovery.ts";
import type { DeskSummary } from "../src/server/views.ts";
import { CompactionFixtureDriver } from "./compaction-fixtures.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function sandbox() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ithaca-desks-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const folders = ["home", "repoA", "repoB", "dist"].map(name => join(dir, name));
  for (const folder of folders) mkdirSync(folder);
  return { dir, homeDir: folders[0]!, a: folders[1]!, b: folders[2]!, uiDistDir: folders[3]! };
}

type Daemon = Awaited<ReturnType<typeof startDaemon>>;
type Snapshot = ReturnType<Daemon["service"]["snapshot"]>;

async function fixture(options: DaemonOptions = {}, dirs = sandbox()) {
  const model = new CompactionFixtureDriver(() => assistantText("ack"));
  const settings = { homeDir: dirs.homeDir, uiDistDir: dirs.uiDistDir, port: 0, demo: true, model, ...options };
  const daemon = await startDaemon(settings);
  cleanup.push(() => daemon.close());
  const { url, service, info } = daemon;
  const headers = { Authorization: "Bearer " + info.token, "Content-Type": "application/json" };
  async function api<T>(path: string, body?: unknown, status = 200, method = body === undefined ? "GET" : "POST") {
    const response = await fetch(url + "/api" + path, {
      method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(4000),
    });
    const text = await response.text();
    assert.equal(response.status, status, path + " " + text);
    return JSON.parse(text) as T;
  }
  async function create(input: object) {
    const { desk } = await api<{ desk: DeskSummary }>("/desks", input);
    return desk;
  }
  const snapshot = (id: string) => api<Snapshot>("/desks/" + id + "/snapshot");
  const send = (id: string, text: string, clientMessageId = text) =>
    api("/desks/" + id + "/messages", { text, clientMessageId }, 202);
  const stream = (id: string) => subscribe(daemon, id);
  const study = service.defaultDeskId;
  return { ...dirs, daemon, service, info, model, headers, api, create, snapshot, send, stream, study, settings };
}

interface Frame {
  seq: number;
  timestamp: number;
  deskId: string;
  event: { type: string; originDeskId?: string; surfaceId?: string; delta?: string; isForeground?: boolean; autoJoin?: boolean };
}

async function subscribe(daemon: Daemon, deskId: string) {
  const controller = new AbortController();
  const response = await fetch(daemon.url + "/api/events?deskId=" + encodeURIComponent(deskId), {
    headers: { Authorization: "Bearer " + daemon.info.token }, signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type")!, /text\/event-stream/);
  const reader = response.body!.getReader();
  const frames: Frame[] = [];
  const done = (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    while (!controller.signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done) return;
      pending += decoder.decode(chunk.value, { stream: true });
      const parts = pending.split("\n\n");
      pending = parts.pop()!;
      for (const frame of parts) {
        if (frame.startsWith("data: ")) frames.push(JSON.parse(frame.slice(6)));
      }
    }
  })().catch(error => {
    if (!controller.signal.aborted) throw error;
  });
  cleanup.push(async () => {
    controller.abort();
    await done;
  });
  async function waitFor(type: string) {
    const deadline = Date.now() + 3000;
    while (!frames.some(frame => frame.event.type === type)) {
      if (Date.now() > deadline) assert.fail("Missing " + type + " in " + JSON.stringify(frames));
      await delay(10);
    }
  }
  return { frames, waitFor };
}

function suspendRead() {
  const gate = Promise.withResolvers<void>();
  const hooks = { beforeTool: async () => {
    await gate.promise;
    return { kind: "allow" as const };
  } };
  return { hooks, resume: () => gate.resolve() };
}

test("a workspace reuses only the requested group and rejects relative roots and invalid config", async () => {
  const { a, b, api, create } = await fixture();
  const group = { audienceKind: "group", workspaceRoot: a };
  const alpha = await create({ ...group, surfaceId: "group:alpha" });
  const beta = await create({ ...group, surfaceId: "group:beta" });
  assert.equal(alpha.id, "group:alpha");
  assert.equal(beta.id, "group:beta");
  assert.equal((await create({ ...group, surfaceId: beta.id })).id, beta.id);
  assert.ok(![alpha.id, beta.id].includes((await create(group)).id));
  const invalid = await api<{ error: { code: string } }>("/desks", { workspaceRoot: "." }, 400);
  assert.equal(invalid.error.code, "INVALID_PATH");
  const browse = await api<{ homePath: string }>("/fs/browse?path=" + encodeURIComponent(a));
  assert.equal(browse.homePath, realpathSync(homedir()));
  mkdirSync(join(b, ".ithaca"));
  writeFileSync(join(b, ".ithaca/config.json"), "{");
  await api("/desks", { workspaceRoot: b }, 400);
});

test("steer delivers to a suspended foreground at the next boundary, and cancel remains work-only", async () => {
  const { hooks, resume } = suspendRead();
  const { service, model, a, create, send, stream, api } = await fixture({ hooks });
  cleanup.push(resume);
  const desk = await create({ workspaceRoot: a });
  const client = await stream(desk.id);
  const branchId = desk.foregroundBranchId!;
  const path = "/work/" + branchId;
  const body = { deskId: desk.id, text: "focus on the last line" };
  await api(path + "/steer", body, 409);
  writeFileSync(join(a, "file"), "line");
  model.enqueue(assistantToolCalls([{ name: "read", arguments: { path: "file" } }]));
  await send(desk.id, "read file");
  await client.waitFor("tool_started");
  assert.equal(service.store.getBranch(branchId)?.runStatus, "suspended");
  await api(path + "/cancel", {}, 409);
  const { inboxItemId } = await api<{ inboxItemId: string }>(path + "/steer", body);
  assert.equal(service.store.listQueuedInbox(branchId)[0]?.id, inboxItemId);
  resume();
  await client.waitFor("assistant_message");
  assert.match(JSON.stringify(model.capturedCalls.at(-1)?.projected.context), /focus on the last line/);
  assert.deepEqual(service.store.listQueuedInbox(branchId), []);
});

test("a suspended A stays on its own foreground while B chats, with per-repo grants and budgets", async () => {
  const dirs = sandbox();
  mkdirSync(join(dirs.a, ".ithaca"));
  writeFileSync(join(dirs.a, ".ithaca/config.json"), JSON.stringify({
    extraDeny: ["private.txt"], budgetLimit: { maxTurns: 2 }, systemPrompt: "repo prompt",
    compaction: { softLimitTokens: 25000 },
  }));
  const { hooks, resume } = suspendRead();
  const { service, model, create, send, snapshot, api } = await fixture({ hooks }, dirs);
  cleanup.push(resume);
  const a = await create({ workspaceRoot: dirs.a });
  const b = await create({ workspaceRoot: dirs.b });
  assert.equal((await create({ workspaceRoot: dirs.a })).id, a.id);
  assert.notEqual((await create({ workspaceRoot: dirs.a, reuseExistingForWorkspace: false })).id, a.id);
  assert.equal((await snapshot(a.id)).context.softLimitTokens, 25000);
  assert.equal((await snapshot(b.id)).context.softLimitTokens, 112_000);
  const identity = service.store.getIdentity("id_self")!;
  assert.doesNotMatch(JSON.stringify(identity.defaultCapabilities), /private.txt/);
  assert.doesNotMatch(identity.systemPrompt, /repo prompt/);
  assert.equal(identity.budgetLimit.maxTurns, 300);
  assert.match(JSON.stringify(service.store.getBranch(a.foregroundBranchId!)?.capabilities), /private.txt/);
  assert.doesNotMatch(JSON.stringify(service.store.getBranch(b.foregroundBranchId!)?.capabilities), /private.txt/);
  writeFileSync(join(dirs.a, "a.txt"), "only A");
  model.enqueue(assistantToolCalls([{ name: "read", arguments: { path: "a.txt" } }]));
  const accepted = await send(a.id, "read a");
  assert.equal((await snapshot(a.id)).desk.foregroundStatus, "suspended");
  assert.deepEqual(await send(b.id, "read a"), accepted);
  assert.deepEqual((await snapshot(b.id)).timeline, []);
  await send(b.id, "chat in B");
  const current = await snapshot(a.id);
  assert.equal(current.activeToolLabel, "read");
  assert.equal(current.desk.foregroundBranchId, a.foregroundBranchId);
  assert.equal(current.desk.foregroundStatus, "suspended");
  assert.equal(current.workJobs.length, 0);
  const other = await snapshot(b.id);
  assert.equal(other.desk.foregroundBranchId, b.foregroundBranchId);
  assert.deepEqual(other.timeline.map(item => item.kind), ["user", "assistant"]);
  assert.doesNotMatch(JSON.stringify(other), /only A|read a/);
  assert.deepEqual(await api("/desks/" + a.id + "/abort", {}), { aborted: true });
  resume();
});

test("two subscribers see one split, the live answer and durable carry IDs across in-flight and restart retries", async () => {
  const { hooks, resume } = suspendRead();
  const { daemon, settings, model, a, create, send, snapshot, stream, api, service } = await fixture({ hooks });
  cleanup.push(resume);
  const desk = await create({ workspaceRoot: a });
  const { id } = desk;
  await send(id, "earlier", "seed");
  const first = await stream(id);
  const second = await stream(id);
  writeFileSync(join(a, "file"), "A");
  model.enqueue(assistantToolCalls([{ name: "read", arguments: { path: "file" } }]), assistantText("live reply"));
  const accepted = await send(id, "slow task", "m1");
  assert.deepEqual(accepted, { accepted: true, clientMessageId: "m1", deskId: id });
  assert.deepEqual(await send(id, "slow task", "m1"), accepted);
  const original = service.store.eventByKey("id_self", "m1")!;
  assert.equal((await snapshot(id)).desk.foregroundStatus, "suspended");
  await Promise.all([send(id, "interrupt", "m2"), send(id, "interrupt", "m2")]);
  for (const client of [first, second]) {
    await client.waitFor("assistant_message");
    const events = client.frames.map(frame => frame.event);
    assert.ok(client.frames.every((frame, i) => frame.deskId === id && frame.event.surfaceId === id &&
      frame.seq === i + 1 && frame.timestamp > 0));
    assert.equal(events.filter(event => event.type === "foreground_split").length, 1);
    assert.equal(events.filter(event => event.type === "user_message").length, 2);
    assert.ok(events.some(event => event.type === "assistant_stream" && event.delta === "live reply" && event.isForeground));
  }
  const current = await snapshot(id);
  const users = current.timeline.filter(item => item.kind === "user");
  assert.deepEqual(users.map(item => item.clientMessageId), ["seed", "m1", "m2"]);
  assert.equal(users[1]!.eventId, original.id);
  assert.equal(current.workJobs[0]?.branchId, desk.foregroundBranchId);
  assert.equal(model.capturedCalls.length, 3);
  const work = "/work/" + desk.foregroundBranchId;
  const { inboxItemId } = await api<{ inboxItemId: string }>(work + "/steer", { deskId: id, text: "continue" });
  assert.ok(inboxItemId);
  assert.doesNotMatch(JSON.stringify((await snapshot(id)).timeline), /continue/);
  assert.deepEqual(await api(work + "/cancel", { reason: "stop" }), { cancelled: true, statusNote: "stop" });
  resume();
  await daemon.close();
  const reopened = await startDaemon(settings);
  cleanup.push(() => reopened.close());
  const prior = await reopened.service.harness(reopened.service.surface(id)).submitUserMessage({
    surfaceId: id, text: "interrupt", idempotencyKey: "m2",
  });
  assert.equal(prior.didSplit, true);
  assert.equal(prior.workerBranchId, desk.foregroundBranchId);
  const answer = current.timeline.at(-1)!;
  assert.equal(answer.kind, "assistant");
  assert.equal(prior.assistantEvent?.id, answer.eventId);
  assert.equal(model.capturedCalls.length, 3);
});

test("a private inbox joins against the originating desk only and refuses a redirected root", async () => {
  const dirs = sandbox();
  writeFileSync(join(dirs.homeDir, "config.json"), JSON.stringify({ foregroundWriteMode: "auto_fold" }));
  const { a, b, model, create, send, snapshot, api, stream } = await fixture({}, dirs);
  for (const dir of [a, b]) writeFileSync(join(dir, "config.json"), "old");
  const origin = await create({ workspaceRoot: a, title: "Origin" });
  const other = await create({ workspaceRoot: b });
  const updates = await stream(other.id);
  const edit = assistantToolCalls([{ name: "edit", arguments: { path: "config.json", oldText: "old", newText: "new" } }]);
  model.enqueue(edit, assistantText("private result"));
  await send(origin.id, "edit config");
  await updates.waitFor("proposal_created");
  assert.deepEqual(updates.frames.find(frame => frame.event.type === "proposal_created")!.event,
    { type: "proposal_created", originDeskId: origin.id, autoJoin: false });
  assert.doesNotMatch(JSON.stringify(updates.frames), /edit config|private result|assistant_stream/);
  const [proposal] = (await snapshot(other.id)).openProposals;
  assert.equal(proposal?.deskTitle, "Origin");
  assert.equal(proposal.workspaceRoot, a);
  const joinPath = "/proposals/" + proposal.id + "/join";
  const body = { requestId: "review", selections: [{ itemId: proposal.items[0]!.itemId, action: "accept" }] };
  renameSync(a, a + ".original");
  symlinkSync(b, a);
  await api(joinPath, body, 409);
  assert.equal(readFileSync(join(b, "config.json"), "utf8"), "old");
  rmSync(a);
  renameSync(a + ".original", a);
  const joined = await api<{ receipt: { surfaceId: string } }>(joinPath, body);
  assert.deepEqual(await api(joinPath, body), joined);
  assert.equal(joined.receipt.surfaceId, origin.id);
  assert.equal(readFileSync(join(a, "config.json"), "utf8"), "new");
  assert.equal(readFileSync(join(b, "config.json"), "utf8"), "old");
  assert.deepEqual((await snapshot(other.id)).timeline, []);
  assert.ok((await snapshot(origin.id)).timeline.some(item => item.kind === "receipt_note"));
  await updates.waitFor("receipt_applied");
});

test("Study preferences cross private desks, project facts stay local, and public displays see no private content", async () => {
  const { service, study, a, b, create, model, send, snapshot, stream, api } = await fixture();
  const A = await create({ workspaceRoot: a });
  const B = await create({ workspaceRoot: b });
  const group = await create({ audienceKind: "group", surfaceId: "group:lab" });
  const shared = await create({ audienceKind: "shared_screen", surfaceId: "shared_screen" });
  const viewers = await Promise.all([stream(group.id), stream(shared.id)]);
  const initial = await snapshot(study);
  assert.equal(initial.desk.workspaceRoot, null);
  assert.equal(initial.desk.title, "书房");
  const { projection } = await api<{ projection: { tools: string[] } }>("/desks/" + study + "/inspect");
  assert.deepEqual(projection.tools, []);
  const pref = { scope: "personal", key: "email.layout", title: "给李老师发邮件",
    quote: "给李老师发邮件不要超过三点摘要", cues: ["李老师", "邮件"] };
  const project = { scope: "project", key: "readme.rules", title: "README 的功能说明",
    quote: "README 不要强调尚未实现的功能", cues: ["README", "功能说明"] };
  async function remember(id: string, candidate: typeof pref) {
    if (!(await snapshot(id)).timeline.length) await send(id, "Record preferences", id + ":prepare");
    await send(id, candidate.quote, id + candidate.key);
    model.enqueue(input => {
      const lastTurn = input.projected.compactionManifest!.turns.length;
      return assistantText(JSON.stringify({
        summary: "Saved instructions", activeConstraints: [], openQuestions: [], memoryCandidates: [candidate],
        folds: [{ fromTurn: lastTurn, toTurn: lastTurn, summary: "Discussion of preferences" }],
      }));
    });
    const page = await api<{ checkpointEventId: string; epochNo: number }>("/desks/" + id + "/turn-page", {});
    assert.ok(page.checkpointEventId);
  }
  await remember(study, pref);
  const studyState = await snapshot(study);
  const fold = studyState.timeline.find(item => item.kind === "fold")!;
  assert.equal(fold.kind, "fold");
  assert.equal(fold.turnCount, 1);
  assert.deepEqual(fold.items.map(item => item.text), [pref.quote, "ack"]);
  const card = studyState.memoryCards[0]!;
  assert.equal(card.audienceId, "audience:private");
  assert.equal(card.workspaceKey, null);
  const cards = async (id: string) => (await api<{ cards: MemoryCardRecord[] }>("/desks/" + id + "/memory")).cards;
  await remember(A.id, project);
  assert.deepEqual((await cards(A.id)).map(item => item.body).sort(), [pref.quote, project.quote].sort());
  assert.deepEqual(await cards(B.id), [card]);
  assert.deepEqual(await cards(study), [card]);
  for (const desk of [A, B]) {
    await send(desk.id, "帮我给李老师发邮件", "recall:" + desk.id);
    const item = (await snapshot(desk.id)).timeline.at(-1)!;
    assert.equal(item.kind, "assistant");
    assert.equal(item.recalledMemories[0]?.cardId, card.id);
    assert.match(JSON.stringify(model.capturedCalls.at(-1)?.projected.context), /不要超过三点摘要/);
  }
  await remember(B.id, pref);
  assert.deepEqual(await cards(B.id), [card]);
  const origin = service.surface(A.id);
  const proposal = service.harness(origin).propose(origin.foregroundBranchId!, {
    summary: "private finding",
    items: [{ itemId: "pi_result", kind: "conclusion", evidenceKind: "model_inference", evidenceRefs: [],
      scopeTags: origin.allowedScopes, summary: "private result", decision: "pending", adoptedReceiptId: null }],
  });
  assert.equal((await snapshot(B.id)).openProposals[0]?.id, proposal.id);
  for (const [i, desk] of [group, shared].entries()) {
    const client = viewers[i]!;
    await send(desk.id, "public chat", "public:" + desk.id);
    await client.waitFor("assistant_message");
    const state = await snapshot(desk.id);
    assert.deepEqual(state.memoryCards, []);
    assert.deepEqual(state.openProposals, []);
    assert.deepEqual(await api("/desks/" + desk.id + "/proposals?status=all"), { proposals: [] });
    const privateRefs: string[] = [card.id, proposal.id, fold.items[0]!.eventId];
    for (const ref of privateRefs) {
      const inspection = await api<{ result: { allowed: boolean } }>("/desks/" + desk.id + "/inspect?ref=" + ref);
      assert.equal(inspection.result.allowed, false);
    }
    assert.ok(client.frames.every(frame => frame.event.surfaceId === desk.id && frame.deskId === desk.id));
    assert.doesNotMatch(JSON.stringify([state, client.frames]), /李老师|private result|private finding|memory_updated/);
  }
  assert.deepEqual(await api("/desks/" + B.id + "/memory/" + card.id + "/forget", {}), { forgotten: true });
  assert.deepEqual(await cards(study), []);
  service.store.revokeScopes("id_self", ["audience:private"], "withdraw");
  const revoked = await snapshot(study);
  assert.deepEqual(revoked.timeline.map(item => item.kind), ["revocation"]);
  assert.doesNotMatch(JSON.stringify(revoked), /李老师|Discussion of preferences/);
});

test("shared desks redact private revocations in storage, timelines and both forms of inspection", async () => {
  const { service, study, a, create, snapshot, api } = await fixture();
  const { store, identityId } = service;
  const shared = await create({ audienceKind: "shared_screen", surfaceId: "shared_screen" });
  const group = await create({ audienceKind: "group", surfaceId: "group:lab", workspaceRoot: a });
  const scopes = ["audience:private", "private:diary", "path:diary/**", "audience:group:lab"];
  const reason = "confidential withdrawal";
  const { identity } = store.revokeScopes(identityId, scopes, reason);
  for (const desk of [shared, group]) {
    const branchId = desk.foregroundBranchId!;
    const id = store.getBranch(branchId)!.headEventId!;
    const allowed = desk.id === shared.id ? [] : ["audience:group:lab"];
    assert.deepEqual(store.getEvent(id)?.payload, { revokedScopes: allowed, policyVersion: identity.policyVersion });
    const legacy = store.appendEvent({
      identityId, surfaceId: desk.id, branchId, kind: "revocation", evidenceKind: "execution_receipt",
      secrecy: [], audience: service.surface(desk.id).allowedScopes,
      payload: { revokedScopes: scopes, reason, policyVersion: identity.policyVersion },
    });
    const state = await snapshot(desk.id);
    const path = "/desks/" + desk.id + "/inspect";
    const projected = await api(path);
    const inspected = await api(path + "?ref=" + legacy.id);
    assert.equal(state.timeline.length, 2);
    assert.ok(state.timeline.every(item => item.kind === "revocation" && item.reason === undefined));
    assert.doesNotMatch(JSON.stringify([state, projected, inspected]), /audience:private|diary|confidential withdrawal/);
  }
  const [notice] = (await snapshot(study)).timeline;
  assert.equal(notice?.kind, "revocation");
  assert.deepEqual(notice.revokedScopes, scopes);
  assert.equal(notice.reason, reason);
});

test("revocation hides untainted jobs and denies cross-desk message replay", async () => {
  const { a, service, study, create, send, snapshot, api } = await fixture();
  const { store, identityId } = service;
  const desk = await create({ workspaceRoot: a });
  const surface = service.surface(desk.id);
  const harness = service.harness(surface);
  const branchId = surface.foregroundBranchId!;
  store.appendEvent({
    identityId, branchId, surfaceId: desk.id, kind: "status", secrecy: [], audience: surface.allowedScopes,
    payload: { branchId, status: "ready", goal: null, note: "ready" }, evidenceKind: "execution_receipt",
  });
  const worker = harness.fork(harness.anchor(branchId).id, { goal: "withdrawn job", workspaceMode: "virtual_overlay" });
  assert.deepEqual(worker.taint, []);
  await api("/work/" + worker.id + "/steer", { deskId: desk.id, text: "steer idle" }, 409);
  store.acquireRunLease(worker.id);
  assert.equal((await snapshot(desk.id)).workJobs[0]?.goal, "withdrawn job");
  await send(study, "withdrawn message", "prior");
  store.revokeScopes(identityId, ["audience:private"]);
  const after = await snapshot(desk.id);
  assert.deepEqual(after.workJobs, []);
  assert.equal(after.desk.activeWorkCount, 0);
  assert.equal(harness.inspect(worker.headEventId!, desk.id).allowed, false);
  assert.doesNotMatch(JSON.stringify(await api("/desks/" + desk.id + "/inspect")), /withdrawn job/);
  await api("/desks/" + desk.id + "/messages", { clientMessageId: "prior", text: "retry" }, 409);
});

test("inspection follows the requested desk, artifact origin and live path and checkpoint policy", async () => {
  const { a, b, service, create, send, api, model } = await fixture();
  const { store, identityId } = service;
  const desk = await create({ workspaceRoot: a });
  const other = await create({ workspaceRoot: b });
  const shared = await create({ audienceKind: "shared_screen", workspaceRoot: b });
  const harness = service.harness(service.surface(desk.id));
  const card = store.createMemoryCard({
    identityId, audienceId: "audience:private", workspaceKey: a, scope: "project", status: "active",
    title: "Project notes", body: "Only A", evidenceKind: "tool_observation", evidenceRefs: [],
    secrecy: ["audience:private"], validUnder: { "notes.txt": "hash" },
  });
  assert.equal(harness.inspect(card.id, desk.id).allowed, true);
  assert.equal(harness.inspect(card.id, other.id).allowed, false);
  assert.deepEqual(harness.visibleMemoryCards(other.id), []);
  const artifact = store.createArtifact({
    identityId, branchId: desk.foregroundBranchId!, kind: "tool_output", path: "notes.txt",
    content: "private desk notes", secrecy: [], evidenceKind: "tool_observation",
  });
  const inspect = createToolRegistry().getDefinition("inspect_artifact")!;
  const read = (target: DeskSummary) => inspect.execute({ artifactId: artifact.id }, {
    store, identity: store.getIdentity(identityId)!, branch: store.getBranch(target.foregroundBranchId!)!,
    surface: service.surface(target.id), workspace: createWorkspaceView({ mode: "direct", rootDir: target.workspaceRoot! }),
  });
  assert.equal((await read(other)).text, "private desk notes");
  assert.equal((await read(shared)).isError, true);
  await send(desk.id, "summarize notes");
  model.enqueue(assistantText(JSON.stringify({ summary: "Notes", openQuestions: [], activeConstraints: [] })));
  const { checkpointEventId } = await api<{ checkpointEventId: string }>("/desks/" + desk.id + "/turn-page", {});
  assert.equal(harness.inspect(checkpointEventId, desk.id).allowed, true);
  store.revokeScopes(identityId, ["path:**/*.txt"]);
  assert.equal((await read(desk)).isError, true);
  for (const ref of [card.id, artifact.id, checkpointEventId]) assert.equal(harness.inspect(ref, desk.id).allowed, false);
  assert.deepEqual(harness.visibleMemoryCards(desk.id), []);
});

test("distilling work stays visible and sibling notifications carry the auto-join decision", async () => {
  const { service, a, study, model, send, create, stream, snapshot } = await fixture({ demo: false });
  const desk = await create({ workspaceRoot: a });
  await send(desk.id, "start");
  const client = await stream(study);
  const harness = service.harness(service.surface(desk.id));
  const worker = harness.fork(harness.anchor(desk.foregroundBranchId!).id, { goal: "report", workspaceMode: "virtual_overlay" });
  const gate = Promise.withResolvers<void>();
  model.enqueueForBranch(worker.id, async () => {
    await gate.promise;
    return assistantText(JSON.stringify({ conclusion: "done" }));
  });
  const distillation = harness.distill(worker.id);
  try {
    const [job] = (await snapshot(desk.id)).workJobs;
    assert.equal(job?.runStatus, "distilling");
    assert.equal(job.isDistilling, true);
  } finally {
    gate.resolve();
    await distillation;
  }
  await client.waitFor("proposal_created");
  assert.deepEqual(client.frames.find(frame => frame.event.type === "proposal_created")?.event,
    { type: "proposal_created", originDeskId: desk.id, autoJoin: true });
});

test("loopback discovery, Host and Origin validation, scoped cookies, SPA routes and assets", async () => {
  const { daemon, info, api, settings, homeDir, headers, uiDistDir, dir, a } = await fixture();
  const discovery = join(homeDir, "run", "daemon.json");
  assert.equal(statSync(discovery).mode & 0o777, 0o600);
  assert.deepEqual(readDiscovery(homeDir), info);
  await assert.rejects(startDaemon(settings), /already owns/);
  assert.deepEqual(readDiscovery(homeDir), info);
  const { url } = daemon;
  assert.deepEqual(await (await fetch(url + "/api/health")).json(), { ok: true });
  assert.deepEqual(await api("/health"), { ok: true, pid: process.pid, identityId: "id_self" });
  for (const path of ["/api/bootstrap", "/api/events?deskId=private", "/auth/bootstrap?token=wrong"]) {
    const denied = await fetch(url + path);
    assert.equal(denied.status, 401);
    assert.match(await denied.text(), /"error":.*"code":.*"message":/);
  }
  const hostStatus = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(url + "/api/health", { headers: { Host: "other.example" } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.once("error", reject);
    req.end();
  });
  assert.equal(hostStatus, 403);
  const post = (origin: string, credentials: Record<string, string>) => fetch(url + "/api/desks", {
    method: "POST", headers: { ...credentials, Origin: origin }, body: JSON.stringify({ title: "another" }),
  });
  assert.equal((await post("http://other.example:" + info.port, headers)).status, 403);
  assert.equal((await post("http://localhost:1234", headers)).status, 403);
  assert.equal((await post("null", headers)).status, 403);
  const local = await post("http://localhost:" + info.port, headers);
  assert.equal(local.status, 200);
  assert.equal(local.headers.get("access-control-allow-credentials"), "true");
  assert.equal(local.headers.get("access-control-allow-origin"), "http://localhost:" + info.port);
  const bootstrap = (next: string) => fetch(url + "/auth/bootstrap?token=" + info.token +
    "&next=" + encodeURIComponent(next), { redirect: "manual" });
  for (const path of ["//other.example", "/\\other.example", "https://other.example", "/a/..//other.example"]) {
    assert.equal((await bootstrap(path)).headers.get("location"), "/");
  }
  const redirect = await bootstrap("/desk/private");
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("x-frame-options"), "DENY");
  const policy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    "font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'";
  assert.equal(redirect.headers.get("content-security-policy"), policy);
  assert.equal(redirect.headers.get("location"), "/desk/private");
  const cookie = redirect.headers.get("set-cookie")!;
  assert.match(cookie, /^ithaca_session=.+; HttpOnly; SameSite=Strict; Path=\/$/);
  const session = { Cookie: cookie.split(";")[0]! };
  for (const origin of ["http://localhost:5173", "http://127.0.0.1:5173"]) {
    assert.equal((await post(origin, headers)).status, 403);
    assert.equal((await post(origin, session)).status, 403);
    const foreign = await fetch(url + "/api/bootstrap", { headers: { ...session, Origin: origin } });
    assert.equal(foreign.headers.get("access-control-allow-origin"), null);
    assert.equal(foreign.headers.get("access-control-allow-credentials"), null);
    const preflight = await fetch(url + "/api/desks", { method: "OPTIONS", headers: { Origin: origin } });
    assert.equal(preflight.status, 403);
  }
  assert.equal((await post(url, session)).status, 200);
  assert.equal((await post("https://other.example", session)).status, 403);
  assert.equal((await fetch(url + "/api/bootstrap", { headers: session })).status, 200);
  await api("/desks/private/messages", { text: " ", clientMessageId: "a" }, 400);
  await api("/desks/private/messages", { text: "hello", clientMessageId: "" }, 400);
  await api("/desks", { workspaceRoot: join(dir, "missing") }, 400);
  await api("/desks", { audienceKind: "group", surfaceId: "private" }, 400);
  await api("/desks/missing/snapshot", undefined, 404);
  const renamed = await api<{ desk: DeskSummary }>("/desks/private", { title: "Reading" }, 200, "PATCH");
  assert.equal(renamed.desk.title, "Reading");
  mkdirSync(join(a, ".git"));
  const browse = await api<{ entries: Array<{ name: string; isGitRepo: boolean }> }>("/fs/browse?path=" + dir);
  assert.equal(browse.entries[0]?.name, "repoA");
  assert.equal(browse.entries[0]?.isGitRepo, true);
  assert.match(await (await fetch(url + "/")).text(), /pnpm run ui:build/);
  const index = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8");
  writeFileSync(join(uiDistDir, "index.html"), index);
  writeFileSync(join(uiDistDir, "main.js"), "export {}");
  symlinkSync(discovery, join(uiDistDir, "outside"));
  const page = await fetch(url + "/desk/private");
  assert.equal(page.headers.get("content-security-policy"), policy);
  assert.equal(await page.text(), index);
  assert.doesNotMatch(index, /<script\b(?![^>]*\bsrc="\/(?!\/))[^>]*>/i);
  assert.match(index, /<script src="\/theme\.js"><\/script>/);
  assert.equal((await fetch(url + "/outside")).status, 403);
  assert.equal((await fetch(url + "/..%2Fhome/run/daemon.json")).status, 403);
  assert.match((await fetch(url + "/main.js")).headers.get("content-type")!, /javascript/);
  await daemon.close();
  assert.equal(existsSync(discovery), false);
});

test("web isolates live and demo discovery, and credential-free serve preserves the live identity", async () => {
  const dirs = sandbox();
  const { homeDir, dir } = dirs;
  const env = { ITHACA_HOME: homeDir, HOME: dir, PATH: process.env.PATH };
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, ["src/cli/main.ts", ...args],
    { env, timeout: 10000 });
  const liveModel = { provider: "local", modelId: "test" };
  const config = join(homeDir, "config.json");
  writeFileSync(config, JSON.stringify({ defaultModel: liveModel }));
  const live = await fixture({ demo: false }, dirs);
  assert.equal(live.info.dbPath, join(homeDir, "data/ithaca.sqlite"));
  await assert.rejects(cli("web", "--demo", "--no-open"), /different database/);
  const active = await cli("web", "--no-open");
  assert.equal(new URL(active.stdout.trim()).origin, live.daemon.url);
  await live.daemon.close();
  rmSync(config);
  await assert.rejects(cli("serve", "--port", "0"), /No live model credentials.*--demo/);
  assert.equal(readDiscovery(homeDir), null);
  const demo = await fixture({ model: undefined }, dirs);
  assert.equal(demo.info.dbPath, join(homeDir, "data/demo.sqlite"));
  await assert.rejects(cli("web", "--no-open"), /different database/);
  const db = openSqliteStore(live.info.dbPath);
  try {
    assert.deepEqual(db.getIdentity("id_self")?.config.defaultModel, liveModel);
  } finally {
    db.close();
  }
});

test("discovery recovers dead cleanup owners and respects a live cleaner", async () => {
  const dirs = sandbox();
  const run = join(dirs.homeDir, "run");
  mkdirSync(run);
  const path = join(run, "daemon.json");
  const stale = JSON.stringify({
    host: "127.0.0.1", pid: 2147483647, port: 4280, token: "dead", dbPath: join(dirs.homeDir, "data/demo.sqlite"),
  });
  writeFileSync(path, stale);
  writeFileSync(path + ".stale", stale);
  const guard = path + ".stale." + process.pid + ".abcd";
  writeFileSync(guard, "");
  await assert.rejects(startDaemon({ homeDir: dirs.homeDir, demo: true, port: 0 }), /already owns/);
  assert.equal(readFileSync(path, "utf8"), stale);
  const dead = path + ".stale.2147483647.abcd";
  renameSync(guard, dead);
  const { info } = await fixture({}, dirs);
  assert.deepEqual(readDiscovery(dirs.homeDir), info);
  assert.equal(existsSync(dead), false);
  assert.equal(existsSync(path + ".stale"), false);
});

test("a demo desk in an empty folder reports a missing queue without proposing fictitious changes", async () => {
  const dirs = sandbox();
  writeFileSync(join(dirs.homeDir, "config.json"), JSON.stringify({ autoDistillBackground: true }));
  const { service, a, create, snapshot } = await fixture({ model: undefined }, dirs);
  const desk = await create({ workspaceRoot: a });
  const harness = service.harness(service.surface(desk.id));
  await harness.submitUserMessage({ surfaceId: desk.id, text: "benchmark queue.json" });
  await harness.waitForBackgroundWork();
  const [proposal] = (await snapshot(desk.id)).openProposals;
  assert.match(proposal!.summary, /needs a readable queue.json/);
  assert.deepEqual(proposal!.items.map(item => item.kind), ["conclusion"]);
  assert.doesNotMatch(JSON.stringify(proposal), /4-way|staged patch ready/);
  assert.equal(existsSync(join(a, "queue.json")), false);
});

test("web starts a detached daemon, reuses the selected workspace, launches app mode and cleans up on SIGTERM", async () => {
  const { homeDir, a, dir } = sandbox();
  const env = { ...process.env, ITHACA_HOME: homeDir, PATH: dir + delimiter + process.env.PATH };
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, ["src/cli/main.ts", ...args],
    { env, timeout: 12000 });
  await cli("--demo", "--workspace", a, "--task", "hello");
  const web = async (...args: string[]) => {
    const { stdout } = await cli("web", "--no-open", "--demo", "--port", "0", ...args);
    return new URL(stdout.trim());
  };
  try {
    const study = await web();
    const info = readDiscovery(homeDir)!;
    assert.equal(study.origin, "http://127.0.0.1:" + info.port);
    assert.equal(study.pathname, "/auth/bootstrap");
    assert.equal(study.searchParams.get("next"), "/desk/private%3Astudy");
    assert.equal(study.searchParams.get("token"), info.token);
    const other = await web("--workspace", a);
    assert.equal(other.searchParams.get("next"), "/desk/private");
    assert.equal(other.href, (await web("--desk", "private")).href);
    if (process.platform !== "win32") {
      const marker = join(homeDir, "browser-argument");
      writeFileSync(join(dir, "chromium"), '#!/bin/sh\nprintf "%s" "$1" > "$ITHACA_HOME/browser-argument"\n', { mode: 0o700 });
      await cli("web", "--demo", "--app", "--desk", "private", "--workspace", a);
      const deadline = Date.now() + 2000;
      while (!existsSync(marker) && Date.now() < deadline) await delay(20);
      assert.equal(readFileSync(marker, "utf8"), "--app=" + other.href);
    }
    assert.equal(readDiscovery(homeDir)?.pid, info.pid);
  } finally {
    const info = readDiscovery(homeDir);
    if (info) process.kill(info.pid, "SIGTERM");
    const deadline = Date.now() + 4000;
    while (readDiscovery(homeDir) && Date.now() < deadline) await delay(20);
    assert.equal(readDiscovery(homeDir), null);
  }
});

test("recovered worktree proposals retain their origin when joined from the Study harness", async () => {
  const dirs = sandbox();
  writeFileSync(join(dirs.homeDir, "config.json"), JSON.stringify({ proposalJoinMode: "review" }));
  const { service, a, create, send, daemon, settings } = await fixture({ demo: false }, dirs);
  const origin = await create({ workspaceRoot: a });
  await send(origin.id, "update the project");
  const harness = service.harness(service.surface(origin.id));
  const worker = harness.fork(harness.anchor(origin.foregroundBranchId!).id, {
    goal: "stage change", workspaceMode: "worktree_copy",
  });
  writeFileSync(join(worker.workspaceRef!, "change"), "staged");
  const proposal = harness.finalizeWorkProposal(worker.id)!;
  assert.equal(proposal.status, "open");
  await daemon.close();

  const restarted = await startDaemon(settings);
  cleanup.push(() => restarted.close());
  assert.equal(existsSync(worker.workspaceRef!), false);
  const coordinator = restarted.service;
  const study = coordinator.harness(coordinator.surface(coordinator.defaultDeskId));
  const review = { proposalId: proposal.id, requestId: "apply-from-study",
    selections: proposal.items.map(item => ({ itemId: item.itemId, action: "accept" as const })) };
  assert.throws(() => study.join({ ...review, targetBranchId: coordinator.surface(coordinator.defaultDeskId).foregroundBranchId! }),
    /different desk/);
  assert.equal(study.join(review).receipt.surfaceId, origin.id);
  assert.equal(readFileSync(join(a, "change"), "utf8"), "staged");
  assert.equal(coordinator.store.getWorktreeManifest(worker.id), null);
});

test("PATCH /api/model enforces config-derived thinking levels, clamps on switch, and sends reasoningEffort over SSE", async () => {
  const { createServer } = await import("node:http");
  const capturedBodies: Array<{ model?: string; reasoning?: { effort?: string } }> = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
      const frames = [
        { type: "response.created", response: { id: "resp_1" } },
        { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } },
        { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "先核对配置" },
        { type: "response.output_item.added", output_index: 1, item: { type: "message", id: "msg_1", role: "assistant" } },
        { type: "response.output_text.delta", output_index: 1, delta: "墨迹晕开。" },
        {
          type: "response.completed",
          response: { id: "resp_1", status: "completed", usage: { input_tokens: 10, output_tokens: 6, total_tokens: 16 } },
        },
      ];
      for (const frame of frames) res.write("data: " + JSON.stringify(frame) + "\n\n");
      res.end();
    });
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", () => resolve()));
  cleanup.push(() => new Promise<void>(resolve => upstream.close(() => resolve())));
  const upstreamPort = (upstream.address() as { port: number }).port;

  const dirs = sandbox();
  const configPath = join(dirs.homeDir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        name: "Ithaca",
        defaultModel: "magpie/chatgpt-api/gpt-6.3-astra",
        reasoningEffort: "medium",
        providers: {
          magpie: {
            api: "openai-responses",
            baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
            allowKeyless: true,
            models: [
              { id: "chatgpt-api/gpt-6.3-astra", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
              { id: "chatgpt-api/gpt-6.2-sol", reasoning: true, thinkingLevels: ["low", "medium", "high"] },
              { id: "tiny", reasoning: false },
            ],
          },
        },
      },
      null,
      2,
    ),
  );

  const { api, create, send, stream, study, a } = await fixture({ demo: false, model: undefined }, dirs);
  const boot = await api<{
    identity: { defaultModel: { provider: string; modelId: string }; reasoningEffort: string | null };
    availableModels: Array<{ provider: string; modelId: string; reasoning: boolean; thinkingLevels: string[] }>;
  }>("/bootstrap");
  assert.deepEqual(boot.identity.defaultModel, { provider: "magpie", modelId: "chatgpt-api/gpt-6.3-astra" });
  assert.equal(boot.identity.reasoningEffort, "medium");
  assert.deepEqual(
    boot.availableModels.find(m => m.modelId === "chatgpt-api/gpt-6.3-astra")?.thinkingLevels,
    ["low", "medium", "high", "xhigh"],
  );
  assert.deepEqual(
    boot.availableModels.find(m => m.modelId === "chatgpt-api/gpt-6.2-sol")?.thinkingLevels,
    ["low", "medium", "high"],
  );
  assert.equal(boot.availableModels.find(m => m.modelId === "tiny")?.reasoning, false);

  // Rejects unconfigured thinking levels and unknown models
  await api("/model", { reasoningEffort: "max" }, 400, "PATCH");
  await api("/model", { provider: "magpie", modelId: "nonexistent" }, 400, "PATCH");

  // Switching to xhigh persists to config.json, emits desk_updated, and reaches upstream Responses API + SSE deltas
  const studyEvents = await stream(study);
  const xhigh = await api<{ reasoningEffort: string | null }>("/model", { reasoningEffort: "xhigh" }, 200, "PATCH");
  assert.equal(xhigh.reasoningEffort, "xhigh");
  await studyEvents.waitFor("desk_updated");
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).reasoningEffort, "xhigh");

  await send(study, "hello ink");
  await studyEvents.waitFor("assistant_message");
  assert.equal(capturedBodies.at(-1)?.model, "chatgpt-api/gpt-6.3-astra");
  assert.equal(capturedBodies.at(-1)?.reasoning?.effort, "xhigh");
  assert.equal(studyEvents.frames.some(f => f.event.type === "assistant_stream" && f.event.delta === "先核对配置"), true);
  assert.equal(studyEvents.frames.some(f => f.event.type === "assistant_stream" && f.event.delta === "墨迹晕开。"), true);

  // Switching to sol (max: high) clamps xhigh -> high across existing and newly opened desks
  const clamped = await api<{ defaultModel: { provider: string; modelId: string }; reasoningEffort: string | null }>(
    "/model",
    { provider: "magpie", modelId: "chatgpt-api/gpt-6.2-sol" },
    200,
    "PATCH",
  );
  assert.equal(clamped.reasoningEffort, "high");
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).reasoningEffort, "high");

  const repoDesk = await create({ workspaceRoot: a });
  const repoEvents = await stream(repoDesk.id);
  await send(repoDesk.id, "check repo");
  await repoEvents.waitFor("assistant_message");
  assert.equal(capturedBodies.at(-1)?.model, "chatgpt-api/gpt-6.2-sol");
  assert.equal(capturedBodies.at(-1)?.reasoning?.effort, "high");

  // Switching to non-reasoning tiny clears reasoningEffort from config.json and upstream payload
  const plain = await api<{ reasoningEffort: string | null }>(
    "/model",
    { provider: "magpie", modelId: "tiny" },
    200,
    "PATCH",
  );
  assert.equal(plain.reasoningEffort, null);
  assert.equal("reasoningEffort" in JSON.parse(readFileSync(configPath, "utf8")), false);
  await api("/model", { reasoningEffort: "low" }, 400, "PATCH");

  const countBefore = capturedBodies.length;
  await send(repoDesk.id, "plain call");
  const deadline = Date.now() + 3000;
  while (capturedBodies.length === countBefore && Date.now() < deadline) await delay(10);
  assert.equal(capturedBodies.at(-1)?.model, "tiny");
  assert.equal(capturedBodies.at(-1)?.reasoning, undefined);
});
