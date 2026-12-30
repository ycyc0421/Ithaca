import { Fragment, memo, useEffect, useLayoutEffect, useRef } from "react";
import type { LedgerRow } from "../state/ledger.ts";
import { clockTime, dayDividerLabel, dayKey } from "../lib/format.ts";
import { useSmoothStream } from "../hooks/useSmoothStream.ts";
import { FoldBand } from "./FoldBand.tsx";
import { Markdown } from "./Markdown.tsx";
import { MemoryFootnotes } from "./MemoryFootnotes.tsx";

type UserRow = Extract<LedgerRow, { kind: "user" }>;
type AssistantRow = Extract<LedgerRow, { kind: "assistant" }>;

const UserTurn = memo(function UserTurn({
  row,
  onRetry,
  onDiscard,
}: {
  row: UserRow;
  onRetry: (id: string) => void;
  onDiscard: (id: string) => void;
}) {
  return (
    <article className={`turn turn-user turn-user-wrap status-${row.status}`} data-row-key={row.rowKey} aria-label="你说">
      <div className="turn-caption user-caption">
        <time className="stamp" dateTime={new Date(row.createdAt).toISOString()}>
          {clockTime(row.createdAt)}
        </time>
        <span className="speaker">你</span>
      </div>
      <div className="turn-user-card">
        <div className="user-text">{row.text}</div>
      </div>
      {row.status === "failed" && row.clientMessageId && (
        <div className="turn-failed" role="alert">
          没能送到{row.error ? `（${row.error}）` : ""} ·{" "}
          <button type="button" className="quiet-button" onClick={() => onRetry(row.clientMessageId!)}>
            再送一次
          </button>{" "}
          ·{" "}
          <button type="button" className="quiet-button" onClick={() => onDiscard(row.clientMessageId!)}>
            收回
          </button>
        </div>
      )}
    </article>
  );
});

/** The last few words Ithaca is thinking, as a faint trailing whisper. */
function thinkingTail(thinking: string): string {
  const flat = thinking.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length > 42 ? "…" + flat.slice(-42) : flat;
}

const AssistantTurn = memo(function AssistantTurn({
  row,
  live,
  onForget,
}: {
  row: AssistantRow;
  /** A turn written while this page was open: it is paced onto the paper like ink. */
  live: boolean;
  onForget: (cardId: string) => Promise<unknown>;
}) {
  const { text, revealing, settledLength } = useSmoothStream(row.text, { live, streaming: row.streaming });
  const tail = row.streaming && !text ? thinkingTail(row.thinkingText) : "";
  return (
    <article
      className={`turn turn-ithaca${row.streaming ? " is-streaming" : ""}${revealing ? " is-revealing" : ""}${row.interrupted ? " is-interrupted" : ""}`}
      data-row-key={row.rowKey}
      aria-busy={revealing || undefined}
    >
      <div className="turn-caption ithaca-eyebrow">
        <span className="speaker">Ithaca</span>
        {!row.streaming && (
          <time className="stamp" dateTime={new Date(row.createdAt).toISOString()}>
            {clockTime(row.createdAt)}
          </time>
        )}
      </div>
      {row.streaming && !text && (
        <p className="thinking-whisper" role="status">
          <span className="thinking-word">在想……</span>
          {tail && <span className="thinking-tail">{tail}</span>}
        </p>
      )}
      {row.thinkingText && (text || !row.streaming) && (
        <details className="thinking">
          <summary>想了一会儿</summary>
          <p>{row.thinkingText}</p>
        </details>
      )}
      {text && (
        <div className="prose">
          <Markdown text={text} revealing={revealing} settledLength={settledLength} />
        </div>
      )}
      {row.interrupted && <p className="interrupted-note">— 到这里被打断了</p>}
      <MemoryFootnotes memories={row.recalledMemories} onForget={onForget} />
    </article>
  );
});

