import type { JsonObject } from "@earendil-works/pi-ai";
import { canonicalJson, estimateTokens } from "../contracts/ids.ts";
import type { EventRecord, ToolInvocationRecord } from "../contracts/types.ts";

const TERMINAL_TOOL_STATES = new Set(["completed", "failed", "cancelled", "interrupted"]);

export interface SafeCompactionCut {
  coveredThroughEventId: string;
  cutIndex: number;
  keptCount: number;
}

export interface ParsedCompactionOutput {
  summary: string;
  rescuedConstraints: string[];
  openQuestions: string[];
  keyDecisions: string[];
  userIntentVerbatim: string[];
}

function stripReasoningBlocks(text: string): string {
  return text
    .replace(/<analysis>[\s\S]*?<\/analysis>/gi, "")
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
    .trim();
}

/**
 * Extract the first valid JSON object from model output, tolerating optional
 * <analysis>/<thinking> scratchpads, fenced ```json blocks, or brief surrounding prose.
 */
export function extractJsonObject(rawText: string): JsonObject | null {
  const cleaned = stripReasoningBlocks(rawText);
  if (!cleaned) return null;

  const tryParse = (candidate: string): JsonObject | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as JsonObject;
      }
    } catch {
      // Ignore parse failure and try next strategy.
    }
    return null;
  };

  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    const parsed = tryParse(fenced[1]!.trim());
    if (parsed) return parsed;
  }

  const direct = tryParse(cleaned);
  if (direct) return direct;

  // Scan balanced top-level { ... } while respecting JSON string literals and escapes.
  for (let start = cleaned.indexOf("{"); start >= 0; start = cleaned.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const parsed = tryParse(cleaned.slice(start, i + 1));
          if (parsed) return parsed;
          break;
        }
      }
    }
  }
  return null;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    }
  }
  return out;
}

export function parseCompactionOutput(rawText: string, fallbackSummary: string): ParsedCompactionOutput {
  const parsed = extractJsonObject(rawText);
  const cleaned = stripReasoningBlocks(rawText);
  if (!parsed) {
    return {
      summary: cleaned || fallbackSummary,
      rescuedConstraints: [],
      openQuestions: [],
      keyDecisions: [],
      userIntentVerbatim: [],
    };
  }
  const summary =
    (typeof parsed.summary === "string" && parsed.summary.trim()) || cleaned || fallbackSummary;
  const rescuedConstraints = stringArray(parsed.activeConstraints ?? parsed.rescuedConstraints);
  const openQuestions = stringArray(parsed.openQuestions);
  const keyDecisions = stringArray(parsed.keyDecisions);
  const userIntentVerbatim = stringArray(parsed.userIntentVerbatim);
  return {
    summary,
    rescuedConstraints,
    openQuestions,
    keyDecisions,
    userIntentVerbatim,
  };
}

export function buildCompactInstruction(opts: {
  prevEpoch: number;
  keptEventCount: number;
}): string {
  const parts: string[] = [
    'Produce a high-fidelity compaction checkpoint as a single JSON object (no markdown prose outside JSON): {"summary": string, "userIntentVerbatim": string[], "activeConstraints": string[], "keyDecisions": string[], "openQuestions": string[]}.',
  ];
  if (opts.keptEventCount > 0) {
    parts.push(
      `The latest ${opts.keptEventCount} event(s) will remain verbatim after this checkpoint; summarize earlier history before that tail without duplicating the most recent turn.`,
    );
  }
  if (opts.prevEpoch > 0) {
    parts.push(
      "An earlier <compaction_checkpoint> is already present: preserve still-valid constraints, verbatim user intents, key decisions, and open questions from it, merging new progress and dropping only superseded or resolved items.",
    );
  }
  parts.push(
    "Preserve exact disagreements, rejected approaches, file paths/IDs, and unresolved commitments. Distinguish verified facts/receipts from unapplied proposals or speculation; never invent user preferences. Do not call tools.",
  );
  return parts.join(" ");
}

function eventTokenCost(event: EventRecord): number {
  return event.tokenEstimate > 0 ? event.tokenEstimate : estimateTokens(canonicalJson(event.payload));
}

/**
 * Compute a safe `coveredThroughEventId` cut that:
 * 1. Never splits an assistant(toolCall) / tool_result closed group;
 * 2. Strictly advances past any previous checkpoint's `coveredThroughEventId`;
 * 3. Preserves recent verbatim conversation turns per `keepRecentTokens` (or explicit `keepRecentEvents`),
 *    preferring to start the kept verbatim tail at a `user` or `carry` turn boundary.
 */
