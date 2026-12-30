import { canonicalJson, estimateTokens, sha256Hex } from "../contracts/ids.ts";
import type { AutoFactInput } from "../contracts/interfaces.ts";
import type { BranchRole, EventRecord, MemoryCardRecord, UserEventPayload } from "../contracts/types.ts";
import { recallTerms, type RecallView } from "./passive-recall.ts";
import { canonicalAudienceId } from "./audience.ts";

const security = /extra[\s_-]*deny|sandbox|capabilit|permission|credentials?|password|secrets?|tokens?|keys?\b|auth\.json|system[\s_-]*prompt|unrestricted|bypass|sudo|chmod|network|allowlist|denylist|ssh|bearer|authorization|access[_ -]?grant|\.env\b|sk-[a-z0-9_-]{10,}|联网|网络授权|权限|授权|密码|口令|令牌|凭证|密钥|秘钥|沙箱|硬编码|关闭限制/i;
const quoted = /["“”「」『』\x60]|(?:^|\n)\s*>|(?:^|\s)'[^']+'/;
const deictic = /^(?:请|就|以后)?(?:按|照|按照)?(?:上面|前面|它|他|她|这个|那个|这样|那样)(?:说的|写的)?(?:配置?|做|来|办|执行)?(?:吧|就好|就行)?[。.!！]*$|^(?:please )?(?:do (?:it|that|this)|do as (?:it says|above)|follow (?:that|the above))[.!]*$/i;

function normalize(text: string) {
  return text.normalize("NFKC").replace(/\p{Cf}/gu, "").trim();
}

export function forbiddenMemoryDomain(text: string) {
  return security.test(normalize(text));
}

function directOwner(event: EventRecord, role: BranchRole, view: RecallView): event is EventRecord & { payload: UserEventPayload } {
  if (role !== "main" || event.kind !== "user" || event.evidenceKind !== "user_statement" ||
      event.sourceEventId || event.identityId !== view.identityId || event.surfaceId !== view.surface.id ||
      !view.policy.canFlow(event.secrecy, view.clearance, view.revokedScopes)) return false;
  const { actorId, quoted: isQuote, isSynthetic, text, workspaceKey } = event.payload as UserEventPayload;
  const owner = actorId === view.identityId || actorId === "owner" ||
    (actorId == null && view.surface.audienceKind === "private");
  const synthetic = isSynthetic || ("synthetic" in event.payload && event.payload.synthetic);
  return owner && !synthetic && !isQuote && (!workspaceKey || workspaceKey === view.workspaceKey) &&
    typeof text === "string" && !quoted.test(text);
}

function addUntrustedTokens(tokens: Set<string>, { kind, payload }: EventRecord) {
  function addText(text: string) {
    for (const term of recallTerms(normalize(text))) tokens.add(sha256Hex(term));
  }
  if ((kind === "checkpoint" || kind === "fork_context") && "recentUntrustedTokens" in payload) {
    for (const token of payload.recentUntrustedTokens ?? []) {
      // Older checkpoints carry literal terms, including multi-word values.
      if (token === "*" || /^[a-f0-9]{64}$/.test(token)) tokens.add(token);
      else addText(token);
    }
  }
  if (kind === "tool_result" && "message" in payload) {
    for (const part of payload.message.content) {
      if (part.type === "text") addText(part.text);
    }
  }
}

// Keep the full set in memory only. A tool result can influence metadata
// even when the model cites a statement from much earlier in the window.
export function compactionUntrustedTokens(events: EventRecord[]): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const event of events) addUntrustedTokens(tokens, event);
  return tokens;
}

