/**
 * The timeline ledger: one pure reducer that merges three sources of truth
 * into a single, flicker-free list of rows.
 *
 *   1. `server`  – the last *applied* `/snapshot` timeline (cold truth).
 *   2. `pending` – optimistic user turns, keyed by `clientMessageId`, plus
 *                  turns echoed over SSE that the snapshot hasn't caught yet.
 *   3. `live`    – SSE `assistant_message`s not yet in the snapshot, and the
 *                  in-flight `assistant_stream`.
 *
 * Invariants (each covered by tests):
 *   - No vanish: a row seen by the human is only dropped once the server
 *     timeline provably contains it (by clientMessageId / eventId), or — for
 *     id-less interrupted streams — once a snapshot *requested after* it lands.
 *   - No double: rows are keyed by stable `rowKey`s; a pending row and its
 *     server twin resolve to the same key (directly or through `aliases`).
 *   - Monotonic: a snapshot whose request started before an already applied
 *     one is ignored entirely, so a slow stale response never wipes rows.
 */
import type {
  AssistantTimelineItem,
  DeskEnvelope,
  DeskEvent,
  FoldTimelineItem,
  ForegroundStatus,
  ReceiptNoteTimelineItem,
  RecalledMemory,
  RevocationTimelineItem,
  TimelineItem,
  UserTimelineItem,
} from "../api/types.ts";

export type PendingStatus = "sending" | "sent" | "failed";

export interface PendingUser {
  rowKey: string;
  clientMessageId: string;
  eventId: string | null;
  text: string;
  createdAt: number;
  status: PendingStatus;
  error?: string;
}

export interface LiveAssistant {
  rowKey: string;
  eventId: string | null;
  branchId: string;
  text: string;
  thinkingText: string;
  createdAt: number;
  interrupted: boolean;
  /** `issuedRequestId` at creation; a snapshot requested later may retire it. */
  stamp: number;
}

export interface StreamState {
  rowKey: string;
  branchId: string;
  text: string;
  thinkingText: string;
  toolName: string | null;
  startedAt: number;
  stamp: number;
}

export interface LedgerState {
  server: TimelineItem[];
  appliedRequestId: number;
  issuedRequestId: number;
  pending: PendingUser[];
  live: LiveAssistant[];
  stream: StreamState | null;
  /** eventId -> rowKey, so a server row inherits the key of its live twin. */
  aliases: Record<string, string>;
  lastSeq: number;
  streamCounter: number;
}

export type LedgerAction =
  | { type: "reset" }
  | { type: "snapshot_requested"; requestId: number }
  | { type: "snapshot_applied"; requestId: number; timeline: TimelineItem[]; foregroundStatus?: ForegroundStatus }
  | { type: "user_optimistic"; clientMessageId: string; text: string; createdAt: number }
  | { type: "user_accepted"; clientMessageId: string }
  | { type: "user_failed"; clientMessageId: string; error: string }
  | { type: "user_retry"; clientMessageId: string }
  | { type: "user_discard"; clientMessageId: string }
  | { type: "sse"; envelope: DeskEnvelope };

export type LedgerRow =
  | {
      rowKey: string;
      kind: "user";
      text: string;
      createdAt: number;
      clientMessageId: string | null;
      eventId: string | null;
      status: PendingStatus | "confirmed";
      error?: string;
    }
  | {
      rowKey: string;
      kind: "assistant";
      eventId: string | null;
      text: string;
      thinkingText: string;
      recalledMemories: RecalledMemory[];
      interrupted: boolean;
      streaming: boolean;
      toolName: string | null;
      createdAt: number;
    }
  | { rowKey: string; kind: "fold"; item: FoldTimelineItem; createdAt: number }
  | { rowKey: string; kind: "receipt_note"; item: ReceiptNoteTimelineItem; createdAt: number }
  | { rowKey: string; kind: "revocation"; item: RevocationTimelineItem; createdAt: number };

export const initialLedger: LedgerState = {
  server: [],
  appliedRequestId: 0,
  issuedRequestId: 0,
  pending: [],
  live: [],
  stream: null,
  aliases: {},
  lastSeq: 0,
  streamCounter: 0,
};

/** How far apart client and server clocks may drift for fallback text matching. */
const FALLBACK_SKEW_MS = 2 * 60 * 1000;

const userKey = (clientMessageId: string) => `u:${clientMessageId}`;
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

