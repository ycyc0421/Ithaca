import { useState } from "react";
import type { WorkJobSummary } from "../api/types.ts";
import type { DeskModel } from "../hooks/useDesk.ts";
import { compactNumber, relativeTime } from "../lib/format.ts";

const STATUS: Record<string, string> = {
  running: "运行中",
  queued: "排队中",
  suspended: "挂起",
  paused: "暂停",
  interrupted: "被打断",
  idle: "歇着",
};

function statusText(job: WorkJobSummary): string {
  if (job.isDistilling) return "正在写回信";
  if (job.lifecycleStatus === "completed") return "已完成";
  if (job.lifecycleStatus === "cancelled") return "已停下";
  if (job.lifecycleStatus === "archived") return "已归档";
  return STATUS[job.runStatus] ?? job.runStatus;
}

function isActive(job: WorkJobSummary): boolean {
  return (job.lifecycleStatus ?? "active") === "active";
}

export function WorkPage({ model }: { model: DeskModel }) {
  const jobs = [...model.workJobs].sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const activeJobs = jobs.filter(isActive);
  const [target, setTarget] = useState<string>("");
  const [text, setText] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [stopping, setStopping] = useState<Record<string, string>>({});
  const steerTo = activeJobs.find((j) => j.branchId === target) ?? activeJobs[0];

  const stop = async (job: WorkJobSummary) => {
    setStopping((s) => ({ ...s, [job.branchId]: "正在停下…" }));
    try {
      const r = await model.cancelWork(job.branchId);
      setStopping((s) => ({ ...s, [job.branchId]: r.statusNote || "已停下" }));
    } catch (err) {
      setStopping((s) => ({ ...s, [job.branchId]: `没停下：${(err as Error).message}` }));
    }
  };

  const steer = async () => {
    const t = text.trim();
    if (!t || !steerTo) return;
    setNote("递过去…");
    try {
      await model.steer(steerTo.branchId, t);
      setText("");
      setNote(`已递给「${steerTo.goal ?? "那件工作"}」`);
    } catch (err) {
      setNote(`没递到：${(err as Error).message}`);
    }
  };

  return (
    <div className="work-page">
      <h3 className="page-title">工作 <span className="muted">· 这张书桌上 Ithaca 自己在忙的事</span></h3>
      {!jobs.length && <p className="page-empty">页边空空的。需要时 Ithaca 会自己把工作挪到这里。</p>}
      <ul className="work-list">
        {jobs.map((job) => (
          <li key={job.branchId} className={`work-item${isActive(job) ? " is-active" : ""}`}>
            <div className="work-head">
              <span className="work-goal">{job.goal || "（没写目标的工作）"}</span>
              <span className={`work-status st-${job.lifecycleStatus === "active" || !job.lifecycleStatus ? job.runStatus : job.lifecycleStatus}`}>{statusText(job)}</span>
            </div>
            <div className="work-meta">
              {job.turns !== undefined && <span>{job.turns} 轮</span>}
              {job.tokensUsed !== undefined && <span>~{compactNumber(job.tokensUsed)} tok</span>}
              {job.stagedFileCount !== undefined && job.stagedFileCount > 0 && <span>暂存 {job.stagedFileCount} 个文件</span>}
              {(job.updatedAt ?? job.startedAt) !== undefined && <span>{relativeTime((job.updatedAt ?? job.startedAt)!)}</span>}
            </div>
            {job.activeToolLabel && <p className="work-tool">◦ 正在 {job.activeToolLabel}…</p>}
            {job.recentTools && job.recentTools.length > 0 && (
              <p className="work-tools">
                {job.recentTools.slice(-6).map((t, i) => (
                  <code key={i} className={t.isError ? "is-error" : ""}>
                    {t.toolName}
                  </code>
                ))}
              </p>
            )}
            {(stopping[job.branchId] || job.statusNote) && <p className="work-note">{stopping[job.branchId] ?? job.statusNote}</p>}
            {isActive(job) && job.runStatus !== "idle" && !stopping[job.branchId] && (
              <button type="button" className="quiet-button stop" onClick={() => void stop(job)}>
                ■ 停止
              </button>
            )}
          </li>
        ))}
      </ul>
      {activeJobs.length > 0 && (
        <form
          className="steer-form"
          onSubmit={(e) => {
            e.preventDefault();
            void steer();
          }}
        >
          {activeJobs.length > 1 && (
            <select className="steer-chip" value={steerTo?.branchId ?? ""} onChange={(e) => setTarget(e.target.value)} aria-label="补充给哪件工作">
              {activeJobs.map((j) => (
                <option key={j.branchId} value={j.branchId}>
                  {j.goal ?? "那件工作"}
                </option>
              ))}
            </select>
          )}
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="对这件工作补充说明（Steer）…" aria-label="对这件工作补充说明" />
          {note && <p className="muted steer-note">{note}</p>}
        </form>
      )}
    </div>
  );
}
