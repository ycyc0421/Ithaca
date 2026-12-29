import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import {
  classifyEffectOnInterrupt,
  computeEffectPayloadDigest,
  evaluatePermitClaim,
} from "../src/policy/index.ts";
import { SqliteIthacaStore, SqlitePermitGate } from "../src/store/index.ts";

const message = { to: "user@example.org", body: "Please review." };
const payloadDigest = computeEffectPayloadDigest("email", message);
const request = { identityId: "id_1", effectType: "email", payloadDigest };
const branch = { branchId: "br_work", payloadDigest };

// Each worker owns its connection. Rendezvous before each race so a fast worker
// cannot claim all 50 permits before the other branches have started.
const branchCount = 3;
const rounds = 50;
if (!isMainThread) {
  const { path, branchId, barrier } = workerData as { path: string; branchId: string; barrier: Int32Array };
  const gate = new SqlitePermitGate(path);
  const wins: number[] = [];
  try {
    for (let i = 0; i < rounds; i++) {
      Atomics.add(barrier, i, 1);
      Atomics.notify(barrier, i);
      let waiting = Atomics.load(barrier, i);
      while (waiting < branchCount) {
        assert.notEqual(Atomics.wait(barrier, i, waiting, 5000), "timed-out");
        waiting = Atomics.load(barrier, i);
      }
      const claim = gate.claimForDispatch({ permitId: String(i), branchId, payloadDigest });
      if (claim.ok) wins.push(i);
      else assert.equal(claim.reason, "exhausted");
    }
  } finally {
    gate.close();
  }
  parentPort!.postMessage(wins);
}