function serverUsers(server: TimelineItem[]): UserTimelineItem[] {
  return server.filter((i): i is UserTimelineItem => i.kind === "user");
}

function serverHasEvent(server: TimelineItem[], eventId: string): boolean {
  for (const item of server) {
    if ("eventId" in item && item.eventId === eventId) return true;
    if (item.kind === "fold" && item.items.some((f) => f.eventId === eventId)) return true;
  }
  return false;
}

function serverHasClientMessage(server: TimelineItem[], clientMessageId: string): boolean {
  return serverUsers(server).some((u) => u.clientMessageId === clientMessageId);
}

function reconcile(
  state: LedgerState,
  timeline: TimelineItem[],
  requestId: number,
  foregroundStatus: ForegroundStatus | undefined,
): LedgerState {
  const previous = new Set<string>();
  for (const item of state.server) if ("eventId" in item) previous.add(item.eventId);

  const users = serverUsers(timeline);
  const byClientId = new Map<string, UserTimelineItem>();
  const byEventId = new Map<string, UserTimelineItem>();
  for (const u of users) {
    if (u.clientMessageId) byClientId.set(u.clientMessageId, u);
    byEventId.set(u.eventId, u);
  }
  const claimed = new Set<string>();
  const aliases = { ...state.aliases };

  const pending: PendingUser[] = [];
  for (const p of state.pending) {
    let twin = byClientId.get(p.clientMessageId) ?? (p.eventId ? byEventId.get(p.eventId) : undefined);
    if (!twin) {
      // Fallback for a daemon that does not echo clientMessageId: accept only a
      // *newly appeared*, id-less server turn with identical text.
      twin = users.find(
        (u) =>
          !u.clientMessageId &&
          !claimed.has(u.eventId) &&
          !previous.has(u.eventId) &&
          aliases[u.eventId] === undefined &&
          norm(u.text) === norm(p.text) &&
          u.createdAt >= p.createdAt - FALLBACK_SKEW_MS,
      );
    }
    if (twin) {
      claimed.add(twin.eventId);
      aliases[twin.eventId] = p.rowKey;
      continue; // the server row now carries this turn under the same key
    }
    pending.push(p);
  }

  const live = state.live.filter((l) => {
    if (l.eventId) return !serverHasEvent(timeline, l.eventId);
    // Id-less (interrupted) rows: only a snapshot requested after them is authoritative.
    return requestId <= l.stamp;
  });

  let stream = state.stream;
  if (stream && foregroundStatus === "idle" && requestId > stream.stamp) {
    // We missed the end of the stream (e.g. SSE reconnect); the snapshot is the truth now.
    stream = null;
  }

  return { ...state, server: timeline, appliedRequestId: requestId, pending, live, stream, aliases };
}

function ensureStream(state: LedgerState, branchId: string, at: number): LedgerState {
  if (state.stream && state.stream.branchId === branchId) return state;
  const streamCounter = state.streamCounter + 1;
  return {
    ...state,
    streamCounter,
    stream: {
      rowKey: `a:live:${streamCounter}`,
      branchId,
      text: "",
      thinkingText: "",
      toolName: null,
      startedAt: at,
      stamp: state.issuedRequestId,
    },
  };
}

function settleStreamAsInterrupted(state: LedgerState, branchId: string, at: number): LedgerState {
  const s = state.stream;
  if (!s || s.branchId !== branchId) return state;
  if (!s.text.trim()) return { ...state, stream: null };
  const live: LiveAssistant = {
    rowKey: s.rowKey,
    eventId: null,
    branchId,
    text: s.text,
    thinkingText: s.thinkingText,
    createdAt: s.startedAt || at,
    interrupted: true,
    stamp: state.issuedRequestId,
  };
  return { ...state, stream: null, live: [...state.live, live] };
}

