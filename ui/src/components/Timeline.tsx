import { Fragment, memo, useEffect, useLayoutEffect, useRef } from "react";
import type { LedgerRow } from "../state/ledger.ts";
import { clockTime, dayDividerLabel, dayKey } from "../lib/format.ts";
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
    <article className={`turn turn-user status-${row.status}`} data-row-key={row.rowKey}>
      <div className="user-text">{row.text}</div>
      <time className="stamp" dateTime={new Date(row.createdAt).toISOString()}>
        {clockTime(row.createdAt)}
      </time>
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

const AssistantTurn = memo(function AssistantTurn({
  row,
  onForget,
}: {
  row: AssistantRow;
  onForget: (cardId: string) => Promise<unknown>;
}) {
  return (
    <article className={`turn turn-ithaca${row.streaming ? " is-streaming" : ""}${row.interrupted ? " is-interrupted" : ""}`} data-row-key={row.rowKey}>
      {row.thinkingText && !row.text && row.streaming && <p className="thinking-whisper">在想……</p>}
      {row.thinkingText && (row.text || !row.streaming) && (
        <details className="thinking">
          <summary>想了一会儿</summary>
          <p>{row.thinkingText}</p>
        </details>
      )}
      {row.text && (
        <div className="prose">
          <Markdown text={row.text} />
          {row.streaming && <span className="caret" aria-hidden="true" />}
        </div>
      )}
      {row.interrupted && <p className="interrupted-note">— 到这里被打断了</p>}
      {!row.streaming && <time className="stamp">{clockTime(row.createdAt)}</time>}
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
}: {
  rows: LedgerRow[];
  onRetry: (id: string) => void;
  onDiscard: (id: string) => void;
  onForget: (cardId: string) => Promise<unknown>;
  onOpenReceipt: () => void;
  emptyHint: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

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
            {row.kind === "assistant" && <AssistantTurn row={row} onForget={onForget} />}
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
