import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { api } from "../api/client.ts";
import type { AudienceKind, DeskSummary } from "../api/types.ts";
import { audienceTag, relativeTime, tildify } from "../lib/format.ts";
import { desktop } from "../platform/desktop.ts";
import { FolderBrowser } from "./FolderBrowser.tsx";

export function Bookshelf({
  open,
  desks,
  currentDeskId,
  homePath,
  onClose,
  onOpenDesk,
  onCreated,
}: {
  open: boolean;
  desks: DeskSummary[];
  currentDeskId: string;
  homePath: string | null;
  onClose: () => void;
  onOpenDesk: (deskId: string, newWindow: boolean) => void;
  onCreated: (desk: DeskSummary, newWindow: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [creating, setCreating] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const sorted = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...desks]
      .filter((d) => !q || d.title.toLowerCase().includes(q) || (d.workspaceRoot ?? "").toLowerCase().includes(q) || d.id.toLowerCase().includes(q))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [desks, query]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setCursor(0);
      setCreating(false);
      setTimeout(() => searchRef.current?.focus(), 0);
    }
  }, [open]);

  if (!open) return null;

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      if (creating) setCreating(false);
      else onClose();
      return;
    }
    if (creating) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor((c) => Math.min(c + 1, sorted.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor((c) => Math.max(c - 1, 0));
    } else if (e.key === "Enter") {
      const d = sorted[cursor];
      if (d) onOpenDesk(d.id, e.metaKey || e.ctrlKey || e.shiftKey);
    }
  };

  return (
    <div className="scrim" onMouseDown={onClose}>
      <div
        className="shelf"
        role="dialog"
        aria-modal="true"
        aria-label="书架"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKey}
      >
        <header className="shelf-head">
          <h2>书架 <span className="muted">· 切换或摆一张新书桌</span></h2>
        </header>
        {!creating ? (
          <>
            <input
              ref={searchRef}
              className="shelf-search"
              placeholder="找一张书桌…"
              aria-label="找一张书桌"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setCursor(0);
              }}
            />
            <ul className="shelf-list" role="listbox" aria-label="书桌">
              {sorted.map((d, i) => (
                <li
                  key={d.id}
                  role="option"
                  aria-selected={i === cursor}
                  className={`shelf-desk${i === cursor ? " is-cursor" : ""}${d.id === currentDeskId ? " is-current" : ""}`}
                  onMouseEnter={() => setCursor(i)}
                >
                  <button type="button" className="shelf-desk-main" onClick={() => onOpenDesk(d.id, false)}>
                    <span className="shelf-title">
                      {d.title}
                      {d.id === currentDeskId && <span className="muted"> · 眼前这张</span>}
                    </span>
                    <span className="shelf-meta">
                      <span className="folder-badge small">{d.workspaceRoot ? tildify(d.workspaceRoot, homePath) : "未摊开文件夹"}</span>
                      <span className={`audience-tag small aud-${d.audienceKind}`}>{audienceTag(d.audienceKind, d.id)}</span>
                      {d.activeWorkCount > 0 && <span className="shelf-count">· {d.activeWorkCount} 件在途</span>}
                      {d.openProposalCount > 0 && <span className="shelf-count cue-letter">✉ {d.openProposalCount}</span>}
                      <span className="muted shelf-when">{relativeTime(d.updatedAt)}</span>
                    </span>
                  </button>
                  <button type="button" className="icon-button" title="在新窗口打开" aria-label={`在新窗口打开 ${d.title}`} onClick={() => onOpenDesk(d.id, true)}>
                    ⧉
                  </button>
                </li>
              ))}
              {!sorted.length && <li className="shelf-empty muted">没有这样的书桌</li>}
            </ul>
            <footer className="shelf-foot">
              <button type="button" className="ink-button new-desk" onClick={() => setCreating(true)}>
                + 摆一张新书桌
              </button>
              <span className="muted shelf-keys">↑↓ 选择 · Enter 打开 · ⌘Enter 新窗口 · Esc 合上</span>
            </footer>
          </>
        ) : (
          <DeskCreator
            onCancel={() => setCreating(false)}
            onCreated={(desk, newWindow) => onCreated(desk, newWindow)}
          />
        )}
      </div>
    </div>
  );
}

