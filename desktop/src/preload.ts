import { contextBridge, ipcRenderer, webUtils } from "electron";

// Sandboxed preload: no Node, no local imports. The main process hands over
// static window facts through additionalArguments.
const raw = process.argv.find(arg => arg.startsWith("--ithaca-insets="))?.slice("--ithaca-insets=".length).split(",") ?? [];
const inset = (value: string | undefined) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 400 ? n : 0;
};

type Audience = "private" | "group" | "shared_screen";

contextBridge.exposeInMainWorld("__ITHACA_DESKTOP__", Object.freeze({
  isDesktop: true,
  platform: process.platform,
  insets: Object.freeze({ left: inset(raw[0]), right: inset(raw[1]) }),
  pickDirectory: (defaultPath?: string): Promise<string | null> =>
    ipcRenderer.invoke("ithaca:pick-directory", typeof defaultPath === "string" ? defaultPath : undefined),
  openDeskWindow: (deskId: string): Promise<void> => ipcRenderer.invoke("ithaca:open-desk", String(deskId)),
  getPathForFile: (file: File): string | null => {
    try {
      return webUtils.getPathForFile(file) || null;
    } catch {
      return null;
    }
  },
  setTheme: (mode: "day" | "night", audienceKind: Audience): void => ipcRenderer.send("ithaca:set-theme", mode, audienceKind),
  notify: (payload: { title: string; body: string; deskId: string; isPrivate: boolean }): Promise<void> =>
    ipcRenderer.invoke("ithaca:notify", {
      title: String(payload?.title ?? ""), body: String(payload?.body ?? ""),
      deskId: String(payload?.deskId ?? ""), isPrivate: payload?.isPrivate !== false,
    }),
}));
