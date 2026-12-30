import {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, screen, session, shell, Tray,
  type BrowserWindowConstructorOptions, type IpcMainEvent, type IpcMainInvokeEvent, type MenuItemConstructorOptions,
} from "electron";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { trayBitmap } from "./icon.ts";
import {
  chromeColors, chromeInsets, chromeMode, classifyUrl, isAudienceKind, isThemeMode, OVERLAY_HEIGHT, parseDesktopArgs,
  parseNotifyPayload, privateMuted, shouldNotify, trayEntries, type AudienceKind, type ThemeMode, type WindowPresence,
} from "./policy.ts";
import { Sidecar, sidecarCommand } from "./sidecar.ts";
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
const launch = parseDesktopArgs(process.argv.slice(1), process.cwd(), [app.getAppPath()]);
const defaultHome = join(homedir(), ".ithaca");
const rawHome = launch.homeDir ?? process.env.ITHACA_HOME;
const homeDir = rawHome ? resolve(rawHome.replace(/^~(?=$|[\\/])/, homedir())) : defaultHome;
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
let quitting = false;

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
  else if (target.kind === "external") void shell.openExternal(target.url);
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
  const colors = chromeColors(theme, "private");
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
  const entry: DeskWindow = { win, deskId, audience: "private", theme };
  windows.set(id, entry);
  const remember = debounce(() => {
    if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    placements = recordBounds(placements, entry.deskId, win.getNormalBounds());
    persist.call();
  }, 250);
  win.once("ready-to-show", () => win.show());
  win.on("resize", remember.call);
  win.on("move", remember.call);
  win.on("close", () => remember.flush());
  win.on("closed", () => {
    windows.delete(id);
    void refreshTray();
  });
  contents.setWindowOpenHandler(({ url }) => {
    route(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    const target = classifyUrl(url, origin());
    if (target.kind === "app" || (target.kind === "desk" && target.deskId === entry.deskId)) return;
    event.preventDefault();
    route(url);
  });
  contents.on("will-attach-webview", event => event.preventDefault());
  // In-page desk switches (Bookshelf → "就在这里") keep the window ↔ Desk map honest.
  contents.on("did-navigate-in-page", (_event, url) => {
    const target = classifyUrl(url, origin());
    if (target.kind === "desk") entry.deskId = target.deskId;
  });
  void win.loadURL(origin() + "/desk/" + encodeURIComponent(deskId));
  return win;
}

function senderEntry(event: IpcMainEvent | IpcMainInvokeEvent) {
  const entry = windows.get(event.sender.id);
  const url = event.senderFrame?.url ?? "";
  return entry && origin() && url.startsWith(origin() + "/") ? entry : null;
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
    const changed = entry.audience !== audience;
    Object.assign(entry, { theme, audience });
    applyChrome(entry);
    if (changed) void refreshTray();
  });
  ipcMain.handle("ithaca:notify", (event, raw: unknown) => {
    const payload = parseNotifyPayload(raw);
    if (!senderEntry(event) || !payload || !Notification.isSupported() || !shouldNotify(payload, presence())) return;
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
  if (!sidecar) return;
  try {
    openDesk(await sidecar.resolveDesk(workspace));
  } catch (error) {
    dialog.showErrorBox("Ithaca 没能摊开这张书桌", (error as Error).message);
  }
}

async function refreshTray() {
  if (!tray || !sidecar) return;
  const desks = await sidecar.desks().catch(() => []);
  const { recent, letters, letterDesk } = trayEntries(desks, privateMuted(presence()));
  const items: MenuItemConstructorOptions[] = recent.map(d => ({ label: d.title.slice(0, 48), click: () => openDesk(d.id) }));
  if (items.length) items.push({ type: "separator" });
  items.push(
    { label: letters ? `✉ ${letters} 封回信` : "没有待读的回信", enabled: !!letterDesk, click: () => letterDesk && openDesk(letterDesk) },
    { label: "打开书房", click: () => void openStudy() },
    { type: "separator" },
    { label: "退出 Ithaca", click: () => app.quit() },
  );
  tray?.setContextMenu(Menu.buildFromTemplate(items));
}

function createTray() {
  if (process.env.ITHACA_TRAY === "0") return;
  try {
    const mac = process.platform === "darwin";
    const ink: [number, number, number] = mac ? [0, 0, 0] : nativeTheme.shouldUseDarkColors ? [230, 223, 211] : [43, 39, 35];
    const icon = nativeImage.createFromBitmap(trayBitmap(32, ink), { width: 32, height: 32, scaleFactor: 2 });
    icon.setTemplateImage(mac);
    tray = new Tray(icon);
    tray.setToolTip("Ithaca");
    tray.on("click", () => process.platform !== "darwin" && void openStudy());
    void refreshTray();
    setInterval(() => void refreshTray(), 30_000).unref();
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
  try {
    await sidecar!.start();
    await authenticate();
    for (const entry of windows.values()) void entry.win.loadURL(origin() + "/desk/" + encodeURIComponent(entry.deskId));
  } catch (error) {
    dialog.showErrorBox("Ithaca 的书房停了", (error as Error).message);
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
  Menu.setApplicationMenu(applicationMenu());
  sidecar = new Sidecar(homeDir, () => sidecarCommand({
    packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath(),
    platform: process.platform, env: process.env, homeDir, demo: launch.demo,
  }));
  try {
    await sidecar.start();
    await authenticate();
  } catch (error) {
    dialog.showErrorBox("Ithaca 没能打开书房", (error as Error).message);
    app.exit(1);
    return;
  }
  sidecar.onUnexpectedExit = () => void reconnect();
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => {
    callback(permission === "clipboard-sanitized-write" || permission === "fullscreen");
  });
  registerIpc();
  await openStudy(launch.workspace);
  createTray();
}

if (!app.requestSingleInstanceLock({ workspace: launch.workspace ?? null })) {
  app.quit();
} else {
  const ready = app.whenReady().then(boot);
  app.on("second-instance", (_event, argv, cwd, data) => {
    // Our own launches always forward { workspace }; Chromium may reorder raw argv, so it is only a fallback.
    const forwarded = data && typeof data === "object" && "workspace" in data ? (data as { workspace: unknown }).workspace : undefined;
    const workspace = forwarded === undefined ? parseDesktopArgs(argv.slice(1), cwd, [app.getAppPath()]).workspace
      : typeof forwarded === "string" ? forwarded : undefined;
    void ready.then(() => openStudy(workspace));
  });
  app.on("activate", () => {
    if (!windows.size) void ready.then(() => openStudy());
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", event => {
    persist.flush();
    if (quitting || !sidecar?.owned) return;
    event.preventDefault();
    quitting = true;
    void sidecar.stop().finally(() => app.quit());
  });
}
