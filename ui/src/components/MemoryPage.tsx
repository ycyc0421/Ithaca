import { useState } from "react";
import type { MemoryCardRecord } from "../api/types.ts";
import type { DeskModel } from "../hooks/useDesk.ts";
import { provenanceBadge } from "../lib/provenance.ts";

function CardRow({ card, onForget }: { card: MemoryCardRecord; onForget: (id: string) => Promise<unknown> }) {
  const [state, setState] = useState<"idle" | "pending" | "done" | "failed">("idle");
  const forget = async () => {
    setState("pending");
    try {
      await onForget(card.id);
      setState("done");
    } catch {
      setState("failed");
    }
  };
  return (
    <li className={`memory-card ev-${card.evidenceKind}${state === "done" ? " is-forgotten" : ""}`}>
      <div className="memory-head">
        <span className="memory-title">{card.title}</span>
        <span className="badge">{provenanceBadge(card.evidenceKind)}</span>
        {card.pinned && <span className="badge">常驻</span>}
      </div>
      <p className="memory-body">{card.body}</p>
      <div className="memory-actions">
        {state === "done" ? (
          <span className="muted">好，不再这样以为了</span>
        ) : (
          <button type="button" className="quiet-button" disabled={state === "pending"} onClick={() => void forget()}>
            {state === "failed" ? "忘掉 · 再试一次" : "忘掉"}
          </button>
        )}
      </div>
    </li>
  );
}

export function MemoryPage({ model }: { model: DeskModel }) {
  const cards = model.memoryCards.filter((c) => c.status === "active" || c.status === "candidate" || c.status === "stale");
  const personal = cards.filter((c) => c.scope === "personal");
  const project = cards.filter((c) => c.scope === "project");
  const other = cards.filter((c) => c.scope !== "personal" && c.scope !== "project");
  return (
    <div className="memory-page">
      <h3 className="page-title">记忆 <span className="muted">· 这张书桌上 Ithaca 看得见的</span></h3>
      {!cards.length && <p className="page-empty">这里还没有记住什么。</p>}
      {personal.length > 0 && (
        <section>
          <h4 className="memory-group">关于你 <span className="muted">· personal</span></h4>
          <ul className="memory-list">
            {personal.map((c) => (
              <CardRow key={c.id} card={c} onForget={model.forget} />
            ))}
          </ul>
        </section>
      )}
      {project.length > 0 && (
        <section>
          <h4 className="memory-group">关于这里 <span className="muted">· project</span></h4>
          <ul className="memory-list">
            {project.map((c) => (
              <CardRow key={c.id} card={c} onForget={model.forget} />
            ))}
          </ul>
        </section>
      )}
      {other.length > 0 && (
        <section>
          <h4 className="memory-group">其他</h4>
          <ul className="memory-list">
            {other.map((c) => (
              <CardRow key={c.id} card={c} onForget={model.forget} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
