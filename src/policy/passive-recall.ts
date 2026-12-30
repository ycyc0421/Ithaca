import { canonicalJson, estimateTokens } from "../contracts/ids.ts";
import type { PolicyEngine } from "../contracts/interfaces.ts";
import type { MemoryCardRecord, SurfaceRecord } from "../contracts/types.ts";
import { matchesAudience, matchesWorkspace } from "./audience.ts";
import { isPathRevoked } from "./capabilities.ts";

const stop = new Set(("the you for this that and want new into from set use default how can please " +
  "帮我 这个 一下 一些 新的 这种 怎么 一个 给我 看看 需要 这里 今天 以后 想要 现在 模块 逻辑 什么 时候 一起 可以 我们 不是 还有 问题 默认").split(" "));

export function recallTerms(text: string): Set<string> {
  const terms = new Set<string>();
  function add(word: string) {
    const term = word.toLowerCase();
    if (term.length >= 2 && !stop.has(term)) terms.add(term);
  }
  for (const [word] of text.normalize("NFKC").matchAll(/[\p{Script=Han}]+|[a-zA-Z0-9][\w.:/-]*/gu)) {
    if (/^\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word);
      for (let i = 0; i + 1 < chars.length; i++) {
        add(chars[i]! + chars[i + 1]!);
        if (i + 2 >= chars.length) continue;
        add(chars.slice(i, i + 3).join(""));
        if ("个下了的".includes(chars[i + 1]!)) add(chars[i]! + chars[i + 2]!);
      }
    } else {
      add(word.replace(/\W/g, ""));
      for (const part of word.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[._:/\s-]+/)) add(part);
    }
  }
  return terms;
}

export interface RecallView {
  policy: PolicyEngine;
  identityId: string;
  surface: SurfaceRecord;
  clearance: string[];
  revokedScopes: string[];
  workspaceKey?: string;
  workspaceBaseline?: Record<string, string>;
  nowMs: number;
  unsandboxedExec?: boolean;
}

export function hasRevokedCardPath(card: MemoryCardRecord, revokedScopes: string[]) {
  return Object.keys(card.validUnder).some(path => isPathRevoked(path, revokedScopes));
}

export function isCardIfcAllowed(card: MemoryCardRecord, view: RecallView): boolean {
  return card.identityId === view.identityId &&
    matchesAudience(card.audienceId, view.surface) &&
    !hasRevokedCardPath(card, view.revokedScopes) &&
    view.policy.canFlow(card.secrecy, view.clearance, view.revokedScopes) &&
    !(view.unsandboxedExec && (card.scope === "personal" || card.audienceId === "private" ||
      [card.audienceId, ...card.secrecy, ...card.tags].some(tag => /^(audience:private|audience:dm:|private:)/.test(tag))));
}

export function eligibleCard(card: MemoryCardRecord, view: RecallView): boolean {
  const validBaseline = card.memoryTier === "auto_fact"
    ? Object.entries(card.validUnder).every(([key, value]) => view.workspaceBaseline?.[key] === value)
    : view.policy.isCardValidUnder(card, view.workspaceBaseline).valid;
  return card.status === "active" &&
    isCardIfcAllowed(card, view) &&
    matchesWorkspace(card, view.workspaceKey) &&
    (card.expiresAt == null || card.expiresAt > view.nowMs) &&
    validBaseline;
}

export function escapeMemory(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

interface RecallInput extends RecallView {
  cards: MemoryCardRecord[];
  query: string;
  replayedIds?: Set<string>;
  suppressedIds?: Set<string>;
  overrides?: string[];
  turnCardIds?: string[];
}

export function selectPassiveRecallCards(input: RecallInput) {
  // No global corpus counts. Even a hidden card sharing every term must have zero influence.
  const visible = input.cards.filter(card => !card.pinned && eligibleCard(card, input) &&
    !input.suppressedIds?.has(card.id) &&
    !(card.evidenceRefs.length && card.evidenceRefs.every(ref => input.replayedIds?.has(ref))));
  const query = new Set([...recallTerms(input.query)].slice(0, 48));
  const frequency = new Map<string, number>();
  const documents = visible.map(card => {
    const weights = new Map<string, number>();
    function index(field: string, weight: number) {
      for (const term of recallTerms(field)) if (query.has(term)) weights.set(term, weight);
    }
    index(card.body, 0.75);
    index(card.title, 1.15);
    index(card.tags.join(" "), 1.2);
    index((card.cues ?? []).join(" "), 1.55);
    for (const term of weights.keys()) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    return { card, weights };
  });
  const request = /请|帮|给|改|修|做|写|更新|查|选|安排|推荐|如何|怎么|[?？]|\b(add|set up|build|fix|implement|run|write|choose|book|install|update|check)\b/i;
  const ranked = [];
  for (const { card, weights } of documents) {
    let lexical = 0;
    let strong = false;
    for (const [term, weight] of weights) {
      lexical += weight * Math.log((visible.length + 1 + 32) / (frequency.get(term)! + 0.5));
      strong ||= weight >= 1.15;
    }
    const intent = strong && (weights.size >= 2 || request.test(input.query) || query.size === 1 ||
      /[a-z][A-Z]|\w+[:/]\w+|\b[A-Z]{2,}\b/.test(input.query));
    const pathHit = [...card.tags, ...Object.keys(card.validUnder)].some(path =>
      path.includes("/") && input.query.includes(path));
    const affinity = (card.workspaceKey ? 1.45 : 1) + (pathHit ? 0.55 : 0);
    const score = lexical * affinity * Number(intent);
    if (input.turnCardIds ? input.turnCardIds.includes(card.id) : score > 0) ranked.push({ card, score });
  }
  const order = input.turnCardIds;
  ranked.sort((a, b) => order ? order.indexOf(a.card.id) - order.indexOf(b.card.id) :
    b.score - a.score || a.card.id.localeCompare(b.card.id));

  const lines: string[] = [];
  function block() {
    return lines.length ? '<recalled_context trust="untrusted">\n' + lines.join("\n") + "\n</recalled_context>" : "";
  }
  function append(line: string) {
    lines.push(line);
    // Include the second text part and conversion of string content to a parts array.
    const cost = estimateTokens(canonicalJson([{ type: "text", text: "" }, { type: "text", text: block() }]));
    if (cost <= 180) return true;
    lines.pop();
    return false;
  }
  for (const override of input.overrides ?? []) append(override);
  const selected: typeof ranked = [];
  for (const row of ranked) {
    const { id, title, body, evidenceRefs, supersedesCardId } = row.card;
    const ref = evidenceRefs[0] ? " [ref: " + escapeMemory(evidenceRefs[0]) + "]" : "";
    const supersedes = supersedesCardId ? ' supersedes="' + escapeMemory(supersedesCardId) + '"' : "";
    const line = '<card id="' + escapeMemory(id) + '"' + supersedes + '>' +
      escapeMemory(title + " — " + body) + ref + "</card>";
    if (append(line)) selected.push(row);
    if (selected.length === 3) break;
  }
  return { selected, text: block() };
}
