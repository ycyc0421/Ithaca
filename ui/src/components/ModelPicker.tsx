import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { AvailableModelInfo, ModelRef, ModelUpdateInput, ReasoningEffort } from "../api/types.ts";

export interface ModelChoiceState {
  defaultModel: ModelRef;
  reasoningEffort: ReasoningEffort | null;
  availableModels: AvailableModelInfo[];
}

const fullId = (m: ModelRef) => `${m.provider}/${m.modelId}`;
const same = (a: ModelRef) => (b: ModelRef) => a.provider === b.provider && a.modelId === b.modelId;

/** `chatgpt-api/gpt-6.3-astra` → `gpt-6.3-astra`: routing prefixes stay in the tooltip and list. */
export function shortModelName(modelId: string): string {
  return modelId.split("/").at(-1) || modelId;
}

/**
 * Thinking levels come only from the server's config-derived capability: a model with no
 * reasoning, or a single level, has no thinking control at all.
 */
export function thinkingLevelsOf(model: AvailableModelInfo | undefined): ReasoningEffort[] {
  return model && model.reasoning && model.thinkingLevels.length > 1 ? model.thinkingLevels : [];
}

/**
 * An understated model entry in the composer: `gpt-6.3-astra · medium ▾`. Opens an upward
 * paper popover with a filter / custom `provider/model` field, the configured models grouped by
 * provider, and — only when the model supports it — its own thinking levels. ⌘M / Ctrl+M toggles.
 */
export function ModelPicker({
  choice,
  onChange,
}: {
  choice: ModelChoiceState;
  onChange: (input: ModelUpdateInput) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const { defaultModel, reasoningEffort, availableModels } = choice;
  const active = availableModels.find(same(defaultModel));
  const levels = thinkingLevelsOf(active);
  const label = shortModelName(defaultModel.modelId) + (levels.length && reasoningEffort ? ` · ${reasoningEffort}` : "");

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === "m" || e.key === "M") && !e.defaultPrevented) {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!open) {
      setFilter("");
      setError(null);
      return;
    }
    inputRef.current?.focus();
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const groups = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const map = new Map<string, AvailableModelInfo[]>();
    for (const m of availableModels) {
      if (q && !fullId(m).toLowerCase().includes(q) && !(m.name ?? "").toLowerCase().includes(q)) continue;
      map.set(m.provider, [...(map.get(m.provider) ?? []), m]);
    }
    return [...map.entries()];
  }, [availableModels, filter]);

  const apply = async (input: ModelUpdateInput, close: boolean) => {
    setError(null);
    try {
      await onChange(input);
      if (close) setOpen(false);
    } catch (err) {
      setError((err as Error).message || "没能切换");
    }
  };

  const pick = (m: AvailableModelInfo) => {
    if (same(defaultModel)(m)) return;
    // Stay open when the new model has thinking levels to tune; otherwise we're done.
    void apply({ provider: m.provider, modelId: m.modelId }, thinkingLevelsOf(m).length === 0);
  };

  const onFilterKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      return;
    }
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    const value = filter.trim();
    const exact = availableModels.find((m) => fullId(m) === value);
    const matches = groups.flatMap(([, ms]) => ms);
    if (exact) return pick(exact);
    if (matches.length === 1) return pick(matches[0]!);
    const slash = value.indexOf("/");
    if (slash > 0 && slash < value.length - 1 && !/\s/.test(value)) {
      void apply({ provider: value.slice(0, slash), modelId: value.slice(slash + 1) }, true);
    }
  };

  return (
    <div className="model-picker" ref={rootRef}>
      <button
        type="button"
        className={`model-pill${open ? " is-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`${fullId(defaultModel)}${levels.length && reasoningEffort ? ` · 思考 ${reasoningEffort}` : ""} · ⌘M 切换模型`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="model-pill-label">{label}</span>
        <span className="model-pill-caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="model-pop" role="dialog" aria-label="选择模型">
          <input
            ref={inputRef}
            className="model-filter"
            value={filter}
            placeholder="筛选，或输入 provider/model 回车"
            aria-label="筛选或输入模型"
            spellCheck={false}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={onFilterKey}
          />
          <div className="model-list" role="listbox" aria-label="可用的模型">
            {groups.length === 0 && <p className="model-empty">没有匹配的模型 · 回车按 provider/model 直接切换</p>}
            {groups.map(([provider, models]) => (
              <div key={provider} className="model-group" role="group" aria-label={provider}>
                <div className="model-group-label">{provider}</div>
                {models.map((m) => {
                  const selected = same(defaultModel)(m);
                  return (
                    <button
                      key={fullId(m)}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`model-option${selected ? " is-active" : ""}`}
                      title={fullId(m)}
                      onClick={() => pick(m)}
                    >
                      <span className="model-check" aria-hidden="true">{selected ? "✓" : ""}</span>
                      <span className="model-option-name">{m.name ?? m.modelId}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
          {levels.length > 0 && (
            <div className="model-thinking" role="radiogroup" aria-label="思考深度">
              <span className="model-thinking-label">思考深度</span>
              <span className="model-thinking-pills">
                {reasoningEffort === null && (
                  <button type="button" role="radio" aria-checked className="thinking-pill is-active" title="跟随模型自己的默认">
                    默认
                  </button>
                )}
                {levels.map((level) => (
                  <button
                    key={level}
                    type="button"
                    role="radio"
                    aria-checked={reasoningEffort === level}
                    className={`thinking-pill${reasoningEffort === level ? " is-active" : ""}`}
                    onClick={() => reasoningEffort !== level && void apply({ reasoningEffort: level }, true)}
                  >
                    {level}
                  </button>
                ))}
              </span>
            </div>
          )}
          {error && <p className="model-error" role="alert">{error}</p>}
        </div>
      )}
    </div>
  );
}