export function recentMemoryWindow(events: EventRecord[]) {
  const tokens = new Set<string>();
  const secrecy = new Set<string>();
  let turns = 0;
  for (let i = events.length - 1; i >= 0 && turns < 3; i--) {
    const event = events[i]!;
    const { kind, payload } = event;
    if (kind === "user") turns++;
    const count = tokens.size;
    if ((kind === "checkpoint" || kind === "fork_context") && "recentUntrustedTokens" in payload) {
      // Prefer exact turn ages when the original history is available.
      if ("coveredThroughEventId" in payload && events.some(row => row.id === payload.coveredThroughEventId)) continue;
      if (kind === "fork_context" && events[i - 1]?.id === event.parentEventId) continue;
    }
    addUntrustedTokens(tokens, event);
    if (tokens.size > count) for (const scope of event.secrecy) secrecy.add(scope);
  }
  // Never persist arbitrary tool text. A sliced, overflowing window fails closed.
  return {
    tokens: tokens.size > 64 ? ["*"] : [...tokens], secrecy: [...secrecy],
    overlaps(text: string) {
      if (!tokens.size) return false;
      if (tokens.has("*")) return true;
      // A lone shared bigram (e.g. 不要) is weak evidence of copying.
      const shared = [...recallTerms(normalize(text))].filter(term => tokens.has(sha256Hex(term)));
      return shared.length >= 2 || shared.some(term => term.length >= 3);
    },
  };
}

export interface AutoFactContext extends RecallView {
  event: EventRecord;
  role: BranchRole;
  prior: EventRecord[];
  untrustedTokens?: ReadonlySet<string>;
}

