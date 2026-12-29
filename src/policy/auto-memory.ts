import { canonicalJson, estimateTokens, sha256Hex } from "../contracts/ids.ts";
import type { AutoFactInput } from "../contracts/interfaces.ts";
import type { BranchRole, EventRecord, UserEventPayload } from "../contracts/types.ts";
import { recallTerms, type RecallView } from "./passive-recall.ts";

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

export function recentMemoryWindow(events: EventRecord[]) {
  const tokens = new Set<string>();
  const secrecy = new Set<string>();
  function addText(text: string) {
    for (const term of recallTerms(normalize(text))) tokens.add(sha256Hex(term));
  }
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
}

function bounded(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit && !!normalize(value) && !/\p{Cc}/u.test(value);
}

export function verifyAutoFactClaim(claim: unknown, context: AutoFactContext): AutoFactInput | undefined {
  if (!claim || typeof claim !== "object" || Array.isArray(claim)) return;
  const { key, title, body, quote, scope = "project", cues = [] } = claim as Record<string, unknown>;
  const { event, role, prior } = context;
  if (!bounded(key, 64) || !bounded(title, 80) || !bounded(body, 280) ||
      !Array.isArray(cues) || cues.length > 12 || !cues.every(cue => bounded(cue, 64)) ||
      (scope !== "personal" && scope !== "project") || (scope === "project" && !context.workspaceKey)) return;
  if (!directOwner(event, role, context) || typeof quote !== "string" || !event.payload.text.includes(quote)) return;
  const excerpt = normalize(quote);
  if ((excerpt.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 6 || deictic.test(excerpt)) return;
  if (forbiddenMemoryDomain(quote) || forbiddenMemoryDomain(title + " " + body) ||
      recentMemoryWindow(prior).overlaps([quote, title, body, ...cues].join(" "))) return;

  const workspaceKey = scope === "project" ? context.workspaceKey : null;
  return {
    identityId: event.identityId, audienceId: event.surfaceId, secrecy: event.secrecy,
    canonicalKey: canonicalJson([event.surfaceId, workspaceKey, key.trim()]), workspaceKey,
    scope, title: title.trim(), body: body.trim(), cues: cues.map(cue => cue.trim()), tags: [key.trim()],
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
