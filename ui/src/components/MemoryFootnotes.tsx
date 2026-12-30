import { useState } from "react";
import type { RecalledMemory } from "../api/types.ts";
import { footnoteVerb, provenanceBadge, scopeLabel } from "../lib/provenance.ts";

/**
 * Provenance-honest footnotes under a reply: `想起` for what the human said
 * or confirmed, `我猜` for inference, `依据` for observations and receipts.
 */
export function MemoryFootnotes({
  memories,
  onForget,
}: {
  memories: RecalledMemory[];
  onForget: (cardId: string) => Promise<unknown>;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [forgotten, setForgotten] = useState<Record<string, "pending" | "done" | "failed">>({});
  if (!memories.length) return null;

  const forget = async (cardId: string) => {
    setForgotten((f) => ({ ...f, [cardId]: "pending" }));
    try {
      await onForget(cardId);
      setForgotten((f) => ({ ...f, [cardId]: "done" }));
    } catch {
      setForgotten((f) => ({ ...f, [cardId]: "failed" }));
    }
  };

  return (
    <div className="footnotes" aria-label="这段回答想起的事">
      {memories.map((m) => {
        const verb = footnoteVerb(m.evidenceKind);
        const state = forgotten[m.cardId];
        const isOpen = open === m.cardId;
        return (
          <div key={m.cardId} className={`footnote verb-${verb === "我猜" ? "guess" : verb === "想起" ? "recall" : "basis"}${state === "done" ? " is-forgotten" : ""}`}>
            <button
              type="button"
              className="footnote-line"
              aria-expanded={isOpen}
              onClick={() => setOpen(isOpen ? null : m.cardId)}
              title={m.body}
            >
              · {verb}：{m.title}
            </button>
            {isOpen && (
              <div className="footnote-card" role="note">
                <p className="footnote-body">{m.body}</p>
                <p className="footnote-meta">
                  <span className="badge">{provenanceBadge(m.evidenceKind)}</span>
                  <span>{scopeLabel(m.scope)}</span>
                  <code>{m.evidenceKind}</code>
                </p>
                {m.sourceQuote && <blockquote className="footnote-quote">“{m.sourceQuote}”</blockquote>}
                <div className="footnote-actions">
                  {state === "done" ? (
                    <span className="muted">好，不再这样以为了</span>
                  ) : (
                    <button type="button" className="quiet-button" disabled={state === "pending"} onClick={() => forget(m.cardId)}>
                      {state === "failed" ? "[不对] · 再试一次" : "[不对]"}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
