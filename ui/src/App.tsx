import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, newId } from "./api/client.ts";
import type { BootstrapResponse, DeskSummary, ModelUpdateInput } from "./api/types.ts";
import { Bookshelf } from "./components/Bookshelf.tsx";
import { BusyLine, Composer, MarginJobs, type SteerTarget } from "./components/Composer.tsx";
import { Drawer, type DrawerPage } from "./components/Drawer.tsx";
import { ModelPicker, type ModelChoiceState } from "./components/ModelPicker.tsx";
import { Timeline } from "./components/Timeline.tsx";
import { AudienceRibbon, TitleBar } from "./components/TitleBar.tsx";
import { useDesk, type DeskSignal } from "./hooks/useDesk.ts";
import { useFolderDrop } from "./hooks/useFolderDrop.ts";
import { useReadingMode, useTheme } from "./hooks/useTheme.ts";
import { PresenceBus } from "./lib/presence.ts";
import { decideRoute, deskPath } from "./lib/routing.ts";
import { desktop } from "./platform/desktop.ts";

const WINDOW_ID = newId();

function choiceFrom(b: BootstrapResponse): ModelChoiceState {
  return {
    defaultModel: b.identity.defaultModel,
    reasoningEffort: b.identity.reasoningEffort ?? null,
    availableModels: b.availableModels ?? [],
  };
}

