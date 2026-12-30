import type { AudienceKind } from "../api/types.ts";

/**
 * DesktopBridge: the one place the web UI talks to the Electron shell
 * (`window.__ITHACA_DESKTOP__`, exposed by desktop/src/preload.ts). Every call
 * has a browser fallback, so the same build runs in a tab or a native window.
 */
export type ThemeMode = "day" | "night";

export interface DesktopNotice {
  title: string;
  body: string;
  deskId: string;
  isPrivate: boolean;
  /** Browser fallback only: notifications of the same kind for a Desk replace each other. */
  kind?: string;
}

export interface DesktopBridgeApi {
  isDesktop: true;
  platform: string;
  insets: { left: number; right: number };
  pickDirectory(defaultPath?: string): Promise<string | null>;
  openDeskWindow(deskId: string): Promise<void>;
  getPathForFile(file: File): string | null;
  setTheme(mode: ThemeMode, audienceKind: AudienceKind): void;
  notify(payload: DesktopNotice): Promise<void>;
}

declare global {
  interface Window {
    __ITHACA_DESKTOP__?: DesktopBridgeApi;
  }
}

const bridge = () => (typeof window === "undefined" ? undefined : window.__ITHACA_DESKTOP__);

export const desktop = {
  get isDesktop() {
    return bridge()?.isDesktop === true;
  },
  get platform() {
    return bridge()?.platform ?? "web";
  },
  get insets() {
    return bridge()?.insets ?? { left: 0, right: 0 };
  },
  async pickDirectory(defaultPath?: string | null): Promise<string | null> {
    return (await bridge()?.pickDirectory(defaultPath ?? undefined).catch(() => null)) ?? null;
  },
  openDeskWindow(deskId: string, href: string): void {
    const b = bridge();
    if (b) void b.openDeskWindow(deskId).catch(() => undefined);
    else window.open(href, "_blank", "noopener");
  },
  getPathForFile(file: File): string | null {
    return bridge()?.getPathForFile(file) ?? null;
  },
  setTheme(mode: ThemeMode, audienceKind: AudienceKind): void {
    bridge()?.setTheme(mode, audienceKind);
  },
  /** OS notification. In a browser this is a web Notification; the caller handles presence muting. */
  notify(payload: DesktopNotice): void {
    const b = bridge();
    if (b) {
      const { title, body, deskId, isPrivate } = payload;
      void b.notify({ title, body, deskId, isPrivate }).catch(() => undefined);
      return;
    }
    if (typeof Notification !== "function" || Notification.permission !== "granted") return;
    try {
      const n = new Notification(payload.title, {
        body: payload.body, tag: `ithaca:${payload.deskId}:${payload.kind ?? "note"}`, icon: "/icon.svg",
      });
      n.onclick = () => {
        window.focus();
        n.close();
      };
    } catch {
      /* some platforms only allow notifications from a service worker */
    }
  },
};

/** Exposes the window-control insets as CSS variables and marks the root for desktop-only styles. */
export function applyDesktopChrome(root: HTMLElement = document.documentElement): void {
  if (!desktop.isDesktop) return;
  root.dataset.desktop = desktop.platform;
  root.style.setProperty("--window-inset-left", `${desktop.insets.left}px`);
  root.style.setProperty("--window-inset-right", `${desktop.insets.right}px`);
}