export function Timeline({
  rows,
  onRetry,
  onDiscard,
  onForget,
  onOpenReceipt,
  emptyHint,
  loaded = true,
}: {
  rows: LedgerRow[];
  onRetry: (id: string) => void;
  onDiscard: (id: string) => void;
  onForget: (cardId: string) => Promise<unknown>;
  onOpenReceipt: () => void;
  emptyHint: string;
  /** False until the first cold snapshot lands; rows present at that moment are history. */
  loaded?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  // Which assistant turns are *live*? Ones that streamed while this page was open, or arrived
  // after the first snapshot. History never replays its ink when a Desk is opened or switched.
  const historical = useRef<Set<string> | null>(null);
  const streamed = useRef(new Set<string>());
  if (historical.current === null && loaded) {
    historical.current = new Set(rows.filter((r) => r.kind === "assistant" && !r.streaming).map((r) => r.rowKey));
  }
  for (const r of rows) if (r.kind === "assistant" && r.streaming) streamed.current.add(r.rowKey);
  const isLive = (rowKey: string) =>
    streamed.current.has(rowKey) || (historical.current !== null && !historical.current.has(rowKey));

  // Follow the conversation while the reader is at the bottom of the page;
  // once they scroll up to reread, leave the page where they put it.
  useEffect(() => {
    const onScroll = () => {
      const el = document.scrollingElement ?? document.documentElement;
      stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  const toBottom = () => {
    if (!stickToBottom.current) return;
    const el = document.scrollingElement ?? document.documentElement;
    window.scrollTo?.({ top: el.scrollHeight });
  };

  const last = rows[rows.length - 1];
  const lastSignature = last ? `${last.rowKey}:${last.kind === "assistant" || last.kind === "user" ? last.text.length : 0}` : "";
  useLayoutEffect(() => {
    // Your own new turn always brings the page back to the bottom.
    if (last && last.kind === "user" && last.status === "sending") stickToBottom.current = true;
    toBottom();
  }, [rows.length, lastSignature]);

  // Late reflows (web fonts, code highlighting) grow the page without a scroll event.
  const hasRows = rows.length > 0;
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(() => toBottom());
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasRows]);

  if (!rows.length) {
    return (
      <div className="timeline is-empty">
        <p className="empty-hint">{emptyHint}</p>
      </div>
    );
  }

  let prevDay = "";
  return (
    <div className="timeline" ref={rootRef}>
      {rows.map((row) => {
        const day = dayKey(row.createdAt);
        const divider = day !== prevDay ? dayDividerLabel(row.createdAt) : null;
        prevDay = day;
        return (
          <Fragment key={row.rowKey}>
            {divider && (
              <div className="day-divider" role="separator">
                <span>{divider}</span>
              </div>
            )}
            {row.kind === "user" && <UserTurn row={row} onRetry={onRetry} onDiscard={onDiscard} />}
            {row.kind === "assistant" && <AssistantTurn row={row} live={isLive(row.rowKey)} onForget={onForget} />}
            {row.kind === "fold" && <FoldBand fold={row.item} />}
            {row.kind === "receipt_note" && (
              <button type="button" className="receipt-note" onClick={onOpenReceipt}>
                ✓ 已收下：{row.item.acceptedSummary || "回信里的东西"}
                {row.item.appliedPatchPaths.length > 0 && <> · 变更 {row.item.appliedPatchPaths.length} 个文件</>}
                {row.item.acceptedCardCount > 0 && <> · 记下 {row.item.acceptedCardCount} 条</>}
                {row.item.rejectedCount > 0 && <> · 退回 {row.item.rejectedCount} 项</>}
              </button>
            )}
            {row.kind === "revocation" && (
              <p className="revocation-note">
                ⊘ 收回了 {row.item.revokedScopes.join("、") || "一些范围"}
                {row.item.reason ? ` · ${row.item.reason}` : ""}——从此往后这里看不到它们
              </p>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