export function selectSafeCompactionCut(input: {
  ancestry: EventRecord[];
  toolInvocationsByAssistantEvent: Record<string, ToolInvocationRecord[]>;
  prevCoveredThroughEventId?: string | null;
  keepRecentTokens: number;
  keepRecentEvents?: number;
  explicitCoveredThroughEventId?: string;
}): SafeCompactionCut | null {
  const { ancestry, toolInvocationsByAssistantEvent, prevCoveredThroughEventId } = input;
  if (!ancestry.length) return null;

  if (input.explicitCoveredThroughEventId !== undefined) {
    const idx = ancestry.findIndex((e) => e.id === input.explicitCoveredThroughEventId);
    if (idx < 0) {
      // Let store.commitCheckpoint produce the canonical StaleEpochError for out-of-ancestry explicit cuts.
      return {
        coveredThroughEventId: input.explicitCoveredThroughEventId,
        cutIndex: -1,
        keptCount: 0,
      };
    }
    return {
      coveredThroughEventId: ancestry[idx]!.id,
      cutIndex: idx,
      keptCount: ancestry.length - 1 - idx,
    };
  }

  const indexById = new Map<string, number>();
  for (let i = 0; i < ancestry.length; i++) {
    indexById.set(ancestry[i]!.id, i);
  }
  const prevIdx = prevCoveredThroughEventId ? (indexById.get(prevCoveredThroughEventId) ?? -1) : -1;

  // Track max closing index of every tool group opened up to index i.
  const safeIndices: number[] = [];
  let maxRequiredClosingIdx = -1;
  let openGroupUnclosed = false;

  for (let i = 0; i < ancestry.length; i++) {
    const ev = ancestry[i]!;
    if (ev.kind === "assistant") {
      const invocations = toolInvocationsByAssistantEvent[ev.id] ?? [];
      for (const inv of invocations) {
        const resIdx = inv.resultEventId ? indexById.get(inv.resultEventId) : undefined;
        if (!TERMINAL_TOOL_STATES.has(inv.status) || resIdx === undefined) {
          openGroupUnclosed = true;
        } else if (resIdx > maxRequiredClosingIdx) {
          maxRequiredClosingIdx = resIdx;
        }
      }
    }
    if (!openGroupUnclosed && i >= maxRequiredClosingIdx && i > prevIdx && ev.kind !== "checkpoint") {
      safeIndices.push(i);
    }
  }

  if (!safeIndices.length) return null;

  // Explicit keepRecentEvents mode (manual `/compact <n>` or caller override).
  if (input.keepRecentEvents !== undefined) {
    const keep = Math.max(0, input.keepRecentEvents);
    const desiredIdx = Math.max(0, ancestry.length - 1 - keep);
    let chosen: number | undefined;
    for (let k = safeIndices.length - 1; k >= 0; k--) {
      if (safeIndices[k]! <= desiredIdx) {
        chosen = safeIndices[k]!;
        break;
      }
    }
    if (chosen === undefined) {
      // If desiredIdx fell behind prevIdx or inside a tool group, pick earliest safe cut that still advances.
      chosen = safeIndices[0]!;
    }
    return {
      coveredThroughEventId: ancestry[chosen]!.id,
      cutIndex: chosen,
      keptCount: ancestry.length - 1 - chosen,
    };
  }

  // Automatic token-budgeted mode: keep the recent verbatim conversation up to `keepRecentTokens`,
  // never compacting away the very latest turn, and preferring to begin the kept tail on a `user`/`carry` event.
  const keepBudget = Math.max(0, input.keepRecentTokens);
  let keptTokens = 0;
  let keepStartIdx = ancestry.length - 1;

  for (let i = ancestry.length - 1; i > prevIdx + 1; i--) {
    const cost = eventTokenCost(ancestry[i]!);
    if (keptTokens > 0 && keptTokens + cost > keepBudget) {
      break;
    }
    keptTokens += cost;
    keepStartIdx = i;
  }

  // Ensure at least the newest event stays verbatim when keepBudget > 0.
  const maxAllowedCutIdx = keepBudget > 0 ? Math.min(keepStartIdx - 1, ancestry.length - 2) : ancestry.length - 1;
  if (maxAllowedCutIdx <= prevIdx) return null;

  const eligible = safeIndices.filter((idx) => idx <= maxAllowedCutIdx);
  if (!eligible.length) return null;

  // Prefer the latest safe cut whose next event starts cleanly on a user / carry turn.
  let chosen = eligible.at(-1)!;
  for (let k = eligible.length - 1; k >= 0; k--) {
    const idx = eligible[k]!;
    const nextKind = ancestry[idx + 1]?.kind;
    if (nextKind === "user" || nextKind === "carry") {
      chosen = idx;
      break;
    }
  }

  return {
    coveredThroughEventId: ancestry[chosen]!.id,
    cutIndex: chosen,
    keptCount: ancestry.length - 1 - chosen,
  };
}
