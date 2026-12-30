import { useEffect, useRef, useState } from "react";
import type { DeskSummary } from "../api/types.ts";
import { audienceTag, tildify } from "../lib/format.ts";
import type { ThemeChoice } from "../hooks/useTheme.ts";
import type { DrawerPage } from "./Drawer.tsx";

const THEME_LABEL: Record<ThemeChoice, string> = { auto: "随天色", day: "日读", night: "夜读" };

export function TitleBar({
  desk,
  homePath,
  activeCount,
  letterCount,
  theme,
  onTheme,
  onOpenShelf,
  onRename,
  onPopOut,
  onTurnPage,
  onOpenDrawer,
}: {
  desk: DeskSummary | null;
  homePath: string | null;
  activeCount: number;
  letterCount: number;
  theme: ThemeChoice;
  onTheme: () => void;
  onOpenShelf: () => void;
  onRename: (title: string) => Promise<unknown>;
  onPopOut: () => void;
  onTurnPage: () => Promise<{ summary: string }>;
  onOpenDrawer: (page?: DrawerPage) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [confirmTurn, setConfirmTurn] = useState(false);
  const [turnNote, setTurnNote] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  const commitRename = async () => {
    const t = draft.trim();
    setEditing(false);
    if (t && desk && t !== desk.title) {
      try {
        await onRename(t);
      } catch {
        /* keep the old title; the daemon said no */
      }
    }
  };

  const turn = async () => {
    setConfirmTurn(false);
    setTurnNote("正在把这一页折起…");
    try {
      await onTurnPage();
      setTurnNote("翻好了，新的一页");
    } catch (err) {
      setTurnNote(`没翻成：${(err as Error).message}`);
    }
    setTimeout(() => setTurnNote(null), 3200);
  };

  const folder = desk?.workspaceRoot ? tildify(desk.workspaceRoot, homePath) : null;

  return (
    <header className="titlebar">
      <div className="titlebar-left">
        {editing ? (
          <input
            ref={inputRef}
            className="title-input"
            value={draft}
            aria-label="书桌名字"
            maxLength={60}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(e) => {
              if (e.key === "Enter") void commitRename();
              if (e.key === "Escape") {
                e.stopPropagation();
                setEditing(false);
              }
            }}
          />
        ) : (
          <>
            <button type="button" className="desk-title" onClick={onOpenShelf} title="书架 · 切换或摆一张新书桌（⌘K）">
              {desk?.title ?? "Ithaca"}
              <span className="desk-caret" aria-hidden="true">⌄</span>
            </button>
            <button
              type="button"
              className="icon-button rename"
              aria-label="给这张书桌改名"
              title="改名"
              onClick={() => {
                setDraft(desk?.title ?? "");
                setEditing(true);
              }}
            >
              ✎
            </button>
          </>
        )}
        <span className={`folder-badge${folder ? "" : " is-empty"}`} title={desk?.workspaceRoot ?? "这张桌上没有摊开文件夹"}>
          {folder ?? "未摊开文件夹"}
        </span>
        {desk && <span className={`audience-tag aud-${desk.audienceKind}`}>{audienceTag(desk.audienceKind, desk.id)}</span>}
        <button type="button" className="quiet-button popout" onClick={onPopOut} title="把这张书桌放到单独的窗口">
          在新窗口打开 ⧉
        </button>
      </div>

      <div className="titlebar-right">
        {turnNote && <span className="title-note">{turnNote}</span>}
        <span className="turn-page-wrap">
          <button
            type="button"
            className="quiet-button"
            aria-expanded={confirmTurn}
            onClick={() => setConfirmTurn((v) => !v)}
            title="将当前讨论折起，开启干净新页"
          >
            翻一页
          </button>
          {confirmTurn && (
            <span className="confirm-pop" role="dialog" aria-label="翻一页">
              <span>将当前讨论折起，开启干净新页</span>
              <span className="confirm-actions">
                <button type="button" className="quiet-button" onClick={() => setConfirmTurn(false)}>
                  算了
                </button>
                <button type="button" className="ink-button" onClick={() => void turn()}>
                  翻页
                </button>
              </span>
            </span>
          )}
        </span>
        <button type="button" className="quiet-button" onClick={onTheme} title="切换阅读光线">
          {THEME_LABEL[theme]}
        </button>
        {activeCount > 0 && (
          <button type="button" className="margin-cue" onClick={() => onOpenDrawer("work")}>
            · {activeCount} 件在途
          </button>
        )}
        {letterCount > 0 && (
          <button type="button" className="margin-cue cue-letter" onClick={() => onOpenDrawer("letters")}>
            ✉ {letterCount} 封回信
          </button>
        )}
        <button type="button" className="margin-cue" onClick={() => onOpenDrawer()} title="打开抽屉（⌘. / Ctrl+.）">
          抽屉 <kbd>⌘.</kbd>
        </button>
      </div>
    </header>
  );
}

export function AudienceRibbon({ desk }: { desk: DeskSummary | null }) {
  if (!desk || desk.audienceKind === "private") return null;
  const text =
    desk.audienceKind === "group" ? `群组 · ${audienceTag("group", desk.id)}` : "共享投屏中 · 私人通知已静默";
  return (
    <div className={`audience-ribbon aud-${desk.audienceKind}`} role="status">
      {text}
    </div>
  );
}
