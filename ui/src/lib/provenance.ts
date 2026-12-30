import type { EvidenceKind, RecalledMemory } from "../api/types.ts";

/**
 * Provenance may not be promoted, not even in wording: something Ithaca
 * inferred is a guess (`我猜`), never a memory (`想起`).
 */
export type FootnoteVerb = "想起" | "我猜" | "依据";

export function footnoteVerb(kind: EvidenceKind | string): FootnoteVerb {
  if (kind === "user_statement" || kind === "user_confirmation") return "想起";
  if (kind === "model_inference") return "我猜";
  return "依据";
}

export function footnoteLabel(memory: Pick<RecalledMemory, "title" | "evidenceKind">): string {
  return `${footnoteVerb(memory.evidenceKind)}：${memory.title}`;
}

export function provenanceBadge(kind: EvidenceKind | string): string {
  switch (kind) {
    case "user_statement":
      return "你说过";
    case "user_confirmation":
      return "你确认过";
    case "tool_observation":
      return "工具观察";
    case "execution_receipt":
      return "执行回执";
    case "model_inference":
      return "我的推测";
    default:
      return String(kind);
  }
}

export function scopeLabel(scope: string): string {
  switch (scope) {
    case "personal":
      return "关于你";
    case "project":
      return "关于这里";
    case "working":
      return "手头";
    case "public":
      return "公开";
    default:
      return scope;
  }
}
