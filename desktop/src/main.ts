import {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, screen, session, shell, Tray,
  type BrowserWindowConstructorOptions, type IpcMainEvent, type IpcMainInvokeEvent, type MenuItemConstructorOptions,
} from "electron";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveIthacaPaths } from "../../src/config/paths.ts";
import { trayBitmap } from "./icon.ts";
import {
  allowDeskRequest, chromeColors, chromeInsets, chromeMode, classifyUrl, deskAudience, isAudienceKind, isThemeMode,
  OVERLAY_HEIGHT, parseDesktopArgs, parseNotifyPayload, privateMuted, shouldNotify, trayEntries,
  type AudienceKind, type ThemeMode, type WindowPresence,
} from "./policy.ts";
import { Sidecar, sidecarCommand, type DeskSummary } from "./sidecar.ts";
import { boundsFor, debounce, loadWindowState, recordBounds, saveWindowState } from "./window-state.ts";

interface DeskWindow {
  win: BrowserWindow;
  deskId: string;
  audience: AudienceKind;
  theme: ThemeMode;
}

app.setName("Ithaca");
// X11 WM_CLASS; on Wayland the app_id comes from package.json desktopName (ithaca.desktop).
if (process.platform === "linux") app.commandLine.appendSwitch("class", "ithaca");

// argv[0] is the executable; Chromium may reorder the rest, so the app path is filtered by value.
const launch = parseDesktopArgs(process.argv.slice(1), process.cwd(), [app.getAppPath()], homedir());
const defaultHome = join(homedir(), ".ithaca");
const { homeDir, dbPath } = resolveIthacaPaths({ homeOverride: launch.homeDir, demo: launch.demo });
// One app instance per Ithaca home: the single-instance lock lives in userData.
if (homeDir !== defaultHome) app.setPath("userData", join(homeDir, "run", "electron"));

const mode = chromeMode(process.platform, process.env);
const insets = chromeInsets(mode);
const windows = new Map<number, DeskWindow>();
const stateFile = join(homeDir, "desktop-windows.json");
let placements = loadWindowState(stateFile);
const persist = debounce(() => saveWindowState(stateFile, placements), 500);
const notices = new Set<Notification>();
let sidecar: Sidecar | null = null;
let tray: Tray | null = null;
let trayDesks: DeskSummary[] = [];
let quitting = false;
let reconnecting = false;

const origin = () => sidecar?.origin ?? "";

function presence(): WindowPresence[] {
  return [...windows.values()].filter(w => !w.win.isDestroyed()).map(w => ({
    deskId: w.deskId, audienceKind: w.audience, focused: w.win.isFocused(), visible: w.win.isVisible() && !w.win.isMinimized(),
  }));
}

function applyChrome(entry: DeskWindow) {
  const colors = chromeColors(entry.theme, entry.audience);
  entry.win.setBackgroundColor(colors.background);
  if (mode !== "overlay") return;
  try {
    entry.win.setTitleBarOverlay({ color: colors.background, symbolColor: colors.symbol, height: OVERLAY_HEIGHT });
  } catch {
    // Window controls overlay unavailable on this compositor; the frame still works.
  }
}

function route(url: string) {
  const target = classifyUrl(url, origin());
  if (target.kind === "desk") openDesk(target.deskId);
  else if (target.kind === "external") void shell.openExternal(target.url).catch(() => undefined);
}

function loadDesk(entry: DeskWindow) {
  if (quitting || entry.win.isDestroyed() || !origin()) return;
  void entry.win.loadURL(origin() + "/desk/" + encodeURIComponent(entry.deskId)).catch(() => undefined);
}

