import { basename } from "node:path";
import type {
  AssistantEventPayload, BranchRecord, EventRecord, MemoryCardRecord, ProjectedModelRequest,
  ProposalRecord, ReceiptNotePayload, RevocationPayload, SurfaceRecord,
} from "../contracts/types.ts";
import type { DefaultIthacaHarness } from "../harness/index.ts";
import { revocationForSurface } from "../policy/audience.ts";

export interface DeskSummary {
  id: string;
  title: string;
  audienceKind: SurfaceRecord["audienceKind"];
  workspaceRoot: string | null;
  foregroundBranchId: string | null;
  foregroundStatus: BranchRecord["runStatus"];
  isCompacting: boolean;
  activeWorkCount: number;
  openProposalCount: number;
  updatedAt: number;
}

export function deskTitle(surface: SurfaceRecord) {
  if (surface.title) return surface.title;
  if (surface.workspaceRoot) return basename(surface.workspaceRoot) || surface.workspaceRoot;
  return surface.audienceKind === "private" ? "书房" : surface.id;
}

export type DeskProposal = ProposalRecord & { deskTitle: string; workspaceRoot: string | null };

export interface WorkJobSummary {
  branchId: string;
  goal: string | null;
  runStatus: BranchRecord["runStatus"] | "distilling";
  startedAt: number;
  isDistilling: boolean;
  activeToolLabel: string | null;
}

interface TurnItem {
  kind: "user" | "assistant";
  eventId: string;
  text: string;
  createdAt: number;
}

type RecalledMemory = Pick<MemoryCardRecord, "title" | "body" | "scope" | "evidenceKind" | "createdAt"> &
  { cardId: string; sourceQuote?: string | null };

export type TimelineItem =
  | (TurnItem & { kind: "user"; clientMessageId: string | null })
  | (TurnItem & { kind: "assistant"; thinkingText: string | null; recalledMemories: RecalledMemory[]; interrupted: boolean })
  | { kind: "fold"; foldId: string; fromEventId: string; toEventId: string; summary: string;
      turnCount: number; createdAt: number; items: TurnItem[] }
  | (Pick<ReceiptNotePayload, "receiptId" | "proposalId" | "acceptedSummary" | "appliedPatchPaths" | "rejectedCount"> &
      { kind: "receipt_note"; eventId: string; acceptedCardCount: number; createdAt: number })
  | { kind: "revocation"; eventId: string; revokedScopes: string[]; reason?: string; createdAt: number };

export function timeline(
  harness: DefaultIthacaHarness, surface: SurfaceRecord, branch: BranchRecord,
  projection: ProjectedModelRequest, cards: MemoryCardRecord[],
): TimelineItem[] {
  const { store, policy } = harness;
  const history = branch.headEventId ? store.getAncestry(branch.headEventId) : [];
  const clearance = surface.allowedScopes.filter(scope => branch.secrecyCeiling.includes(scope));
  const { revokedScopes } = store.getIdentity(surface.identityId)!;
  const visible = (event: EventRecord) => event.identityId === surface.identityId &&
    event.surfaceId === surface.id && policy.canFlow(event.secrecy, clearance, revokedScopes);
  const eligible = new Map(cards.map(card => [card.id, card]));
  const seen = new Set<string>();

  function itemFor(row: EventRecord): Exclude<TimelineItem, { kind: "fold" }> | undefined {
    if (!visible(row)) return;
    const event = row.kind === "carry" && row.sourceEventId ? store.getEvent(row.sourceEventId) : row;
    if (!event || !visible(event) || seen.has(event.id)) return;
    seen.add(event.id);
    const { id: eventId, createdAt, payload, kind } = event;
    if (kind === "user" && "text" in payload) {
      return { kind, eventId, createdAt, text: payload.text, clientMessageId: event.idempotencyKey };
    }
    if (kind === "assistant") {
      const { message, recalledCardIds = [] } = payload as AssistantEventPayload;
      const text = message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
      const thinkingText = message.content.flatMap(block => block.type === "thinking" ? [block.thinking] : []).join("\n");
      if (!text && !thinkingText && message.stopReason === "toolUse") return;
      const recalledMemories: RecalledMemory[] = [];
      for (const cardId of recalledCardIds) {
        const card = eligible.get(cardId);
        if (!card) continue;
        const { title, body, scope, evidenceKind, createdAt } = card;
        const sourceQuote = card.memoryTier === "auto_fact" && evidenceKind === "user_statement" ? body : null;
        recalledMemories.push({ cardId, title, body, scope, evidenceKind, sourceQuote, createdAt });
      }
      return { kind, eventId, createdAt, text, thinkingText: thinkingText || null, recalledMemories,
        interrupted: message.stopReason === "aborted" };
    }
    if (kind === "receipt_note") {
      const note = payload as ReceiptNotePayload;
      return { kind, eventId, createdAt, receiptId: note.receiptId, proposalId: note.proposalId,
        acceptedSummary: note.acceptedSummary, appliedPatchPaths: note.appliedPatchPaths,
        acceptedCardCount: note.acceptedCardIds.length, rejectedCount: note.rejectedCount };
    }
    if (kind === "revocation") {
      const { revokedScopes, reason } = revocationForSurface(surface, payload as RevocationPayload);
      return { kind, eventId, createdAt, revokedScopes, reason };
    }
  }

  const items: TimelineItem[] = [];
  // Only expand folds the projector authorized under the current policy and active card set.
  const folds = new Map(projection.timelineFolds?.map(fold => [fold.fromEventId, fold]));
  const positions = new Map(history.map((event, index) => [event.id, index]));
  for (let i = 0; i < history.length; i++) {
    const event = history[i]!;
    const fold = folds.get(event.id);
    const end = fold && positions.get(fold.toEventId);
    if (fold && end !== undefined && history.slice(i, end + 1).every(visible)) {
      const turns: TurnItem[] = [];
      const notes: TimelineItem[] = [];
      for (const row of history.slice(i, end + 1)) {
        const item = itemFor(row);
        if (!item) continue;
        if (item.kind === "user" || item.kind === "assistant") {
          const { kind, eventId, text, createdAt } = item;
          turns.push({ kind, eventId, text, createdAt });
        } else notes.push(item);
      }
      items.push({ kind: "fold", ...fold, items: turns, turnCount: turns.filter(item => item.kind === "user").length });
      items.push(...notes);
      i = end;
    } else {
      const item = itemFor(event);
      if (item) items.push(item);
    }
  }
  return items;
}

export function cacheHitPct(branch: BranchRecord) {
  const { inputTokens, cacheReadTokens } = branch.budgetUsed;
  const total = inputTokens + cacheReadTokens;
  return total ? Math.round(100 * cacheReadTokens / total) : null;
}

export function inspectProjection(branch: BranchRecord, projected: ProjectedModelRequest) {
  const { context, prefixDigest, tokenEstimate, activeCardIds, omittedByAudienceCount,
    omittedOpenToolGroupsCount, checkpointBypassedForTaint, messageZones } = projected;
  return {
    branchId: branch.id, prefixDigest, tokenEstimate, systemPrompt: context.systemPrompt ?? "",
    tools: context.tools?.map(tool => tool.name) ?? [], activeCardIds, omittedByAudienceCount,
    omittedOpenToolGroupsCount, checkpointBypassedForTaint, cacheHitPct: cacheHitPct(branch),
    messages: context.messages.map((message, index) => {
      const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content, null, 2);
      return { index, role: message.role, zone: messageZones?.[index] ?? "zone2_tail",
        preview: content.replace(/\s+/g, " ").slice(0, 160), content };
    }),
  };
}
