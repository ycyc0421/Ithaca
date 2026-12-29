import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  classifyEffectOnInterrupt,
  evaluatePermitClaim,
  type EffectInterruptReport,
  type LinearPermit,
  type PendingExternalEffect,
  type PermitClaimDecision,
} from "../policy/permits.ts";
import { buildInitPragmas } from "./schema.ts";

const schema = `
  CREATE TABLE IF NOT EXISTS effect_controls (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    effect_epoch INTEGER NOT NULL,
    effects_paused INTEGER NOT NULL CHECK (effects_paused IN (0, 1)),
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS linear_permits (
    permit_id TEXT PRIMARY KEY,
    identity_id TEXT NOT NULL,
    effect_type TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    max_uses INTEGER NOT NULL CHECK (max_uses = 1),
    used_count INTEGER NOT NULL CHECK (used_count BETWEEN 0 AND max_uses),
    ready_at INTEGER NOT NULL,
    expires_at INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS effect_dispatches (
    dispatch_id TEXT PRIMARY KEY,
    permit_id TEXT NOT NULL UNIQUE REFERENCES linear_permits(permit_id),
    branch_id TEXT,
    state TEXT NOT NULL CHECK (state IN (
      'drafting', 'pending', 'delayed', 'dispatching', 'timeout_unknown',
      'committed', 'cancelled', 'failed_before_send'
    )),
    reported INTEGER NOT NULL DEFAULT 0 CHECK (reported IN (0, 1))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS unreported_effects ON effect_dispatches(state)
    WHERE reported = 0;
`;

type ClaimResult =
  | { ok: true; dispatchId: string }
  | { ok: false; reason: "unknown_permit" }
  | Extract<PermitClaimDecision, { ok: false }>;

type InterruptSummary = Record<EffectInterruptReport, number> & {
  effectEpoch: number;
  effectsPaused: boolean;
};

export class SqlitePermitGate {
  private readonly db: DatabaseSync;
  private readonly ownsConnection: boolean;

