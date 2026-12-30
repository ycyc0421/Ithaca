import { useCallback, useEffect, useState } from "react";
import { api } from "../api/client.ts";
import type { InspectResponse, ProjectionInspect } from "../api/types.ts";
import type { DeskModel } from "../hooks/useDesk.ts";
import { compactNumber } from "../lib/format.ts";

const ZONE_LABEL: Record<string, string> = {
  zone0: "zone0 · 记忆前缀",
  zone1_fold: "zone1 · 折痕摘要",
  zone1_verbatim: "zone1 · 原文",
  zone2_tail: "zone2 · 召回尾巴",
};

/** Axiom 1, zero black box: the one deliberately dense, monospace page. */
export function XRayPage({ deskId, model }: { deskId: string; model: DeskModel }) {
  const [projection, setProjection] = useState<ProjectionInspect | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ref, setRef] = useState("");
  const [entity, setEntity] = useState<Extract<InspectResponse, { mode: "entity" }>["result"] | null>(null);
  const [openMsg, setOpenMsg] = useState<number | null>(null);
  const [showPrompt, setShowPrompt] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const r = await api.inspect(deskId);
      if (r.mode === "projection") setProjection(r.projection);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [deskId]);

  useEffect(() => {
    void load();
  }, [load]);

  const lookup = async () => {
    const q = ref.trim();
    if (!q) return;
    try {
      const r = await api.inspect(deskId, q);
      setEntity(r.mode === "entity" ? r.result : null);
    } catch (err) {
      setEntity({ allowed: false, reason: (err as Error).message });
    }
  };

  const ctx = model.context;
  const cache = projection?.cacheHitPct ?? ctx.cacheHitPct;

  return (
    <div className="xray-page mono">
      <div className="xray-head">
        <h3 className="page-title">透视 <span className="muted">· Ithaca 此刻真正看到的</span></h3>
        <button type="button" className="quiet-button" onClick={() => void load()}>
          重新透视
        </button>
      </div>
      {error && <p className="fb-error">{error}</p>}
      <dl className="xray-grid">
        <dt>prefixDigest</dt>
        <dd>{projection?.prefixDigest ?? "—"}</dd>
        <dt>tokens</dt>
        <dd>
          ~{compactNumber(projection?.tokenEstimate ?? ctx.tokenEstimate)}
          {ctx.softLimitTokens > 0 && (
            <span className="muted">
              {" "}
              / soft {compactNumber(ctx.softLimitTokens)} · hard {compactNumber(ctx.hardLimitTokens)}
            </span>
          )}
        </dd>
        <dt>KV-cache hit</dt>
        <dd>{cache === null || cache === undefined ? "—" : `${Math.round(cache)}%`}</dd>
        <dt>branch</dt>
        <dd>{projection?.branchId ?? "—"}</dd>
        <dt>omittedByAudience</dt>
        <dd>{projection?.omittedByAudienceCount ?? 0}</dd>
        <dt>omittedOpenToolGroups</dt>
        <dd>{projection?.omittedOpenToolGroupsCount ?? 0}</dd>
        <dt>checkpointBypassedForTaint</dt>
        <dd>{projection ? String(projection.checkpointBypassedForTaint) : "—"}</dd>
        <dt>activeCards</dt>
        <dd>{projection?.activeCardIds.length ?? 0}</dd>
        <dt>tools</dt>
        <dd className="xray-tools">{projection?.tools.length ? projection.tools.map((t) => <code key={t}>{t}</code>) : "—"}</dd>
      </dl>

      {projection && (
        <section className="xray-section">
          <button type="button" className="quiet-button" aria-expanded={showPrompt} onClick={() => setShowPrompt((v) => !v)}>
            {showPrompt ? "▾" : "▸"} systemPrompt <span className="muted">({projection.systemPrompt.length} chars)</span>
          </button>
          {showPrompt && <pre className="xray-pre">{projection.systemPrompt}</pre>}
        </section>
      )}

      {projection && (
        <section className="xray-section">
          <h4>messages <span className="muted">({projection.messages.length})</span></h4>
          <ol className="xray-messages">
            {projection.messages.map((m) => (
              <li key={m.index} className={`xray-msg z-${m.zone}`}>
                <button type="button" className="xray-msg-line" aria-expanded={openMsg === m.index} onClick={() => setOpenMsg(openMsg === m.index ? null : m.index)}>
                  <span className="xray-idx">{m.index}</span>
                  <span className="xray-zone">{ZONE_LABEL[m.zone] ?? m.zone}</span>
                  <span className="xray-role">{m.role}</span>
                  <span className="xray-preview">{m.preview}</span>
                </button>
                {openMsg === m.index && <pre className="xray-pre">{m.content}</pre>}
              </li>
            ))}
          </ol>
        </section>
      )}

      <section className="xray-section">
        <h4>ref</h4>
        <form
          className="xray-ref"
          onSubmit={(e) => {
            e.preventDefault();
            void lookup();
          }}
        >
          <input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="ar_… / br_… / ev_…" spellCheck={false} aria-label="查一个引用" />
          <button type="submit" className="quiet-button">
            查
          </button>
        </form>
        {entity && (
          <pre className={`xray-pre${entity.allowed ? "" : " is-denied"}`}>
            {entity.allowed ? `${entity.kind ?? "entity"}\n${JSON.stringify(entity.data, null, 2)}` : `denied: ${entity.reason ?? "not visible on this desk"}`}
          </pre>
        )}
      </section>
    </div>
  );
}