function applyEvent(state: LedgerState, ev: DeskEvent, at: number): LedgerState {
  switch (ev.type) {
    case "user_message": {
      const e = ev as Extract<DeskEvent, { type: "user_message" }>;
      if (e.originDeskId) return state; // cross-desk notification, not our page
      const cmid = e.clientMessageId ?? null;
      const idx = cmid ? state.pending.findIndex((p) => p.clientMessageId === cmid) : -1;
      if (idx >= 0) {
        const pending = state.pending.slice();
        pending[idx] = { ...pending[idx]!, eventId: e.eventId ?? pending[idx]!.eventId, status: "sent" };
        return { ...state, pending };
      }
      if (cmid && serverHasClientMessage(state.server, cmid)) return state;
      if (e.eventId && (serverHasEvent(state.server, e.eventId) || state.pending.some((p) => p.eventId === e.eventId))) {
        return state;
      }
      const synthetic = cmid ?? `ev:${e.eventId ?? `${at}`}`;
      const row: PendingUser = {
        rowKey: userKey(synthetic),
        clientMessageId: synthetic,
        eventId: e.eventId ?? null,
        text: e.text,
        createdAt: at,
        status: "sent",
      };
      return { ...state, pending: [...state.pending, row] };
    }

    case "assistant_stream": {
      const e = ev as Extract<DeskEvent, { type: "assistant_stream" }>;
      if (!e.isForeground) return state;
      const next = ensureStream(state, e.branchId, at);
      const s = next.stream!;
      if (e.kind === "text_delta" && e.delta) {
        return { ...next, stream: { ...s, text: s.text + e.delta, toolName: null } };
      }
      if (e.kind === "thinking_delta" && e.delta) {
        return { ...next, stream: { ...s, thinkingText: s.thinkingText + e.delta } };
      }
      if (e.kind === "toolcall_start") {
        return { ...next, stream: { ...s, toolName: e.toolName ?? "工具" } };
      }
      return next;
    }

    case "assistant_message": {
      const e = ev as Extract<DeskEvent, { type: "assistant_message" }>;
      if (!e.isForeground) return state;
      const s = state.stream && state.stream.branchId === e.branchId ? state.stream : null;
      const cleared = s ? { ...state, stream: null } : state;
      if (serverHasEvent(state.server, e.eventId) || state.live.some((l) => l.eventId === e.eventId)) {
        if (s) return { ...cleared, aliases: { ...cleared.aliases, [e.eventId]: s.rowKey } };
        return cleared;
      }
      const text = e.text || s?.text || "";
      if (!text.trim()) return cleared; // a pure tool-call step: nothing to read
      const rowKey = s?.rowKey ?? `a:${e.eventId}`;
      const live: LiveAssistant = {
        rowKey,
        eventId: e.eventId,
        branchId: e.branchId,
        text,
        thinkingText: s?.thinkingText ?? "",
        createdAt: s?.startedAt ?? at,
        interrupted: false,
        stamp: state.issuedRequestId,
      };
      return {
        ...cleared,
        live: [...cleared.live, live],
        aliases: { ...cleared.aliases, [e.eventId]: rowKey },
      };
    }

    case "turn_interrupted": {
      const e = ev as Extract<DeskEvent, { type: "turn_interrupted" }>;
      return settleStreamAsInterrupted(state, e.branchId, at);
    }

    case "branch_error": {
      const e = ev as Extract<DeskEvent, { type: "branch_error" }>;
      return settleStreamAsInterrupted(state, e.branchId, at);
    }

    case "foreground_split": {
      const e = ev as Extract<DeskEvent, { type: "foreground_split" }>;
      // The worker keeps going in the margin; its half-written foreground text
      // was never part of this page, so the live stream steps aside.
      if (state.stream && state.stream.branchId === e.workerBranchId) return { ...state, stream: null };
      return state;
    }

    default:
      return state;
  }
}

export function ledgerReducer(state: LedgerState, action: LedgerAction): LedgerState {
  switch (action.type) {
    case "reset":
      return { ...initialLedger, issuedRequestId: state.issuedRequestId, appliedRequestId: state.issuedRequestId };

    case "snapshot_requested":
      return action.requestId > state.issuedRequestId ? { ...state, issuedRequestId: action.requestId } : state;

    case "snapshot_applied":
      if (action.requestId <= state.appliedRequestId) return state; // stale: never let it wipe newer rows
      return reconcile(state, action.timeline, action.requestId, action.foregroundStatus);

    case "user_optimistic": {
      if (state.pending.some((p) => p.clientMessageId === action.clientMessageId)) return state;
      const row: PendingUser = {
        rowKey: userKey(action.clientMessageId),
        clientMessageId: action.clientMessageId,
        eventId: null,
        text: action.text,
        createdAt: action.createdAt,
        status: "sending",
      };
      return { ...state, pending: [...state.pending, row] };
    }

    case "user_accepted":
      return mapPending(state, action.clientMessageId, (p) => (p.status === "sending" ? { ...p, status: "sent" } : p));

    case "user_failed":
      return mapPending(state, action.clientMessageId, (p) => ({ ...p, status: "failed", error: action.error }));

    case "user_retry":
      return mapPending(state, action.clientMessageId, (p) => {
        const { error: _drop, ...rest } = p;
        return { ...rest, status: "sending" };
      });

    case "user_discard":
      return { ...state, pending: state.pending.filter((p) => p.clientMessageId !== action.clientMessageId) };

    case "sse": {
      const { envelope } = action;
      const lastSeq = Math.max(state.lastSeq, envelope.seq || 0);
      const next = applyEvent(state, envelope.event, envelope.timestamp || Date.now());
      return next.lastSeq === lastSeq ? next : { ...next, lastSeq };
    }
  }
}

