import { useState } from "react";
import type { FoldTimelineItem } from "../api/types.ts";
import { clockTime } from "../lib/format.ts";
import { Markdown } from "./Markdown.tsx";

/**
 * A crease in the page: these turns are folded in Ithaca's working context —
 * it currently only holds the summary. The human can always unfold the
 * verbatim cold truth.
 */
export function FoldBand({ fold }: { fold: FoldTimelineItem }) {
  const [open, setOpen] = useState(false);
  const turns = fold.turnCount || Math.ceil(fold.items.length / 2);
  return (
    <section className={`fold${open ? " is-open" : ""}`} aria-label={`折起的 ${turns} 轮`}>
      <button
        type="button"
        className="fold-band"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={`Ithaca 眼下只记得：${fold.summary}`}
      >
        <span className="fold-rule" aria-hidden="true" />
        <span className="fold-label">
          这里折起了 {turns} 轮 · <span className="fold-summary">{fold.summary}</span>
        </span>
        <span className="fold-rule" aria-hidden="true" />
      </button>
      {open && (
        <div className="fold-inner">
          <p className="fold-remembers">
            <span className="small-caps">Ithaca 眼下记得的</span>
            {fold.summary}
          </p>
          <div className="fold-verbatim">
            {fold.items.map((it) =>
              it.kind === "user" ? (
                <div key={it.eventId} className="turn turn-user turn-user-wrap is-folded">
                  <div className="turn-caption user-caption">
                    <time className="stamp">{clockTime(it.createdAt)}</time>
                    <span className="speaker">你</span>
                  </div>
                  <div className="turn-user-card">
                    <div className="user-text">{it.text}</div>
                  </div>
                </div>
              ) : (
                <div key={it.eventId} className="turn turn-ithaca is-folded">
                  <div className="prose">
                    <Markdown text={it.text} />
                  </div>
                </div>
              ),
            )}
          </div>
          <button type="button" className="quiet-button fold-close" onClick={() => setOpen(false)}>
            再折起
          </button>
        </div>
      )}
    </section>
  );
}
