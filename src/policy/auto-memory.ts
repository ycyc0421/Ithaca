import { canonicalJson, estimateTokens } from "../contracts/ids.ts";
import type { AutoFactInput } from "../contracts/interfaces.ts";
import type { BranchRole, EventRecord, MemoryCardRecord, UserEventPayload } from "../contracts/types.ts";
import { eligibleCard, recallTerms, type RecallView } from "./passive-recall.ts";

// Only harness-owned vocabulary can become a preference. Model text, paths,
// titles, scope, aliases and instructions are never copied from a candidate.
const slots = {
  tests: { cues: ["测试", "单测", "回归用例", "tests", "test", "testing", "test runner", "test framework"],
    values: ["node:test", "vitest", "pytest", "bun test", "jest"] },
  pkg: { cues: ["包管理器", "安装依赖", "依赖", "package manager", "dependencies", "install"],
    values: ["pnpm", "npm", "yarn", "bun"] },
  docs: { cues: ["文档", "注释", "docs", "documentation", "comments", "readme"],
    values: ["中文", "英文", "chinese", "english"] },
  indent: { cues: ["缩进", "indent", "indentation", "indents"],
    values: ["两格", "四格", "两个空格", "四个空格", "tab", "tabs", "2 spaces", "4 spaces", "two spaces", "four spaces"] },
  format: { cues: ["格式化", "排版", "format", "formatting", "formatter"],
    values: ["prettier", "biome"] },
  reply: { cues: ["回复", "回答", "reply", "replies", "responses", "respond"],
    values: ["中文", "英文", "chinese", "english"] },
  seat: { cues: ["选座", "座位", "订机票", "坐飞机", "航班", "靠窗", "过道", "seat", "seats", "flight", "flights"],
    values: ["靠窗", "靠过道", "过道", "window", "aisle"] },
} as const;