/** The Study's model + thinking depth: optimistic on click, reconciled with the daemon's answer. */
function useModelChoice(boot: BootstrapResponse | null) {
  const [choice, setChoice] = useState<ModelChoiceState | null>(null);
  const latest = useRef(0);
  const choiceRef = useRef(choice);
  choiceRef.current = choice;
  useEffect(() => {
    if (boot) setChoice(choiceFrom(boot));
  }, [boot]);
  // Another window may have switched models; re-read when this one comes back into focus.
  useEffect(() => {
    if (!boot) return;
    const onFocus = () => {
      const request = latest.current;
      api.bootstrap().then((b) => request === latest.current && setChoice(choiceFrom(b))).catch(() => undefined);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [boot]);
  const update = useCallback(async (input: ModelUpdateInput) => {
    const request = ++latest.current;
    const before = choiceRef.current;
    setChoice((c) => {
      if (!c) return c;
      return {
        ...c,
        ...(input.provider && input.modelId && { defaultModel: { provider: input.provider, modelId: input.modelId } }),
        ...(input.reasoningEffort !== undefined && { reasoningEffort: input.reasoningEffort }),
      };
    });
    try {
      const r = await api.updateModel(input);
      if (request === latest.current) setChoice({ defaultModel: r.defaultModel, reasoningEffort: r.reasoningEffort, availableModels: r.availableModels });
    } catch (err) {
      if (request === latest.current) setChoice(before);
      throw err;
    }
  }, []);
  return { choice, update };
}

export function App() {
  const [boot, setBoot] = useState<BootstrapResponse | null>(null);
  const [desks, setDesks] = useState<DeskSummary[]>([]);
  const [deskId, setDeskId] = useState<string | null>(null);
  const [homePath, setHomePath] = useState<string | null>(null);
  const [fatal, setFatal] = useState<ApiError | Error | null>(null);
  const models = useModelChoice(boot);

  useEffect(() => {
    const route = decideRoute(window.location.pathname, window.location.search);
    if (route.kind === "auth") {
      window.location.replace(route.href);
      return;
    }
    let cancelled = false;
    api
      .bootstrap()
      .then((b) => {
        if (cancelled) return;
        setBoot(b);
        setDesks(b.desks);
        if (route.kind === "desk") {
          setDeskId(route.deskId);
        } else {
          window.history.replaceState(null, "", deskPath(b.defaultDeskId));
          setDeskId(b.defaultDeskId);
        }
      })
      .catch((err: Error) => !cancelled && setFatal(err));
    api
      .browse()
      .then((r) => !cancelled && setHomePath(r.homePath))
      .catch(() => undefined);
    const onPop = () => {
      const r = decideRoute(window.location.pathname, "");
      if (r.kind === "desk") setDeskId(r.deskId);
    };
    window.addEventListener("popstate", onPop);
    return () => {
      cancelled = true;
      window.removeEventListener("popstate", onPop);
    };
  }, []);

  const deskListRequest = useRef(0);
  const refreshDesks = useCallback(() => {
    const request = ++deskListRequest.current;
    api
      .listDesks()
      .then((r) => {
        if (request === deskListRequest.current) setDesks(r.desks);
      })
      .catch(() => undefined);
  }, []);

  const navigate = useCallback((id: string) => {
    window.history.pushState(null, "", deskPath(id));
    setDeskId(id);
  }, []);

  if (fatal) return <Gate error={fatal} />;
  if (!boot || !deskId) return <div className="loading-page" aria-busy="true"><span className="breath">◦</span></div>;

  return (
    <DeskView
      key={deskId}
      deskId={deskId}
      desks={desks}
      homePath={homePath}
      onNavigate={navigate}
      onDesksChanged={refreshDesks}
      onDeskCreated={(d) => setDesks((ds) => (ds.some((x) => x.id === d.id) ? ds : [...ds, d]))}
      modelChoice={models.choice}
      onModelChange={models.update}
    />
  );
}

function Gate({ error }: { error: Error }) {
  const unauthorized = error instanceof ApiError && (error.status === 401 || error.status === 403);
  return (
    <main className="gate">
      <h1>Ithaca</h1>
      {unauthorized ? (
        <>
          <p>这扇门需要钥匙。</p>
          <p className="muted">
            在终端运行 <code>ithaca web</code>，它会带着一次性的钥匙为你打开书房。
          </p>
        </>
      ) : (
        <>
          <p>书房暂时没有应门。</p>
          <p className="muted">
            确认 <code>ithaca serve</code> 还在运行，然后刷新这一页。<br />
            <span className="mono">{error.message}</span>
          </p>
        </>
      )}
    </main>
  );
}

function openDeskWindow(id: string) {
  desktop.openDeskWindow(id, deskPath(id));
}

function DeskView({
  deskId,
  desks,
  homePath,
  onNavigate,
  onDesksChanged,
  onDeskCreated,
  modelChoice = null,
  onModelChange,
}: {
  deskId: string;
  desks: DeskSummary[];
  homePath: string | null;
  onNavigate: (id: string) => void;
  onDesksChanged: () => void;
  onDeskCreated: (d: DeskSummary) => void;
  modelChoice?: ModelChoiceState | null;
  onModelChange?: (input: ModelUpdateInput) => Promise<void>;
}) {
  const { theme, cycle } = useTheme();
  const readingMode = useReadingMode(theme);
  const [shelfOpen, setShelfOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerPage, setDrawerPage] = useState<DrawerPage>("work");
  const [dropNote, setDropNote] = useState<string | null>(null);
  const dropTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dropRequest = useRef(0);
  const presence = useRef<PresenceBus | null>(null);
  const unseen = useRef(0);
  const desksRef = useRef(desks);
  desksRef.current = desks;

  const onSignal = useCallback((s: DeskSignal) => {
    const away = document.hidden || !document.hasFocus();
    if (!away) return;
    unseen.current += 1;
    if (!presence.current?.canNotify()) return;
    if (!desktop.isDesktop && (typeof Notification !== "function" || Notification.permission !== "granted")) return;
    // Unknown origin desks count as private: the desktop shell then mutes them while an audience desk is on screen.
    const origin = desksRef.current.find((d) => d.id === s.originDeskId);
    desktop.notify({
      title: s.title, body: s.body, deskId: s.originDeskId, kind: s.kind,
      isPrivate: (origin?.audienceKind ?? "private") === "private",
    });
  }, []);

  const model = useDesk(deskId, { onSignal, onDesksChanged });
  const desk = model.desk ?? desks.find((d) => d.id === deskId) ?? null;
  const audience = desk?.audienceKind ?? "private";

  useEffect(() => {
    if (shelfOpen) onDesksChanged();
  }, [shelfOpen, onDesksChanged]);

  useEffect(() => {
    window.addEventListener("focus", onDesksChanged);
    return () => window.removeEventListener("focus", onDesksChanged);
  }, [onDesksChanged]);

  // Presence beacon: lets other windows hush private notifications while
  // a group / shared_screen desk is on screen.
  useEffect(() => {
    const bus = new PresenceBus({
      windowId: WINDOW_ID,
      deskId,
      audienceKind: audience,
      visible: !document.hidden,
      focused: document.hasFocus(),
    });
    presence.current = bus;
    bus.start();
    const sync = () => {
      bus.update({ visible: !document.hidden, focused: document.hasFocus() });
      if (!document.hidden && document.hasFocus()) unseen.current = 0;
    };
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      bus.stop();
      presence.current = null;
    };
  }, [deskId, audience]);

  // Window title + theme-color follow the desk and its atmosphere.
  useEffect(() => {
    document.title = desk ? `${desk.title} · Ithaca` : "Ithaca";
  }, [desk?.title]);
  useEffect(() => {
    const paper = getComputedStyle(document.querySelector(".app") ?? document.documentElement).getPropertyValue("--paper").trim();
    if (!paper) return;
    for (const m of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) m.content = paper;
  }, [audience, theme]);
  // Native window chrome + the shell's privacy muting follow the page's light and audience.
  useEffect(() => {
    desktop.setTheme(readingMode, audience);
  }, [readingMode, audience]);

  // Desktop: drop a local folder onto the Study to open (or create) its Desk.
  const resetDrop = () => {
    dropRequest.current++;
    if (dropTimer.current !== null) clearTimeout(dropTimer.current);
    dropTimer.current = null;
  };
  useEffect(() => resetDrop, []);

  const dropError = (message = "只能放上一个文件夹") => {
    resetDrop();
    setDropNote(message);
    dropTimer.current = setTimeout(() => {
      dropTimer.current = null;
      setDropNote(null);
    }, 3600);
  };
  const dropping = useFolderDrop(desktop.isDesktop, (path) => {
    resetDrop();
    const request = dropRequest.current;
    setDropNote("正在摊开…");
    api
      .createDesk({ workspaceRoot: path, reuseExistingForWorkspace: true })
      .then(({ desk: d }) => {
        if (request !== dropRequest.current) return;
        setDropNote(null);
        onDeskCreated(d);
        onDesksChanged();
        if (d.id !== deskId) openDeskWindow(d.id);
      })
      .catch((err: Error) => {
        if (request !== dropRequest.current) return;
        if (err instanceof ApiError && err.code === "INVALID_PATH") dropError();
        else dropError(`摊不开：${err.message}`);
      });
  }, dropError);

  const openDrawer = useCallback((page?: DrawerPage) => {
    if (page) setDrawerPage(page);
    setDrawerOpen(true);
  }, []);

  // Global keys: ⌘K bookshelf, ⌘. drawer, Esc closes overlays or interrupts.
  const busyRef = useRef(model.busy);
  busyRef.current = model.busy;
  const abortRef = useRef(model.abort);
  abortRef.current = model.abort;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && (e.key === "k" || e.key === "K")) {
        e.preventDefault();
        setShelfOpen((v) => !v);
      } else if (mod && e.key === ".") {
        e.preventDefault();
        setDrawerOpen((v) => !v);
      } else if (e.key === "Escape" && !e.defaultPrevented) {
        if (busyRef.current) void abortRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const send = useCallback(
    (text: string) => {
      if (!desktop.isDesktop && typeof Notification === "function" && Notification.permission === "default") {
        void Notification.requestPermission().catch(() => undefined);
      }
      void model.send(text);
    },
    [model.send],
  );

  const steerTargets: SteerTarget[] = model.activeJobs.map((j) => ({ branchId: j.branchId, label: j.goal?.trim() || "页边的那件工作" }));
  if (model.toolLabel && desk?.foregroundBranchId && model.busy && !steerTargets.some((t) => t.branchId === desk.foregroundBranchId)) {
    steerTargets.unshift({ branchId: desk.foregroundBranchId, label: `眼前这件（${model.toolLabel}）` });
  }

  const emptyHint = !model.loaded
    ? ""
    : desk?.workspaceRoot
      ? "桌上摊着这个文件夹。从哪儿说起？"
      : desk?.audienceKind === "private"
        ? "一张干净的书桌。想到什么就写下来。"
        : "这张桌子前有别人。这里看不到你的私事。";

  // A Desk with no turns yet: the greeting and composer sit together in the upper middle of
  // the window, like a writing pad placed in front of you. The first turn docks it below.
  const isEmpty = model.loaded && model.rows.length === 0 && !model.loadError;

  const dockContents = (
    <>
      {model.whispers.length > 0 && (
        <ul className="whispers" aria-live="polite">
          {model.whispers.map((w) => (
            <li key={w.id}>{w.text}</li>
          ))}
        </ul>
      )}
      <MarginJobs jobs={model.activeJobs} onCancel={model.cancelWork} onOpen={() => openDrawer("work")} />
      <BusyLine busy={model.busy} toolLabel={model.toolLabel} isCompacting={model.isCompacting} />
      <Composer
        busy={model.busy}
        steerTargets={steerTargets}
        onSend={send}
        onSteer={model.steer}
        onAbort={() => void model.abort()}
        autoFocusKey={deskId}
        leading={modelChoice && onModelChange ? <ModelPicker choice={modelChoice} onChange={onModelChange} /> : null}
      />
      {!model.connected && model.loaded && <p className="offline-note">· 与书房的连线断了，正在重连…</p>}
    </>
  );

  return (
    <div className="app" data-audience={audience} data-empty={isEmpty ? "true" : undefined} data-drawer={drawerOpen ? "open" : "closed"} data-dropping={dropping ? "true" : undefined}>
      {(dropping || dropNote) && (
        <div className="drop-cue" role="status" aria-live="polite">
          <span>{dropNote ?? "放下文件夹，摊开一张书桌"}</span>
        </div>
      )}
      <div className="study-header">
        <TitleBar
          desk={desk}
          homePath={homePath}
          activeCount={model.activeJobs.length}
          letterCount={model.openProposals.length}
          theme={theme}
          onTheme={cycle}
          onOpenShelf={() => setShelfOpen(true)}
          onRename={model.rename}
          onPopOut={() => openDeskWindow(deskId)}
          onTurnPage={model.turnPage}
          onOpenDrawer={openDrawer}
        />
        <AudienceRibbon desk={desk} />
      </div>

      {isEmpty ? (
        <main className="study-stage is-empty">
          <div className="stage-inner">
            {emptyHint && <p className="empty-hint stage-hint">{emptyHint}</p>}
            {dockContents}
          </div>
        </main>
      ) : (
        <>
          <main className="page">
            {model.loadError && !model.loaded ? (
              <div className="timeline is-empty">
                <p className="empty-hint">
                  {model.loadError instanceof ApiError && model.loadError.status === 404
                    ? "找不到这张书桌。也许它被收起来了——按 ⌘K 打开书架。"
                    : `这一页没能翻开：${model.loadError.message}`}
                </p>
              </div>
            ) : (
              <Timeline
                rows={model.rows}
                loaded={model.loaded}
                onRetry={(id) => void model.retry(id)}
                onDiscard={model.discard}
                onForget={model.forget}
                onOpenReceipt={() => openDrawer("letters")}
                emptyHint={emptyHint}
              />
            )}
          </main>

          <footer className={`dock${model.loaded || model.loadError ? "" : " is-loading"}`}>
            <div className="dock-inner">{dockContents}</div>
          </footer>
        </>
      )}

      <Drawer
        open={drawerOpen}
        page={drawerPage}
        onPage={setDrawerPage}
        onClose={() => setDrawerOpen(false)}
        deskId={deskId}
        model={model}
        homePath={homePath}
      />

      <Bookshelf
        open={shelfOpen}
        desks={desks}
        currentDeskId={deskId}
        homePath={homePath}
        onClose={() => setShelfOpen(false)}
        onOpenDesk={(id, newWindow) => {
          setShelfOpen(false);
          if (newWindow) openDeskWindow(id);
          else if (id !== deskId) onNavigate(id);
        }}
        onCreated={(d, newWindow) => {
          setShelfOpen(false);
          onDeskCreated(d);
          onDesksChanged();
          if (newWindow) openDeskWindow(d.id);
          else onNavigate(d.id);
        }}
      />
    </div>
  );
}
