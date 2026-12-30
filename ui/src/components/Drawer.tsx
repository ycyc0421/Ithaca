import { useEffect, useRef } from "react";
import type { DeskModel } from "../hooks/useDesk.ts";
import { LettersPage } from "./LettersPage.tsx";
import { MemoryPage } from "./MemoryPage.tsx";
import { WorkPage } from "./WorkPage.tsx";
import { XRayPage } from "./XRayPage.tsx";

export type DrawerPage = "work" | "letters" | "memory" | "xray";

const PAGES: Array<{ id: DrawerPage; label: string }> = [
  { id: "work", label: "工作" },
  { id: "letters", label: "回信" },
  { id: "memory", label: "记忆" },
  { id: "xray", label: "透视" },
];

export function Drawer({
  open,
  page,
  onPage,
  onClose,
  deskId,
  model,
  homePath,
}: {
  open: boolean;
  page: DrawerPage;
  onPage: (p: DrawerPage) => void;
  onClose: () => void;
  deskId: string;
  model: DeskModel;
  homePath: string | null;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (open) ref.current?.focus();
  }, [open, page]);

  // Completely absent when closed: the page belongs to the conversation.
  if (!open) return null;

  const counts: Partial<Record<DrawerPage, number>> = {
    work: model.activeJobs.length,
    letters: model.openProposals.length,
    memory: model.memoryCards.length,
  };

  return (
    <aside
      ref={ref}
      tabIndex={-1}
      className="drawer"
      aria-label="抽屉"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <nav className="drawer-tabs" role="tablist" aria-label="抽屉的四页">
        {PAGES.map((p) => (
          <button
            key={p.id}
            type="button"
            role="tab"
            aria-selected={page === p.id}
            className={`drawer-tab${page === p.id ? " is-active" : ""}`}
            onClick={() => onPage(p.id)}
          >
            {p.label}
            {counts[p.id] ? <span className="tab-count">{counts[p.id]}</span> : null}
          </button>
        ))}
        <span className="spacer" />
        <button type="button" className="icon-button" aria-label="合上抽屉" title="合上（Esc）" onClick={onClose}>
          ×
        </button>
      </nav>
      <div className="drawer-page" role="tabpanel">
        {page === "work" && <WorkPage model={model} />}
        {page === "letters" && <LettersPage deskId={deskId} model={model} homePath={homePath} />}
        {page === "memory" && <MemoryPage model={model} />}
        {page === "xray" && <XRayPage deskId={deskId} model={model} />}
      </div>
    </aside>
  );
}
