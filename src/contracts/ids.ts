import { createHash } from "node:crypto";
import { uuidv7 } from "@earendil-works/pi-ai";

export type IdPrefix =
  | "id"
  | "sf"
  | "br"
  | "an"
  | "ev"
  | "ti"
  | "ar"
  | "ib"
  | "pr"
  | "pi"
  | "rc"
  | "mc"
  | "ln"
  | "rn";

export function newId(prefix: IdPrefix): string {
  return `${prefix}_${uuidv7()}`;
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function sortDeep(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sortDeep);
  }
  const out: Record<string, unknown> = {};
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    const v = record[key];
    if (v !== undefined) {
      out[key] = sortDeep(v);
    }
  }
  return out;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

export function requestFingerprint(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}