if (isMainThread) describe("T19 linear permits and out-of-band interrupts", () => {
  const gates: SqlitePermitGate[] = [];
  const dirs: string[] = [];
  function databasePath() {
    const dir = mkdtempSync(join(tmpdir(), "ithaca-permits-"));
    dirs.push(dir);
    return join(dir, "gate.sqlite");
  }

  function open(path = ":memory:") {
    const gate = new SqlitePermitGate(path);
    gates.push(gate);
    return gate;
  }
  afterEach(() => {
    for (const gate of gates.splice(0)) gate.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("binds the effect type and exact canonical payload, rejecting all polished bodies", () => {
    assert.equal(computeEffectPayloadDigest("email", { body: message.body, to: message.to }), payloadDigest);
    assert.notEqual(computeEffectPayloadDigest("post", message), payloadDigest);
    const gate = open();
    const { permitId } = gate.issuePermit(request);
    for (let i = 0; i < 50; i++) {
      const edited = { ...message, body: `${message.body} Thanks! (${i})` };
      assert.deepEqual(gate.claimForDispatch({
        ...branch, permitId, payloadDigest: computeEffectPayloadDigest("email", edited),
      }), { ok: false, reason: "payload_mismatch" });
    }
    assert.equal(gate.claimForDispatch({ ...branch, permitId }).ok, true);
  });

  it("checks readiness inclusively and expiration exclusively before spending a permit", () => {
    const gate = open();
    const expiresAt = Date.now() + 60_000;
    const permit = gate.issuePermit({ ...request, delayMs: 1000, expiresAt });
    const { permitId, readyAt } = permit;
    const claim = (nowMs: number) => gate.claimForDispatch({ ...branch, permitId, nowMs });
    assert.deepEqual(claim(readyAt - 1), { ok: false, reason: "delayed" });
    assert.deepEqual(claim(expiresAt), { ok: false, reason: "expired" });
    assert.deepEqual(evaluatePermitClaim({
      permit, paused: false, currentEpoch: permit.epoch, payloadDigest, nowMs: readyAt,
    }), { ok: true });
    assert.equal(claim(readyAt).ok, true);
    assert.deepEqual(claim(readyAt), { ok: false, reason: "exhausted" });
    assert.throws(() => gate.issuePermit({ ...request, delayMs: -1 }), /delayMs/);
    // @ts-expect-error Exercise the database invariant for untyped callers.
    assert.throws(() => gate.issuePermit({ ...request, maxUses: 2 }), /CHECK/i);
    assert.throws(() => gate.issuePermit({ ...request, permitId }), /UNIQUE/i);
    assert.deepEqual(claim(readyAt), { ok: false, reason: "exhausted" });
  });

  it("classifies Esc at every lifecycle state", () => {
    assert.equal(classifyEffectOnInterrupt("drafting"), "cancelled");
    assert.equal(classifyEffectOnInterrupt("pending"), "cancelled");
    assert.equal(classifyEffectOnInterrupt("delayed"), "cancelled");
    assert.equal(classifyEffectOnInterrupt("dispatching"), "unknown_inflight");
    assert.equal(classifyEffectOnInterrupt("timeout_unknown"), "unknown_inflight");
    assert.equal(classifyEffectOnInterrupt("committed"), "accepted");
  });

  it("cancels queues, fences old epochs after resume, and reports late acceptance once", () => {
    const gate = open();
    const pending = gate.issuePermit(request);
    const delayed = gate.issuePermit({ ...request, delayMs: 60_000 });
    function dispatch() {
      const { permitId } = gate.issuePermit(request);
      const claim = gate.claimForDispatch({ ...branch, permitId });
      assert.ok(claim.ok);
      return { permitId, dispatchId: claim.dispatchId };
    }
    dispatch();
    const timedOut = dispatch();
    gate.recordDispatchResult({ ...timedOut, outcome: "timeout_unknown" });
    const accepted = dispatch();
    gate.recordDispatchResult({ ...accepted, outcome: "accepted" });
    const failed = dispatch();
    gate.recordDispatchResult({ ...failed, outcome: "failed_before_send" });
    for (const { permitId } of [timedOut, accepted, failed]) {
      assert.deepEqual(gate.claimForDispatch({ ...branch, permitId }), { ok: false, reason: "exhausted" });
    }
    assert.deepEqual(gate.interruptOutOfBand({ pauseEffects: true }), {
      effectEpoch: 1, effectsPaused: true, cancelled: 2, unknown_inflight: 2, accepted: 1,
    });
    const fresh = gate.issuePermit(request);
    assert.deepEqual(gate.claimForDispatch({ ...branch, permitId: fresh.permitId }), { ok: false, reason: "paused" });
    gate.resumeEffects();
    for (const { permitId, readyAt } of [pending, delayed]) {
      assert.deepEqual(gate.claimForDispatch({ ...branch, permitId, nowMs: readyAt }), {
        ok: false, reason: "stale_epoch",
      });
    }
    assert.ok(gate.claimForDispatch({ ...branch, permitId: fresh.permitId }).ok);
    gate.recordDispatchResult({ ...timedOut, outcome: "accepted" });
    gate.recordDispatchResult({ ...accepted, outcome: "accepted" });
    assert.throws(() => gate.recordDispatchResult({ ...accepted, outcome: "timeout_unknown" }), /conflicting/);
    assert.deepEqual(gate.interruptOutOfBand(), {
      effectEpoch: 2, effectsPaused: false, cancelled: 0, unknown_inflight: 2, accepted: 1,
    });
  });

  it("rolls back failed dispatches and preserves borrowed connections and controls", () => {
    const store = new SqliteIthacaStore(":memory:");
    const db = store["db"];
    try {
      const gate = new SqlitePermitGate(db);
      const { permitId } = gate.issuePermit(request);
      db.exec(`CREATE TEMP TRIGGER reject_claim BEFORE UPDATE ON effect_dispatches
        BEGIN SELECT RAISE(ABORT, 'dispatch failed'); END;`);
      assert.throws(() => gate.claimForDispatch({ ...branch, permitId }), /dispatch failed/);
      db.exec("DROP TRIGGER reject_claim");
      assert.ok(gate.claimForDispatch({ ...branch, permitId }).ok);
      gate.interruptOutOfBand({ pauseEffects: true });
      gate.close();
      const reopened = new SqlitePermitGate(db);
      assert.deepEqual(reopened.interruptOutOfBand(), {
        effectEpoch: 2, effectsPaused: true, cancelled: 0, unknown_inflight: 1, accepted: 0,
      });
      reopened.close();
    } finally {
      store.close();
    }
  });

  it("fences a live worker from a second connection even after resume and reopen", () => {
    const path = databasePath();
    const worker = open(path);
    const control = open(path);
    const { permitId } = worker.issuePermit(request);
    assert.equal(control.interruptOutOfBand({ pauseEffects: true }).cancelled, 1);
    assert.deepEqual(worker.claimForDispatch({ ...branch, permitId }), { ok: false, reason: "paused" });
    control.resumeEffects();
    for (const gate of [worker, open(path)]) {
      assert.deepEqual(gate.claimForDispatch({ ...branch, permitId }), { ok: false, reason: "stale_epoch" });
    }
    const fresh = worker.issuePermit(request);
    assert.equal(fresh.epoch, 1);
    assert.ok(worker.claimForDispatch({ ...branch, permitId: fresh.permitId }).ok);
  });

  it("allows exactly one of three concurrent branches to dispatch in each of 50 races", async () => {
    const path = databasePath();
    const gate = open(path);
    for (let i = 0; i < rounds; i++) gate.issuePermit({ ...request, permitId: String(i) });
    const workers: Worker[] = [];
    try {
      const barrier = new Int32Array(new SharedArrayBuffer(rounds * Int32Array.BYTES_PER_ELEMENT));
      for (let i = 0; i < branchCount; i++) {
        workers.push(new Worker(new URL(import.meta.url), { workerData: { path, branchId: `br_${i}`, barrier } }));
      }
      const results = await Promise.all(workers.map(worker => once(worker, "message")));
      const wins = results.flatMap(([ids]) => ids as number[]).sort((a, b) => a - b);
      assert.deepEqual(wins, Array.from({ length: rounds }, (_, i) => i));
      assert.equal(gate.interruptOutOfBand().unknown_inflight, rounds);
    } finally {
      await Promise.all(workers.map(worker => worker.terminate()));
    }
  });
});