  constructor(database: DatabaseSync | string) {
    this.ownsConnection = typeof database === "string";
    this.db = typeof database === "string" ? new DatabaseSync(database) : database;
    try {
      if (this.ownsConnection) this.db.exec(buildInitPragmas("full"));
      this.transaction(() => {
        this.db.exec(schema);
        this.db.prepare(`
          INSERT OR IGNORE INTO effect_controls(singleton, effect_epoch, effects_paused, updated_at)
          VALUES (1, 0, 0, ?)
        `).run(Date.now());
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    if (this.ownsConnection) this.db.close();
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private controls() {
    const row = this.db.prepare("SELECT effect_epoch, effects_paused FROM effect_controls WHERE singleton = 1").get()!;
    return { effectEpoch: Number(row.effect_epoch), effectsPaused: row.effects_paused === 1 };
  }

  issuePermit(input: {
    permitId?: string;
    identityId: string;
    effectType: string;
    payloadDigest: string;
    maxUses?: 1;
    delayMs?: number;
    expiresAt?: number;
  }): LinearPermit {
    return this.transaction(() => {
      const { permitId = randomUUID(), identityId, effectType, payloadDigest, maxUses = 1, delayMs = 0 } = input;
      const readyAt = Date.now() + delayMs;
      const expiresAt = input.expiresAt ?? null;
      if (!Number.isSafeInteger(delayMs) || delayMs < 0 || !Number.isSafeInteger(readyAt)) {
        throw new RangeError("Invalid permit delayMs");
      }
      if (expiresAt !== null && !Number.isSafeInteger(expiresAt)) throw new RangeError("Invalid permit expiresAt");
      const { effectEpoch: epoch } = this.controls();
      this.db.prepare(`
        INSERT INTO linear_permits
          (permit_id, identity_id, effect_type, payload_digest, epoch, max_uses, used_count, ready_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run(permitId, identityId, effectType, payloadDigest, epoch, maxUses, readyAt, expiresAt);
      // Queue exactly one effect per permit. The winning branch binds at claim time.
      this.db.prepare("INSERT INTO effect_dispatches(dispatch_id, permit_id, state) VALUES (?, ?, ?)")
        .run(randomUUID(), permitId, delayMs > 0 ? "delayed" : "pending");
      return { permitId, identityId, effectType, payloadDigest, epoch, maxUses, usedCount: 0, readyAt, expiresAt };
    });
  }

  claimForDispatch(input: {
    permitId: string;
    branchId: string;
    payloadDigest: string;
    nowMs?: number;
  }): ClaimResult {
    return this.transaction(() => {
      const { permitId, branchId, payloadDigest, nowMs = Date.now() } = input;
      const permit = this.db.prepare(`
        SELECT permit_id AS permitId, identity_id AS identityId, effect_type AS effectType,
               payload_digest AS payloadDigest, epoch, max_uses AS maxUses,
               used_count AS usedCount, ready_at AS readyAt, expires_at AS expiresAt
        FROM linear_permits WHERE permit_id = ?
      `).get(permitId) as LinearPermit | undefined;
      if (!permit) return { ok: false, reason: "unknown_permit" };
      const { effectsPaused, effectEpoch } = this.controls();
      const decision = evaluatePermitClaim({
        permit, paused: effectsPaused, currentEpoch: effectEpoch, payloadDigest, nowMs,
      });
      if (!decision.ok) return decision;

      // The writer lock spans validation through consumption and the dispatch transition.
      this.db.prepare("UPDATE linear_permits SET used_count = used_count + 1 WHERE permit_id = ?").run(permitId);
      const dispatch = this.db.prepare(`
        UPDATE effect_dispatches SET state = 'dispatching', branch_id = ?
        WHERE permit_id = ? AND state IN ('pending', 'delayed')
        RETURNING dispatch_id
      `).get(branchId, permitId);
      if (!dispatch) throw new Error("Missing queued effect for permit");
      return { ok: true, dispatchId: String(dispatch.dispatch_id) };
    });
  }

  interruptOutOfBand({ pauseEffects = false }: { pauseEffects?: boolean } = {}): InterruptSummary {
    return this.transaction(() => {
      this.db.prepare(`
        UPDATE effect_controls SET effect_epoch = effect_epoch + 1,
          effects_paused = effects_paused OR ?, updated_at = ? WHERE singleton = 1
      `).run(Number(pauseEffects), Date.now());
      const summary: InterruptSummary = {
        ...this.controls(), cancelled: 0, unknown_inflight: 0, accepted: 0,
      };
      // Re-report unresolved sends across epochs, and report each late acceptance once.
      const groups = this.db.prepare(`
        SELECT state, COUNT(*) AS total FROM effect_dispatches WHERE reported = 0 GROUP BY state
      `).all();
      for (const group of groups) {
        const state = group.state as PendingExternalEffect["state"];
        const report = classifyEffectOnInterrupt(state);
        summary[report] += Number(group.total);
        if (report === "unknown_inflight") continue;
        this.db.prepare("UPDATE effect_dispatches SET state = ?, reported = 1 WHERE reported = 0 AND state = ?")
          .run(report === "cancelled" ? "cancelled" : state, state);
      }
      return summary;
    });
  }

  resumeEffects(): void {
    this.transaction(() => {
      this.db.prepare("UPDATE effect_controls SET effects_paused = 0, updated_at = ? WHERE singleton = 1")
        .run(Date.now());
    });
  }

  recordDispatchResult(input: {
    dispatchId: string;
    outcome: "accepted" | "timeout_unknown" | "failed_before_send";
  }): void {
    this.transaction(() => {
      const { dispatchId, outcome } = input;
      if (outcome !== "accepted" && outcome !== "timeout_unknown" && outcome !== "failed_before_send") {
        throw new RangeError("Invalid dispatch outcome");
      }
      const next = outcome === "accepted" ? "committed" : outcome;
      const current = this.db.prepare("SELECT state FROM effect_dispatches WHERE dispatch_id = ?").get(dispatchId)?.state;
      if (current === next) return;
      // A timeout can still resolve to acceptance. No result restores a consumed use.
      if (current !== "dispatching" && !(current === "timeout_unknown" && next === "committed")) {
        throw new Error("Unknown dispatch or conflicting result");
      }
      this.db.prepare("UPDATE effect_dispatches SET state = ?, reported = ? WHERE dispatch_id = ?")
        .run(next, Number(next === "failed_before_send"), dispatchId);
    });
  }
}