function openDesk(deskId: string): BrowserWindow {
  for (const entry of windows.values()) {
    if (entry.deskId !== deskId || entry.win.isDestroyed()) continue;
    if (entry.win.isMinimized()) entry.win.restore();
    entry.win.show();
    entry.win.focus();
    return entry.win;
  }
  const theme: ThemeMode = nativeTheme.shouldUseDarkColors ? "night" : "day";
  const audience = deskAudience(deskId);
  const colors = chromeColors(theme, audience);
  const options: BrowserWindowConstructorOptions = {
    ...boundsFor(placements, deskId, screen.getAllDisplays().map(d => d.workArea), windows.size),
    minWidth: 560, minHeight: 420, show: false, title: "Ithaca", backgroundColor: colors.background,
    webPreferences: {
      // getAppPath() is the desktop/ package (or app.asar); the bundler would freeze __dirname at build time.
      preload: join(app.getAppPath(), "dist", "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true,
      spellcheck: false, additionalArguments: [`--ithaca-insets=${insets.left},${insets.right}`],
    },
  };
  if (mode === "mac-inset") Object.assign(options, { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 14 } });
  else if (mode === "overlay") {
    Object.assign(options, { titleBarStyle: "hidden", titleBarOverlay: { color: colors.background, symbolColor: colors.symbol, height: OVERLAY_HEIGHT } });
  } else options.autoHideMenuBar = true;

  const win = new BrowserWindow(options);
  const contents = win.webContents;
  const id = contents.id;
  const entry: DeskWindow = { win, deskId, audience, theme };
  windows.set(id, entry);
  const remember = debounce(() => {
    if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    placements = recordBounds(placements, entry.deskId, win.getNormalBounds());
    persist.call();
  }, 250);
  win.once("ready-to-show", () => {
    if (!quitting && !win.isDestroyed()) win.show();
  });
  win.on("show", refreshTray);
  win.on("restore", refreshTray);
  win.on("minimize", refreshTray);
  win.on("hide", refreshTray);
  win.on("focus", () => {
    refreshTray();
    void fetchTrayDesks().catch(() => undefined);
  });
  win.on("blur", refreshTray);
  win.on("resize", remember.call);
  win.on("move", remember.call);
  win.on("close", () => remember.flush());
  win.on("closed", () => {
    windows.delete(id);
    refreshTray();
  });
  contents.setWindowOpenHandler(({ url }) => {
    route(url);
    return { action: "deny" };
  });
  contents.on("will-redirect", event => {
    if (URL.parse(event.url)?.origin !== origin()) event.preventDefault();
  });
  contents.on("will-frame-navigate", event => {
    // Main-frame navigation goes through will-navigate so links can still open in the browser.
    if (!event.isMainFrame && URL.parse(event.url)?.origin !== origin()) event.preventDefault();
  });
  contents.on("will-navigate", event => {
    const { url } = event;
    const target = classifyUrl(url, origin());
    if (target.kind === "app" || (target.kind === "desk" && target.deskId === entry.deskId)) return;
    event.preventDefault();
    route(url);
  });
  contents.on("will-attach-webview", event => event.preventDefault());
  // Cover both document redirects and Bookshelf's in-page Desk switches.
  const syncDesk = (url: string) => {
    const target = classifyUrl(url, origin());
    if (target.kind !== "desk" || entry.deskId === target.deskId) return;
    entry.deskId = target.deskId;
    entry.audience = deskAudience(entry.deskId);
    applyChrome(entry);
    refreshTray();
  };
  contents.on("did-navigate", (_event, url) => syncDesk(url));
  contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (isMainFrame) syncDesk(url);
  });
  loadDesk(entry);
  return win;
}

function senderEntry(event: IpcMainEvent | IpcMainInvokeEvent) {
  const entry = windows.get(event.sender.id);
  const frame = event.senderFrame;
  if (!entry || !frame || !origin() || frame.origin !== origin() || frame !== event.sender.mainFrame) return null;
  return entry;
}

