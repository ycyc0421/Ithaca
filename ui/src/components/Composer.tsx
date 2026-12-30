import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { WorkJobSummary } from "../api/types.ts";

export interface SteerTarget {
  branchId: string;
  label: string;
}

function jobLabel(job: WorkJobSummary): string {
  return job.goal?.trim() || "页边的那件工作";
}

/** `↳ <goal> · 运行中… ■` — background work as quiet margin whispers. */
export function MarginJobs({
  jobs,
  onCancel,
  onOpen,
}: {
  jobs: WorkJobSummary[];
  onCancel: (branchId: string) => Promise<{ statusNote: string }>;
  onOpen: () => void;
}) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  if (!jobs.length && !Object.keys(notes).length) return null;
  const stop = async (branchId: string) => {
    setNotes((n) => ({ ...n, [branchId]: "正在停下…" }));
    try {
      const r = await onCancel(branchId);
      setNotes((n) => ({ ...n, [branchId]: r.statusNote || "已停下" }));
    } catch (err) {
      setNotes((n) => ({ ...n, [branchId]: `没停下：${(err as Error).message}` }));
    }
    setTimeout(() => setNotes((n) => {
      const { [branchId]: _gone, ...rest } = n;
      return rest;
    }), 6000);
  };
  const ids = new Set(jobs.map((j) => j.branchId));
  return (
    <ul className="margin-jobs" aria-label="页边在途的工作">
      {jobs.map((job) => (
        <li key={job.branchId} className="margin-job">
          <button type="button" className="margin-job-goal" onClick={onOpen}>
            ↳ {jobLabel(job)} · {notes[job.branchId] ?? (job.isDistilling ? "正在写回信…" : job.activeToolLabel ? `正在 ${job.activeToolLabel}…` : "运行中…")}
          </button>
          {!notes[job.branchId] && (
            <button type="button" className="margin-job-stop" title="停下这件工作（不影响眼前的对话）" aria-label={`停下：${jobLabel(job)}`} onClick={() => stop(job.branchId)}>
              ■
            </button>
          )}
        </li>
      ))}
      {Object.entries(notes)
        .filter(([id]) => !ids.has(id))
        .map(([id, note]) => (
          <li key={id} className="margin-job is-settled">
            ↳ {note}
          </li>
        ))}
    </ul>
  );
}

export function BusyLine({ busy, toolLabel, isCompacting }: { busy: boolean; toolLabel: string | null; isCompacting: boolean }) {
  if (!busy && !isCompacting) return null;
  const text = toolLabel ? `正在调用 ${toolLabel}…` : busy ? "正在思考…" : "正在把旧页折好…";
  return (
    <p className="busy-line" role="status" aria-live="polite">
      <span className="breath" aria-hidden="true">◦</span> {text}
      {busy && <span className="busy-hint"> · Esc 打断眼前这一轮</span>}
    </p>
  );
}

/**
 * The composer never locks. While Ithaca is busy, Enter still sends (the
 * kernel moves the running work into the margin); Alt+Enter speaks to the
 * work itself; Esc interrupts only the foreground turn.
 */
export function Composer({
  busy,
  disabled,
  steerTargets,
  onSend,
  onSteer,
  onAbort,
  autoFocusKey,
  leading,
}: {
  busy: boolean;
  disabled?: boolean;
  steerTargets: SteerTarget[];
  onSend: (text: string) => void;
  onSteer: (branchId: string, text: string) => Promise<unknown>;
  onAbort: () => void;
  autoFocusKey: string;
  /** Quiet controls at the start of the row (the model picker). */
  leading?: ReactNode;
}) {
  const [text, setText] = useState("");
  const [targetId, setTargetId] = useState<string | null>(null);
  const [steerNote, setSteerNote] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);

  const target = steerTargets.find((t) => t.branchId === targetId) ?? steerTargets[0] ?? null;

  useEffect(() => {
    ref.current?.focus();
  }, [autoFocusKey]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 320) + "px";
  }, [text]);

  const submit = () => {
    const t = text.trim();
    if (!t || disabled) return;
    onSend(t);
    setText("");
  };

  const steer = async () => {
    const t = text.trim();
    if (!t || !target) return;
    setText("");
    setSteerNote(`↳ 递给「${target.label}」…`);
    try {
      await onSteer(target.branchId, t);
      setSteerNote(`↳ 已递给「${target.label}」`);
    } catch (err) {
      setText(t);
      setSteerNote(`没递到：${(err as Error).message}`);
    }
    setTimeout(() => setSteerNote(null), 3000);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Never act mid-IME composition (pinyin/kana candidates use Enter).
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && e.altKey) {
      e.preventDefault();
      if (target) void steer();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      submit();
      return;
    }
    if (e.key === "Escape" && busy) {
      e.preventDefault();
      e.stopPropagation();
      onAbort();
    }
  };

  const placeholder = busy ? "接着说（原工作会自动退到页边继续）…" : "写下你想说的…";

  return (
    <div className="composer">
      <textarea
        ref={ref}
        className="composer-input"
        rows={1}
        value={text}
        placeholder={placeholder}
        aria-label="写给 Ithaca"
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        onCompositionStart={() => (composing.current = true)}
        onCompositionEnd={() => (composing.current = false)}
      />
      <div className="composer-row">
        {leading}
        <span className="composer-keys">
          Enter 送出 · Shift+Enter 换行{busy ? " · Esc 打断" : ""}
        </span>
        {steerNote && <span className="composer-note">{steerNote}</span>}
        {target && (
          <span className="steer">
            {steerTargets.length > 1 && (
              <select
                className="steer-chip"
                aria-label="对哪件工作说"
                value={target.branchId}
                onChange={(e) => setTargetId(e.target.value)}
              >
                {steerTargets.map((t) => (
                  <option key={t.branchId} value={t.branchId}>
                    {t.label}
                  </option>
                ))}
              </select>
            )}
            <button type="button" className="quiet-button steer-button" disabled={!text.trim()} onClick={() => void steer()} title={`对「${target.label}」补充说明`}>
              ↳ 对它说 <kbd>Alt+Enter</kbd>
            </button>
          </span>
        )}
      </div>
    </div>
  );
}