function mapPending(state: LedgerState, clientMessageId: string, f: (p: PendingUser) => PendingUser): LedgerState {
  let changed = false;
  const pending = state.pending.map((p) => {
    if (p.clientMessageId !== clientMessageId) return p;
    const n = f(p);
    if (n !== p) changed = true;
    return n;
  });
  return changed ? { ...state, pending } : state;
}

function serverRow(item: TimelineItem, aliases: Record<string, string>): LedgerRow {
  switch (item.kind) {
    case "user":
      return {
        rowKey: aliases[item.eventId] ?? (item.clientMessageId ? userKey(item.clientMessageId) : `u:${item.eventId}`),
        kind: "user",
        text: item.text,
        createdAt: item.createdAt,
        clientMessageId: item.clientMessageId ?? null,
        eventId: item.eventId,
        status: "confirmed",
      };
    case "assistant":
      return assistantRow(item, aliases);
    case "fold":
      return { rowKey: `f:${item.foldId}`, kind: "fold", item, createdAt: item.createdAt };
    case "receipt_note":
      return { rowKey: `r:${item.eventId}`, kind: "receipt_note", item, createdAt: item.createdAt };
    case "revocation":
      return { rowKey: `x:${item.eventId}`, kind: "revocation", item, createdAt: item.createdAt };
  }
}

function assistantRow(item: AssistantTimelineItem, aliases: Record<string, string>): LedgerRow {
  return {
    rowKey: aliases[item.eventId] ?? `a:${item.eventId}`,
    kind: "assistant",
    eventId: item.eventId,
    text: item.text,
    thinkingText: item.thinkingText ?? "",
    recalledMemories: item.recalledMemories ?? [],
    interrupted: Boolean(item.interrupted),
    streaming: false,
    toolName: null,
    createdAt: item.createdAt,
  };
}

/** Derive the rows to render. Pure and cheap; call it in a `useMemo`. */
export function selectRows(state: LedgerState): LedgerRow[] {
  const rows: LedgerRow[] = [];
  const seen = new Set<string>();
  for (const item of state.server) {
    if (item.kind !== "user" && item.kind !== "assistant" && item.kind !== "fold" && item.kind !== "receipt_note" && item.kind !== "revocation") {
      continue; // tolerate future kinds
    }
    const row = serverRow(item, state.aliases);
    if (seen.has(row.rowKey)) continue;
    seen.add(row.rowKey);
    rows.push(row);
  }

  const tail: LedgerRow[] = [];
  for (const p of state.pending) {
    if (seen.has(p.rowKey)) continue;
    seen.add(p.rowKey);
    tail.push({
      rowKey: p.rowKey,
      kind: "user",
      text: p.text,
      createdAt: p.createdAt,
      clientMessageId: p.clientMessageId,
      eventId: p.eventId,
      status: p.status,
      ...(p.error ? { error: p.error } : {}),
    });
  }
  for (const l of state.live) {
    if (seen.has(l.rowKey)) continue;
    seen.add(l.rowKey);
    tail.push({
      rowKey: l.rowKey,
      kind: "assistant",
      eventId: l.eventId,
      text: l.text,
      thinkingText: l.thinkingText,
      recalledMemories: [],
      interrupted: l.interrupted,
      streaming: false,
      toolName: null,
      createdAt: l.createdAt,
    });
  }
  tail.sort((a, b) => a.createdAt - b.createdAt);
  rows.push(...tail);

  const s = state.stream;
  if (s && !seen.has(s.rowKey)) {
    rows.push({
      rowKey: s.rowKey,
      kind: "assistant",
      eventId: null,
      text: s.text,
      thinkingText: s.thinkingText,
      recalledMemories: [],
      interrupted: false,
      streaming: true,
      toolName: s.toolName,
      createdAt: s.startedAt,
    });
  }
  return rows;
}