function registerIpc() {
  ipcMain.handle("ithaca:pick-directory", async (event, defaultPath: unknown) => {
    const entry = senderEntry(event);
    if (!entry) return null;
    const result = await dialog.showOpenDialog(entry.win, {
      properties: ["openDirectory", "createDirectory"], defaultPath: typeof defaultPath === "string" ? defaultPath : undefined,
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  ipcMain.handle("ithaca:open-desk", (event, deskId: unknown) => {
    if (senderEntry(event) && typeof deskId === "string" && deskId) openDesk(deskId);
  });
  ipcMain.on("ithaca:set-theme", (event, theme: unknown, audience: unknown) => {
    const entry = senderEntry(event);
    if (!entry || !isThemeMode(theme) || !isAudienceKind(audience)) return;
    // A delayed theme message from a previous Desk must never unmute the current audience.
    entry.theme = theme;
    if (audience !== entry.audience && (audience !== "private" || deskAudience(entry.deskId) === "private")) {
      entry.audience = audience;
      refreshTray();
    }
    applyChrome(entry);
  });
  ipcMain.handle("ithaca:notify", (event, raw: unknown) => {
    if (!senderEntry(event)) return;
    const payload = parseNotifyPayload(raw);
    if (!payload || !Notification.isSupported() || !shouldNotify(payload, presence())) return;
    const notice = new Notification({ title: payload.title, body: payload.body });
    notices.add(notice);
    notice.on("click", () => {
      notices.delete(notice);
      openDesk(payload.deskId);
    });
    notice.on("close", () => notices.delete(notice));
    notice.show();
  });
}

async function openStudy(workspace?: string | null) {
  if (!sidecar || quitting) return;
  try {
    const deskId = await sidecar.resolveDesk(workspace);
    if (!quitting) openDesk(deskId);
  } catch (error) {
    if (!quitting) dialog.showErrorBox("Ithaca 没能摊开这张书桌", (error as Error).message);
  }
}

async function fetchTrayDesks() {
  if (!tray || !sidecar || quitting) return;
  trayDesks = await sidecar.desks();
  refreshTray();
}

// Re-filter synchronously on visibility changes, even while the daemon is reconnecting.
function refreshTray() {
  if (!tray || quitting) return;
  const { recent, letters, letterDesk } = trayEntries(trayDesks, privateMuted(presence()));
  const items: MenuItemConstructorOptions[] = recent.map(d => ({
    label: d.title.slice(0, 48).replaceAll("&", "&&"), click: () => openDesk(d.id),
  }));
  if (items.length) items.push({ type: "separator" });
  items.push(
    { label: letters ? `✉ ${letters} 封回信` : "没有待读的回信", enabled: !!letterDesk, click: () => letterDesk && openDesk(letterDesk) },
    { label: "打开书房", click: () => void openStudy().catch(() => undefined) },
    { type: "separator" },
    { label: "退出 Ithaca", click: () => app.quit() },
  );
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function createTray() {
  if (process.env.ITHACA_TRAY === "0") return;
  try {
    const mac = process.platform === "darwin";
    const ink: [number, number, number] = mac ? [0, 0, 0] : nativeTheme.shouldUseDarkColors ? [231, 233, 238] : [37, 39, 45];
    const icon = nativeImage.createFromBitmap(trayBitmap(32, ink), { width: 32, height: 32, scaleFactor: 2 });
    icon.setTemplateImage(mac);
    tray = new Tray(icon);
    tray.setToolTip("Ithaca");
    tray.on("click", () => process.platform !== "darwin" && void openStudy().catch(() => undefined));
    refreshTray();
    void fetchTrayDesks().catch(() => undefined);
    setInterval(() => void fetchTrayDesks().catch(() => undefined), 30_000).unref();
  } catch {
    tray = null; // No status area (headless / tray-less session): carry on without one.
  }
}

async function authenticate() {
  const value = await sidecar!.session();
  await session.defaultSession.cookies.set({
    url: origin(), name: "ithaca_session", value, httpOnly: true, sameSite: "strict", path: "/",
  });
}

async function reconnect() {
  if (quitting || reconnecting || !sidecar) return;
  reconnecting = true;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      await delay(250 * 2 ** attempt);
      if (quitting) return;
      try {
        await sidecar.start();
        if (quitting) return;
        await authenticate();
        if (quitting) return;
        if (!sidecar.info) throw new Error("Daemon exited during authentication");
        for (const entry of windows.values()) loadDesk(entry);
        void fetchTrayDesks().catch(() => undefined);
        return;
      } catch (error) {
        if (quitting) return;
        await sidecar.stop();
        if (quitting) return;
        if (attempt === 2) dialog.showErrorBox("Ithaca 的书房停了", (error as Error).message);
      }
    }
  } finally {
    reconnecting = false;
  }
}

function applicationMenu() {
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
    { role: "editMenu" },
    { label: "View", submenu: [{ role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }] },
    // CmdOrCtrl+W closes just this Desk's window — no confirmation.
    { label: "Window", submenu: [{ role: "minimize" }, { role: "close" }] },
  ];
  return Menu.buildFromTemplate(template);
}

async function boot() {
  if (quitting) return;
  Menu.setApplicationMenu(applicationMenu());
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const id = details.webContentsId ?? details.webContents?.id;
    const managed = (id !== undefined && windows.has(id)) || details.initiatorOrigin === origin();
    callback({ cancel: managed && !allowDeskRequest(details.url, details.resourceType, origin()) });
  });
  sidecar = new Sidecar(homeDir, () => sidecarCommand({
    packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath(),
    platform: process.platform, env: process.env, homeDir, demo: launch.demo,
  }), dbPath);
  try {
    await sidecar.start();
    if (quitting) return;
    await authenticate();
    if (quitting) return;
  } catch (error) {
    if (quitting) return;
    await sidecar.stop();
    dialog.showErrorBox("Ithaca 没能打开书房", (error as Error).message);
    app.exit(1);
    return;
  }
  sidecar.onUnexpectedExit = () => void reconnect().catch(() => undefined);
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => {
    callback(permission === "clipboard-sanitized-write" || permission === "fullscreen");
  });
  registerIpc();
  await openStudy(launch.workspace);
  if (!quitting) createTray();
}

if (!app.requestSingleInstanceLock({ workspace: launch.workspace ?? null })) {
  app.quit();
} else {
  const ready = app.whenReady().then(boot).catch(error => {
    if (!quitting) dialog.showErrorBox("Ithaca 没能打开书房", (error as Error).message);
    app.quit();
  });
  app.on("second-instance", (_event, argv, cwd, data) => {
    // Our own launches always forward { workspace }; Chromium may reorder raw argv, so it is only a fallback.
    const forwarded = data && typeof data === "object" && "workspace" in data ? (data as { workspace: unknown }).workspace : undefined;
    const workspace = forwarded === undefined ? parseDesktopArgs(argv.slice(1), cwd, [app.getAppPath()], homedir()).workspace
      : typeof forwarded === "string" ? forwarded : undefined;
    void ready.then(() => openStudy(workspace)).catch(() => undefined);
  });
  app.on("activate", () => {
    if (!windows.size) void ready.then(() => openStudy()).catch(() => undefined);
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", event => {
    persist.flush();
    if (quitting) return;
    quitting = true;
    if (!sidecar) return;
    event.preventDefault();
    void sidecar.stop().catch(() => undefined).finally(() => app.quit());
  });
}