const AUDIENCES: Array<{ kind: AudienceKind; title: string; note: string }> = [
  { kind: "private", title: "私人书桌", note: "只有你。个人记忆会在这里流动。" },
  { kind: "group", title: "群组书桌", note: "组里的人也看得到。结构上看不到你的私事。" },
  { kind: "shared_screen", title: "投屏脱敏桌", note: "要投到大屏上时用。私人通知全部静默。" },
];

export function DeskCreator({
  onCancel,
  onCreated,
}: {
  onCancel: () => void;
  onCreated: (desk: DeskSummary, newWindow: boolean) => void;
}) {
  const [title, setTitle] = useState("");
  const [audience, setAudience] = useState<AudienceKind>("private");
  const [groupName, setGroupName] = useState("");
  const [withFolder, setWithFolder] = useState(false);
  const [folder, setFolder] = useState<string | null>(null);
  const [browserKey, setBrowserKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const slug = groupName.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  const valid = (audience !== "group" || slug.length > 0) && (!withFolder || Boolean(folder));

  const create = async (newWindow: boolean) => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.createDesk({
        ...(title.trim() ? { title: title.trim() } : {}),
        audienceKind: audience,
        ...(audience === "group" ? { surfaceId: `group:${slug}` } : {}),
        workspaceRoot: withFolder ? folder : null,
        reuseExistingForWorkspace: true,
      });
      onCreated(r.desk, newWindow);
    } catch (err) {
      setError((err as Error).message || "没能摆好");
      setBusy(false);
    }
  };

  return (
    <div className="creator">
      <label className="field">
        <span className="field-label">名字</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="以地方命名：论文、lab、书房…" maxLength={60} autoFocus />
      </label>

      <fieldset className="field">
        <legend className="field-label">谁在场</legend>
        <div className="choice-cards">
          {AUDIENCES.map((a) => (
            <label key={a.kind} className={`choice-card aud-${a.kind}${audience === a.kind ? " is-chosen" : ""}`}>
              <input type="radio" name="audience" value={a.kind} checked={audience === a.kind} onChange={() => setAudience(a.kind)} />
              <span className="choice-title">
                {a.title} <code>{a.kind === "group" ? `group:${slug || "<name>"}` : a.kind}</code>
              </span>
              <span className="choice-note">{a.note}</span>
            </label>
          ))}
        </div>
        {audience === "group" && (
          <label className="field inline">
            <span className="field-label">群组名</span>
            <input value={groupName} onChange={(e) => setGroupName(e.target.value)} placeholder="lab" spellCheck={false} />
          </label>
        )}
      </fieldset>

      <fieldset className="field">
        <legend className="field-label">手边摊着什么</legend>
        <label className="radio-line">
          <input type="radio" name="folder" checked={!withFolder} onChange={() => setWithFolder(false)} />
          不摊开文件夹（纯思考 / 闲聊）
        </label>
        <label className="radio-line">
          <input type="radio" name="folder" checked={withFolder} onChange={() => setWithFolder(true)} />
          摊开一个文件夹
        </label>
        {withFolder && desktop.isDesktop && (
          <div className="native-pick">
            <button
              type="button"
              className="ink-button"
              onClick={async () => {
                const picked = await desktop.pickDirectory(folder);
                if (!picked) return;
                setFolder(picked);
                // Re-open the inline browser at the chosen folder so both views agree.
                setBrowserKey((k) => k + 1);
              }}
            >
              选择本地文件夹…
            </button>
            <span className="muted">{folder ? `已选：${folder}` : "或在下面逐层找"}</span>
          </div>
        )}
        {withFolder && <FolderBrowser key={browserKey} value={folder} onChange={setFolder} />}
      </fieldset>

      {error && <p className="fb-error">{error}</p>}
      <footer className="creator-foot">
        <button type="button" className="quiet-button" onClick={onCancel}>
          算了
        </button>
        <span className="spacer" />
        <button type="button" className="quiet-button" disabled={!valid || busy} onClick={() => void create(true)}>
          在新窗口摆开 ⧉
        </button>
        <button type="button" className="ink-button" disabled={!valid || busy} onClick={() => void create(false)}>
          就在这里摆开
        </button>
      </footer>
    </div>
  );
}