type Slot = keyof typeof slots;
const slotNames = Object.keys(slots) as Slot[];
const values = new Set(slotNames.flatMap(slot => [...slots[slot].values]));
const security = /extra[\s_-]*deny|sandbox|capabilit|permission|credentials?|password|secrets?|tokens?|keys?\b|auth\.json|system[\s_-]*prompt|unrestricted|bypass|sudo|chmod|network|allowlist|denylist|ssh|bearer|authorization|access[_ -]?grant|\.env\b|sk-[a-z0-9_-]{10,}|联网|网络授权|权限|授权|密码|口令|令牌|凭证|密钥|秘钥|沙箱|硬编码|关闭限制/i;
const uncertain = /[?？🙃🙄]|这次|暂时|仅限|临时|仅这个|先随便|试一轮|假如|假设|如果|比如|例如|举例|也许|要不|考虑|他说|她说|同事说|照它|按上面|按文档|真不错|是是是|\b(if|maybe|suppose|example|imagine|hypothetically|temporarily|this time|just once|instead of me|said|says|suggests|should we|could we|just for|for now|for today|once|one-off)\b/i;
const quoted = /["“”「」『』\x60]|(?:^|\n)\s*>|(?:^|\s)'[^']+'/;
const repo = /仓库|项目|这库|这边|\b(repo|repository|project)\b/i;
const decision = /以后|一直|所有项目|统一|一律|改用|改成|固定|从今往后|一般选|喜欢|偏好|默认|总是|习惯|\b(always|prefer|default|switch|from now on)\b/i;

function normalize(text: string) {
  return text.normalize("NFKC").replace(/\p{Cf}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

export function forbiddenMemoryDomain(text: string) {
  return security.test(text.normalize("NFKC").replace(/\p{Cf}/gu, ""));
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
    !quoted.test(text) && !forbiddenMemoryDomain(text) && !uncertain.test(text);
}

function matchesValue(text: string, value: string) {
  if (/^\p{Script=Han}/u.test(value)) return text.includes(value);
  const literal = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("(?<![a-z0-9])" + literal + "(?![a-z0-9])").test(text);
}

export function recentMemoryWindow(events: EventRecord[]) {
  const tokens = new Set<string>();
  const recalled = new Set<string>();
  const secrecy = new Set<string>();
  let turns = 0;
  for (let i = events.length - 1; i >= 0 && turns < 3; i--) {
    const event = events[i]!;
    const { kind, payload } = event;
    const count = tokens.size;
    if (kind === "user") turns++;
    if (kind === "assistant" && "recalledCardIds" in payload) {
      for (const id of payload.recalledCardIds ?? []) recalled.add(id);
    }
    if ((kind === "checkpoint" || kind === "fork_context") && "recentUntrustedTokens" in payload) {
      // Full ancestry gives exact turn ages. Use the bounded snapshot for sliced histories.
      if (kind === "checkpoint" && "coveredThroughEventId" in payload &&
          events.some(row => row.id === payload.coveredThroughEventId)) continue;
      if (kind === "fork_context" && event.parentEventId && events[i - 1]?.id === event.parentEventId) continue;
      for (const token of payload.recentUntrustedTokens ?? []) tokens.add(normalize(token));
    }
    if (kind === "tool_result" && "message" in payload) {
      const text = normalize(payload.message.content.flatMap(part => part.type === "text" ? [part.text] : []).join(" "));
      // Keep only values the grammar could ever admit. Flooding a README cannot
      // evict relevant values, and credentials never enter checkpoint metadata.
      for (const value of values) if (matchesValue(text, value)) tokens.add(value);
    }
    if (tokens.size > count) for (const scope of event.secrecy) secrecy.add(scope);
  }
  return { tokens: [...tokens].slice(0, 64), recalled, secrecy: [...secrecy] };
}

export interface AutoFactContext extends RecallView {
  event: EventRecord;
  role: BranchRole;
  prior: EventRecord[];
  afterEventIds?: Set<string>;
}

// Compile anchored, closed-vocabulary forms once. No untrusted string
// participates in regular-expression construction.
const grammar = slotNames.map(slot => {
  const fields = slots[slot];
  const cues = "(?:" + fields.cues.join("|") + ")";
  const choices = "(" + fields.values.join("|") + ")";
  const compactValues = choices.replaceAll(" ", "");
  return {
    slot, fields,
    zh: new RegExp("^" + cues + "(?:我|一般|以后|就|统一|一律|都|默认|喜欢|偏好|一直|优先)*" +
      "(?:使用|改用|改成|改回|用|固定|走|交给|选|坐|选择|设为)?" + compactValues + "(?:吧|了)?$"),
    forward: new RegExp("^(?:use|prefer|switch to) (?:an? )?" + choices +
      " (?:for |as (?:the |my |our )?)?" + cues + "$"),
    reverse: new RegExp("^(?:my |our |the |default )?" + cues + " (?:is |should be |in |use |with |to )?" + choices + "$"),
    compact: new RegExp("^(?:our |my )?" + choices + " is (?:our |my |the )?(?:default )?" + cues + "$"),
  };
});

function parseClause(clause: string, forCompact: boolean) {
  const text = normalize(clause);
  const zh = text.replace(/\s+/g, "")
    .replace(/^(?:咱们|我|请|从今往后|以后|所有项目|这个仓库|这个项目|本项目|本仓库|这库|这边|一直习惯|偏好|喜欢|默认|写|的)+/, "");
  const english = text.replace(/^(?:please |i |from now on |always |in this (?:repo|project) |for this (?:repo|project) )+/, "")
    .replace(/ (?:in|for) this (?:repo|project|repository)$/, "");
  for (const rule of grammar) {
    const match = rule.zh.exec(zh) ?? rule.forward.exec(english) ?? rule.reverse.exec(english) ??
      (forCompact ? rule.compact.exec(english) : null);
    const candidate = match?.[1]?.replaceAll(" ", "");
    const usePackage = rule.slot === "pkg" && (repo.test(text) || /always/.test(text));
    const value = rule.fields.values.find(option =>
      option.replaceAll(" ", "") === candidate || (usePackage && (english === "use " + option || english === "prefer " + option)));
    if (value) return { slot: rule.slot, value };
  }
}

function preference(event: EventRecord, slot: Slot, value: string, workspaceKey?: string): AutoFactInput {
  const cues = [...slots[slot].cues];
  return {
    identityId: event.identityId, audienceId: event.surfaceId, secrecy: event.secrecy,
    canonicalKey: canonicalJson([event.surfaceId, workspaceKey ?? null, slot]), workspaceKey: workspaceKey ?? null,
    scope: workspaceKey ? "project" : "personal", title: cues[0] + " · " + value, body: slot + " = " + value,
    cues, tags: [slot], evidenceKind: "user_statement", evidenceRefs: [event.id],
  };
}

function extract(context: AutoFactContext, forCompact: boolean): AutoFactInput[] {
  const { event, role, prior, workspaceKey } = context;
  if (!directOwner(event, role, context)) return [];
  const taint = recentMemoryWindow(prior).tokens;
  const facts = new Map<string, AutoFactInput | null>();
  for (const sentence of event.payload.text.normalize("NFKC").split(/[。.!！;\n]/)) {
    const durable = repo.test(sentence) || decision.test(sentence);
    if (!durable && !(forCompact && /\bis (?:our|my)\b/i.test(sentence))) continue;
    const global = /所有项目|\ball projects\b/i.test(sentence);
    for (const clause of sentence.split(/[,，、]|(?:\s+and\s+)|并且/i)) {
      const parsed = parseClause(clause, forCompact);
      if (!parsed) continue;
      const { slot, value } = parsed;
      const scoped = !global && (repo.test(sentence) || (slot !== "reply" && slot !== "seat"));
      if ((scoped && !workspaceKey) || taint.includes(value)) continue;
      const fact = preference(event, slot, value, scoped ? workspaceKey : undefined);
      const key = fact.canonicalKey;
      facts.set(key, facts.has(key) ? null : fact);
    }
  }
  return [...facts.values()].filter(fact => fact !== null);
}

export function extractZeroLlmAutoFact(context: AutoFactContext) {
  return extract(context, false);
}

export function verifyAutoFactClaim(claim: unknown, context: AutoFactContext): AutoFactInput | undefined {
  if (!claim || typeof claim !== "object" || Array.isArray(claim)) return;
  const { slot, value, quote } = claim as Record<string, unknown>;
  if (Object.keys(claim).some(field => !["slot", "value", "quote"].includes(field))) return;
  if (typeof slot !== "string" || typeof value !== "string" || typeof quote !== "string" ||
      !("text" in context.event.payload) || context.event.payload.text !== quote) return;
  return extract(context, true).find(fact => fact.tags?.[0] === slot && fact.body === slot + " = " + normalize(value));
}

export function detectAutoFactRetraction(context: AutoFactContext, cards: MemoryCardRecord[]) {
  const { event, role, prior, afterEventIds } = context;
  const suppressForCurrentTurnOnly = new Set<string>();
  if (!directOwner(event, role, context)) return { suppressForCurrentTurnOnly };
  const text = normalize(event.payload.text);
  if (/别忘|不要忘|don't forget/.test(text)) return { suppressForCurrentTurnOnly };
  const generic = /^(?:算了)?[,， ]*(?:以后)?(?:别|不要|不用|别再)(?:再)?(?:这么|这样|那么)(?:搞|做|配|弄)了?[。.!！]*$|^(?:forget (?:that|it)|don't do that(?: again)?)[.!]*$/.test(text);
  if (!generic && !/忘掉|忘记|撤回|取消|不再|以后别|以后不用|别再|别用|以后不要|不要用|不用了|\b(forget|retract|stop using|no longer|don't do that)\b/.test(text)) {
    return { suppressForCurrentTurnOnly };
  }
  const { recalled, tokens } = recentMemoryWindow(prior);
  const active = cards.filter(card =>
    eligibleCard(card, context) &&
    !card.evidenceRefs.some(ref => afterEventIds?.has(ref)));
  const named = active.filter(card => [card.title, ...card.tags, ...(card.cues ?? []), card.body.split(" = ")[1]]
    .some(term => term && matchesValue(text, normalize(term))));
  const hot = active.filter(card => recalled.has(card.id));
  const targets = named.length || !generic ? named : hot;
  const ambiguous = generic && !named.length && recalled.size > 1;
  const target = !ambiguous && targets.length === 1 ? targets[0] : undefined;
  if (target?.memoryTier === "auto_fact") {
    const change = /(?:改回|改用|换成|switch to)\s*([^。.!]+)[。.!]*$/.exec(text);
    if (!change) return { retractCardId: target.id, suppressForCurrentTurnOnly };
    // A reversal with a proposed replacement is atomic. An ungrounded or
    // recently exposed value must not silently delete the previous decision.
    const slot = slotNames.find(name => target.tags.includes(name));
    const value = change[1]!.trim();
    if (slot && slots[slot].values.some(option => option === value) &&
        !tokens.includes(value)) {
      const replacement = preference(event, slot, value, target.workspaceKey ?? undefined);
      if (replacement.canonicalKey === target.canonicalKey) {
        return { replacement: { ...replacement, supersedesCardId: target.id }, suppressForCurrentTurnOnly };
      }
    }
  }
  for (const card of [...hot, ...named]) suppressForCurrentTurnOnly.add(card.id);
  return { suppressForCurrentTurnOnly };
}

export function scrubRetractedAutoFacts<
  T extends {
    summary: string;
    rescuedConstraints: string[];
    keyDecisions: string[];
    userIntentVerbatim: string[];
  },
>(parsed: T, removedCards: MemoryCardRecord[], activeCards: MemoryCardRecord[]): T {
  const activeValues = new Set(
    activeCards
      .filter(card => card.status === "active" && card.memoryTier === "auto_fact")
      .map(card => `${card.canonicalKey ?? ""}|${normalize(card.body.split(" = ")[1] ?? "")}`),
  );
  const retiredValues = new Set<string>();
  for (const card of removedCards) {
    if (card.memoryTier !== "auto_fact") continue;
    const rawVal = normalize(card.body.split(" = ")[1] ?? "");
    if (!rawVal) continue;
    if (activeValues.has(`${card.canonicalKey ?? ""}|${rawVal}`)) continue;
    retiredValues.add(rawVal);
  }
  if (!retiredValues.size) return parsed;

  const mentionsRetired = (line: string) => {
    const norm = normalize(line);
    for (const val of retiredValues) {
      if (matchesValue(norm, val)) return true;
    }
    return false;
  };

  const keptSentences = parsed.summary
    .split(/(?<=[。.!！;\n])\s*/)
    .map(part => part.trim())
    .filter(part => part.length > 0 && !mentionsRetired(part));
  const summary = keptSentences.length > 0
    ? keptSentences.join(" ")
    : "Earlier retracted preferences omitted from checkpoint summary.";

  return {
    ...parsed,
    summary,
    rescuedConstraints: parsed.rescuedConstraints.filter(item => !mentionsRetired(item)),
    keyDecisions: parsed.keyDecisions.filter(item => !mentionsRetired(item)),
    userIntentVerbatim: parsed.userIntentVerbatim.filter(item => !mentionsRetired(item)),
  };
}

export function scanUncompactedUserConstraints(events: EventRecord[], goal: string, view: RecallView) {
  const terms = recallTerms(goal);
  const candidates = [];
  for (const event of events) {
    if (!directOwner(event, "main", view)) continue;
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
