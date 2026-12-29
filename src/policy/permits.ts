import { canonicalJson, sha256Hex } from "../contracts/ids.ts";

export interface LinearPermit {
  permitId: string;
  identityId: string;
  effectType: string;
  payloadDigest: string;
  epoch: number;
  maxUses: 1;
  usedCount: number;
  readyAt: number;
  expiresAt: number | null;
}

export interface PendingExternalEffect {
  dispatchId: string;
  permitId: string;
  branchId: string | null;
  state: "drafting" | "pending" | "delayed" | "dispatching" | "timeout_unknown" | "committed";
}

export type EffectInterruptReport = "cancelled" | "unknown_inflight" | "accepted";

export function computeEffectPayloadDigest(effectType: string, payload: unknown): string {
  return sha256Hex(canonicalJson({ effectType, payload }));
}

export type PermitClaimDecision =
  | { ok: true }
  | { ok: false; reason: "paused" | "stale_epoch" | "exhausted" | "payload_mismatch" | "expired" | "delayed" };

export function evaluatePermitClaim(input: {
  permit: LinearPermit;
  paused: boolean;
  currentEpoch: number;
  payloadDigest: string;
  nowMs: number;
}): PermitClaimDecision {
  const { permit, paused, currentEpoch, payloadDigest, nowMs } = input;
  if (paused) return { ok: false, reason: "paused" };
  if (permit.epoch !== currentEpoch) return { ok: false, reason: "stale_epoch" };
  if (permit.usedCount >= permit.maxUses) return { ok: false, reason: "exhausted" };
  if (payloadDigest !== permit.payloadDigest) return { ok: false, reason: "payload_mismatch" };
  if (permit.expiresAt !== null && nowMs >= permit.expiresAt) return { ok: false, reason: "expired" };
  if (!Number.isSafeInteger(nowMs) || nowMs < permit.readyAt) return { ok: false, reason: "delayed" };
  return { ok: true };
}

export function classifyEffectOnInterrupt(state: PendingExternalEffect["state"]): EffectInterruptReport {
  switch (state) {
    case "drafting":
    case "pending":
    case "delayed":
      return "cancelled";
    case "dispatching":
    case "timeout_unknown":
      return "unknown_inflight";
    case "committed":
      return "accepted";
  }
}
