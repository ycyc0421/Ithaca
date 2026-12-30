import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { api, ApiError, newId } from "../api/client.ts";
import type {
  ContextGauge,
  DeskEnvelope,
  DeskEvent,
  DeskProposal,
  DeskSummary,
  JoinSelectionItem,
  MemoryCardRecord,
  WorkJobSummary,
} from "../api/types.ts";
import { initialLedger, ledgerReducer, selectRows } from "../state/ledger.ts";

export interface MarginWhisper {
  id: string;
  text: string;
  at: number;
}

export interface DeskSignal {
  kind: "reply" | "letter" | "receipt";
  title: string;
  body: string;
  originDeskId: string;
}

/** Events after which the cold snapshot is re-read (debounced). */
const REFETCH_ON = new Set<DeskEvent["type"]>([
  "foreground_split",
  "checkpoint_committed",
  "receipt_applied",
  "proposal_created",
  "proposal_held",
  "branch_forked",
  "branch_status",
  "memory_updated",
  "desk_updated",
  "assistant_message",
  "turn_interrupted",
  "compaction_started",
  "compaction_discarded",
  "branch_error",
  "tool_completed",
]);

const EMPTY_CONTEXT: ContextGauge = { tokenEstimate: 0, softLimitTokens: 0, hardLimitTokens: 0, cacheHitPct: null };