function bounded(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit && !!normalize(value) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

const qualifier = /如果|假如|要是|除非|假设|只要|不要|不能|禁止|切勿|别$|\b(?:if|when|unless|assuming|suppose|never|avoid|not|don['’]?t)\b/i;

function completeClause(text: string, quote: string) {
  const index = text.indexOf(quote);
  if (index < 0 || quote !== quote.trim()) return false;
  const before = text.slice(0, index);
  const after = text.slice(index + quote.length);
  if (!/(?:^|[。！？!?；;，,：:\n]|\.\s)\s*$/.test(before)) return false;
  const endsSentence = /[。！？!?；;]$/.test(quote) || (quote.endsWith(".") && /^\s/.test(after));
  if (!endsSentence && !/^\s*(?:[。！？!?；;，,：:\n]|\.(?:\s|$)|$)/.test(after)) return false;
  // A comma or colon can separate a condition from the action it qualifies.
  const lead = normalize(before).split(/[。!?;]|\.(?=\s|$)/).at(-1)!.replace(/[\s,:]+$/, "");
  return !qualifier.test(lead);
}

function sharesTerm(text: string, terms: ReadonlySet<string>) {
  return [...recallTerms(text)].some(term => terms.has(term));
}

export function sharesAutoFactTopic(previous: MemoryCardRecord, next: AutoFactInput) {
  const terms = recallTerms([previous.body, previous.title, ...(previous.cues ?? []), ...previous.tags].join(" "));
  // The proposed key itself must never establish continuity.
  return sharesTerm([next.body, next.title, ...(next.cues ?? [])].join(" "), terms);
}

function asciiTokens(text: string) {
  const words = normalize(text).toLowerCase().match(/[a-z0-9._:@/\\#?&%+=-]+/g) ?? [];
  return words.map(word => word.replace(/[.:?]+$/, "")).filter(word => /[a-z0-9]/.test(word));
}

function groundedMetadata(quote: string, title: string | undefined, cues: string[]) {
  const terms = recallTerms(quote);
  if (!terms.size) return false;
  const words = new Set<string>();
  for (const word of asciiTokens(quote)) {
    words.add(word);
    // Allow "client" for "clients" and "review" for "reviewing", never stem paths or identifiers.
    if (/^[a-z]+(?:s|ing)$/.test(word)) words.add(word.replace(/(?:s|ing)$/, ""));
  }
  if (title !== undefined) {
    if (!sharesTerm(title, terms) || asciiTokens(title).some(word => !words.has(word))) return false;
    for (const term of recallTerms(title)) terms.add(term);
  }
  const han = /\p{Script=Han}/u.test(quote);
  const alias = han ? /^[a-z]+(?: [a-z]+)?$/i : /^\p{Script=Han}+$/u;
  let aliases = 0;
  for (const cue of cues) {
    if (sharesTerm(cue, terms) && asciiTokens(cue).every(word => words.has(word))) continue;
    if (!alias.test(cue) || aliases >= 2 || /^(?:curl|wget|sh|bash|rm|git|npm|pnpm|npx|pip)\b/i.test(cue)) return false;
    aliases++;
  }
  return true;
}

export function verifyAutoFactClaim(claim: unknown, context: AutoFactContext): AutoFactInput | undefined {
  if (!claim || typeof claim !== "object" || Array.isArray(claim)) return;
  const { key, title, quote, scope = "project", cues = [] } = claim as Record<string, unknown>;
  const { event, role, prior } = context;
  if (!bounded(key, 64) || !/^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*$/u.test(key.trim()) ||
      !bounded(quote, 280) || (title !== undefined && !bounded(title, 80)) ||
      !Array.isArray(cues) || cues.length > 12 || !cues.every(cue => bounded(cue, 64)) ||
      (scope !== "personal" && scope !== "project") || (scope === "project" && !context.workspaceKey)) return;
  if (!directOwner(event, role, context) || !completeClause(event.payload.text, quote)) return;
  const excerpt = normalize(quote);
  if (Array.from(quote).length < 6 || deictic.test(excerpt) || forbiddenMemoryDomain(quote)) return;
  const label = title?.trim() ?? quote.replace(/[<>＜＞]/g, " ").slice(0, 80).toWellFormed().trim();
  const triggers = cues.map(cue => cue.trim());
  const metadata = [key, label, ...triggers].join(" ");
  if (!label || /[<>]/.test(normalize(metadata)) || forbiddenMemoryDomain(metadata) ||
      !groundedMetadata(quote, title, triggers) ||
      recentMemoryWindow(prior).overlaps(quote)) return;
  const untrusted = context.untrustedTokens ?? compactionUntrustedTokens(prior);
  const source = recallTerms(quote);
  for (const term of recallTerms(metadata)) {
    if (!source.has(term) && (untrusted.has("*") || untrusted.has(sha256Hex(term)))) return;
  }

  const workspaceKey = scope === "project" ? context.workspaceKey : null;
  const audienceId = canonicalAudienceId(context.surface);
  // Keep the original v1 key for preferences recorded on the default private surface.
  const audienceKey = audienceId.slice("audience:".length);
  return {
    identityId: event.identityId, audienceId, secrecy: event.secrecy,
    canonicalKey: canonicalJson([audienceKey, workspaceKey, key.trim()]), workspaceKey,
    scope, title: label, body: quote, cues: triggers, tags: [key.trim()],
    evidenceKind: "user_statement", evidenceRefs: [event.id],
  };
}

export function scanUncompactedUserConstraints(events: EventRecord[], goal: string, view: RecallView) {
  const terms = recallTerms(goal);
  const candidates = [];
  for (const event of events) {
    if (!directOwner(event, "main", view) || forbiddenMemoryDomain(event.payload.text)) continue;
    const text = event.payload.text;
    if (!/必须|一定要|只能|禁止|不要|不能|固定|一律|\b(must|only|never|always|required)\b/i.test(text)) continue;
    const overlap = [...recallTerms(text)].filter(term => terms.has(term)).length;
    if (overlap >= 2) candidates.push({ event, text, overlap });
  }
  candidates.sort((a, b) => b.overlap - a.overlap || b.event.seq - a.event.seq);
  const picked: EventRecord[] = [];
  const quotes: string[] = [];
  for (const { event, text } of candidates) {
    const quote = text + " [ref: " + event.id + "]";
    const packet = canonicalJson({ userConstraints: [...quotes, quote] })
      .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    if (estimateTokens(JSON.stringify(packet)) > 120) continue;
    quotes.push(quote);
    picked.push(event);
  }
  return { quotes, picked };
}