export function useDesk(deskId: string, opts: { onSignal?: (s: DeskSignal) => void; onDesksChanged?: () => void } = {}) {
  const [ledger, dispatch] = useReducer(ledgerReducer, initialLedger);
  const [desk, setDesk] = useState<DeskSummary | null>(null);
  const [workJobs, setWorkJobs] = useState<WorkJobSummary[]>([]);
  const [openProposals, setOpenProposals] = useState<DeskProposal[]>([]);
  const [memoryCards, setMemoryCards] = useState<MemoryCardRecord[]>([]);
  const [context, setContext] = useState<ContextGauge>(EMPTY_CONTEXT);
  const [snapshotTool, setSnapshotTool] = useState<string | null>(null);
  const [liveTool, setLiveTool] = useState<{ branchId: string; toolName: string } | null>(null);
  const [whispers, setWhispers] = useState<MarginWhisper[]>([]);
  const [loadError, setLoadError] = useState<ApiError | Error | null>(null);
  const [connected, setConnected] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const requestSeq = useRef(0);
  const metaApplied = useRef(0);
  const refetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deskRef = useRef<DeskSummary | null>(null);
  deskRef.current = desk;
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const refetch = useCallback(async () => {
    const requestId = ++requestSeq.current;
    dispatch({ type: "snapshot_requested", requestId });
    try {
      const snap = await api.snapshot(deskId);
      dispatch({
        type: "snapshot_applied",
        requestId,
        timeline: snap.timeline ?? [],
        foregroundStatus: snap.desk?.foregroundStatus,
      });
      if (requestId > metaApplied.current) {
        metaApplied.current = requestId;
        setDesk(snap.desk);
        setWorkJobs(snap.workJobs ?? []);
        setOpenProposals(snap.openProposals ?? []);
        setMemoryCards(snap.memoryCards ?? []);
        setContext(snap.context ?? EMPTY_CONTEXT);
        setSnapshotTool(snap.activeToolLabel ?? null);
        setLoadError(null);
        setLoaded(true);
      }
    } catch (err) {
      if (requestId > metaApplied.current) setLoadError(err as Error);
    }
  }, [deskId]);

  const scheduleRefetch = useCallback(
    (delay = 220) => {
      if (refetchTimer.current) clearTimeout(refetchTimer.current);
      refetchTimer.current = setTimeout(() => {
        refetchTimer.current = null;
        void refetch();
      }, delay);
    },
    [refetch],
  );

  const whisper = useCallback((text: string) => {
    const w = { id: newId(), text, at: Date.now() };
    setWhispers((ws) => [...ws.slice(-2), w]);
    setTimeout(() => setWhispers((ws) => ws.filter((x) => x.id !== w.id)), 3200);
  }, []);

  // Desk switch: forget everything about the previous page.
  useEffect(() => {
    dispatch({ type: "reset" });
    metaApplied.current = requestSeq.current;
    setDesk(null);
    setLoaded(false);
    setWorkJobs([]);
    setOpenProposals([]);
    setMemoryCards([]);
    setLiveTool(null);
    void refetch();
  }, [deskId, refetch]);

  const handleEvent = useCallback(
    (env: DeskEnvelope) => {
      const ev = env.event;
      const origin = ev.originDeskId ?? env.deskId;
      const foreign = Boolean(origin && origin !== deskId);

      if (!foreign) dispatch({ type: "sse", envelope: env });

      const current = deskRef.current;
      switch (ev.type) {
        case "compaction_discarded": {
          if (!foreign) setDesk((d) => d?.foregroundBranchId === ev.branchId ? { ...d, isCompacting: false } : d);
          break;
        }
        case "tool_started": {
          const e = ev as Extract<DeskEvent, { type: "tool_started" }>;
          if (current && e.branchId === current.foregroundBranchId) setLiveTool({ branchId: e.branchId, toolName: e.toolName });
          break;
        }
        case "tool_completed": {
          const e = ev as Extract<DeskEvent, { type: "tool_completed" }>;
          setLiveTool((t) => (t && t.branchId === e.branchId ? null : t));
          break;
        }
        case "branch_status": {
          const e = ev as Extract<DeskEvent, { type: "branch_status" }>;
          if (current && e.branchId === current.foregroundBranchId) {
            setDesk((d) => (d ? { ...d, foregroundStatus: e.runStatus as DeskSummary["foregroundStatus"] } : d));
            if (e.runStatus === "idle") setLiveTool(null);
          }
          break;
        }
        case "foreground_split": {
          const e = ev as Extract<DeskEvent, { type: "foreground_split" }>;
          setDesk((d) => (d ? { ...d, foregroundBranchId: e.newForegroundBranchId } : d));
          setLiveTool(null);
          break;
        }
        case "memory_updated": {
          const e = ev as Extract<DeskEvent, { type: "memory_updated" }>;
          if (!foreign) whisper(e.action === "forgotten" ? `· 忘掉了：${e.title}` : `· 记下了：${e.title}`);
          break;
        }
        case "assistant_message": {
          const e = ev as Extract<DeskEvent, { type: "assistant_message" }>;
          if (!foreign && e.isForeground && e.text) {
            optsRef.current.onSignal?.({ kind: "reply", title: current?.title ?? "Ithaca", body: e.text.slice(0, 140), originDeskId: origin });
          }
          break;
        }
        case "proposal_created": {
          const e = ev as Extract<DeskEvent, { type: "proposal_created" }>;
          if (!e.autoJoin) {
            optsRef.current.onSignal?.({ kind: "letter", title: "✉ 一封回信", body: e.summary ?? "另一张书桌上的工作写好了回信", originDeskId: origin });
          }
          break;
        }
        default:
          break;
      }

      if (REFETCH_ON.has(ev.type)) {
        scheduleRefetch();
        if (foreign || ev.type === "desk_updated" || ev.type === "proposal_created" || ev.type === "receipt_applied") {
          optsRef.current.onDesksChanged?.();
        }
      }
    },
    [deskId, scheduleRefetch, whisper],
  );

  // SSE subscription with snapshot reconcile on (re)connect.
  useEffect(() => {
    if (typeof EventSource !== "function") return;
    let opened = false;
    const es = new EventSource(api.eventsUrl(deskId), { withCredentials: true });
    es.onopen = () => {
      setConnected(true);
      if (opened) {
        scheduleRefetch(0);
        optsRef.current.onDesksChanged?.();
      }
      opened = true;
    };
    es.onerror = () => setConnected(false);
    es.onmessage = (e: MessageEvent<string>) => {
      try {
        handleEvent(JSON.parse(e.data) as DeskEnvelope);
      } catch {
        /* keepalives / malformed frames are ignored */
      }
    };
    return () => es.close();
  }, [deskId, handleEvent, scheduleRefetch]);

  useEffect(
    () => () => {
      if (refetchTimer.current) clearTimeout(refetchTimer.current);
    },
    [],
  );

  // ---- actions --------------------------------------------------------------

  const send = useCallback(
    async (text: string, clientMessageId: string = newId()) => {
      dispatch({ type: "user_optimistic", clientMessageId, text, createdAt: Date.now() });
      try {
        await api.sendMessage(deskId, text, clientMessageId);
        dispatch({ type: "user_accepted", clientMessageId });
        setDesk((d) => (d && d.foregroundStatus === "idle" ? { ...d, foregroundStatus: "running" } : d));
      } catch (err) {
        dispatch({ type: "user_failed", clientMessageId, error: (err as Error).message || "没能送达" });
      }
    },
    [deskId],
  );

  const retry = useCallback(
    async (clientMessageId: string) => {
      const p = ledger.pending.find((x) => x.clientMessageId === clientMessageId);
      if (!p) return;
      dispatch({ type: "user_retry", clientMessageId });
      try {
        await api.sendMessage(deskId, p.text, clientMessageId); // same id → idempotent on the daemon
        dispatch({ type: "user_accepted", clientMessageId });
      } catch (err) {
        dispatch({ type: "user_failed", clientMessageId, error: (err as Error).message || "没能送达" });
      }
    },
    [deskId, ledger.pending],
  );

  const discard = useCallback((clientMessageId: string) => dispatch({ type: "user_discard", clientMessageId }), []);

  const abort = useCallback(async () => {
    try {
      return (await api.abort(deskId, "Interrupted via Esc")).aborted;
    } catch {
      return false;
    }
  }, [deskId]);

  const turnPage = useCallback(async () => {
    const r = await api.turnPage(deskId, 0);
    scheduleRefetch(0);
    return r;
  }, [deskId, scheduleRefetch]);

  const steer = useCallback(
    async (branchId: string, text: string) => {
      const r = await api.steerWork(branchId, deskId, text);
      whisper("↳ 已递给那件工作");
      return r;
    },
    [deskId, whisper],
  );

  const cancelWork = useCallback(
    async (branchId: string) => {
      const r = await api.cancelWork(branchId, "Stopped from the margin");
      setWorkJobs((jobs) => jobs.map((j) => (j.branchId === branchId ? { ...j, runStatus: "idle", lifecycleStatus: "cancelled", statusNote: r.statusNote } : j)));
      scheduleRefetch();
      return r;
    },
    [scheduleRefetch],
  );

  const join = useCallback(
    async (proposalId: string, requestId: string, selections: JoinSelectionItem[]) => {
      const r = await api.joinProposal(proposalId, requestId, selections);
      scheduleRefetch(0);
      optsRef.current.onDesksChanged?.();
      return r;
    },
    [scheduleRefetch],
  );

  const forget = useCallback(
    async (cardId: string) => {
      const r = await api.forgetMemory(deskId, cardId);
      if (r.forgotten) setMemoryCards((cards) => cards.filter((c) => c.id !== cardId));
      scheduleRefetch();
      return r;
    },
    [deskId, scheduleRefetch],
  );

  const rename = useCallback(
    async (title: string) => {
      const r = await api.renameDesk(deskId, title);
      setDesk(r.desk);
      optsRef.current.onDesksChanged?.();
      return r;
    },
    [deskId],
  );

  // ---- derived --------------------------------------------------------------

  const rows = useMemo(() => selectRows(ledger), [ledger]);
  const activeJobs = useMemo(
    () => workJobs.filter((j) => (j.lifecycleStatus ?? "active") === "active" && j.runStatus !== "idle"),
    [workJobs],
  );
  const streaming = ledger.stream !== null;
  const fgStatus = desk?.foregroundStatus ?? "idle";
  const busy = streaming || fgStatus === "running" || fgStatus === "queued" || ledger.pending.some((p) => p.status === "sending");
  const toolLabel = ledger.stream?.toolName ?? liveTool?.toolName ?? (busy ? snapshotTool : null);

  return {
    desk,
    rows,
    ledger,
    workJobs,
    activeJobs,
    openProposals,
    memoryCards,
    context,
    whispers,
    loadError,
    loaded,
    connected,
    busy,
    streaming,
    toolLabel,
    isCompacting: Boolean(desk?.isCompacting),
    refetch,
    send,
    retry,
    discard,
    abort,
    turnPage,
    steer,
    cancelWork,
    join,
    forget,
    rename,
  };
}

export type DeskModel = ReturnType<typeof useDesk>;
