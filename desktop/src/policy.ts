import { resolve } from "node:path";
import { expandTilde } from "../../src/config/paths.ts";

/**
 * Pure decisions for the desktop shell (no Electron imports), so every rule
 * that guards privacy or navigation is unit-testable under plain Node.
 */
export type AudienceKind = "private" | "group" | "shared_screen";
export type ThemeMode = "day" | "night";
export type ChromeMode = "mac-inset" | "overlay" | "native";

export interface Insets {
  left: number;
  right: number;
}

export const OVERLAY_HEIGHT = 44;

const TILING_WM = /hyprland|sway|i3|bspwm|river|niri|qtile|awesome|dwm|xmonad|herbstluft|wayfire|leftwm|spectrwm/i;

/**
 * macOS gets inset traffic lights; Windows and floating Linux desktops get a
 * Chromium-drawn titleBarOverlay. Tiling WMs keep a native frame (usually no
 * decorations at all) so window buttons are never drawn where they cannot work.
 */
export function chromeMode(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): ChromeMode {
  if (platform === "darwin") return "mac-inset";
  const forced = env.ITHACA_TITLEBAR;
  if (forced === "native" || forced === "overlay") return forced;
  if (platform === "win32") return "overlay";
  const session = [env.XDG_CURRENT_DESKTOP, env.XDG_SESSION_DESKTOP, env.DESKTOP_SESSION].filter(Boolean).join(":");
  const tiling = env.HYPRLAND_INSTANCE_SIGNATURE || env.SWAYSOCK || env.I3SOCK || env.NIRI_SOCKET || TILING_WM.test(session);
  return tiling ? "native" : "overlay";
}

export function chromeInsets(mode: ChromeMode): Insets {
  if (mode === "mac-inset") return { left: 78, right: 0 };
  if (mode === "overlay") return { left: 0, right: 138 };
  return { left: 0, right: 0 };
}

/** Mirrors ui/src/styles/tokens.css: neutral paper when private, cooler paper when others are present. */
export function chromeColors(mode: ThemeMode, audience: AudienceKind) {
  const others = audience !== "private";
  if (mode === "night") return { background: others ? "#181C20" : "#18191C", symbol: others ? "#DDE3EA" : "#E7E9EE" };
  return { background: others ? "#F2F4F7" : "#F9F9FA", symbol: others ? "#262A30" : "#25272D" };
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === "day" || value === "night";
}

export function isAudienceKind(value: unknown): value is AudienceKind {
  return value === "private" || value === "group" || value === "shared_screen";
}

export function deskAudience(deskId: string): AudienceKind {
  if (deskId.startsWith("group:")) return "group";
  if (deskId === "shared_screen" || deskId.startsWith("shared_screen:")) return "shared_screen";
  return "private";
}

/** A host-only session cookie also covers other loopback ports. Check the full origin before sending it. */
export function allowDeskRequest(raw: string, resourceType: string, appOrigin: string): boolean {
  const url = URL.parse(raw);
  if (!url) return false;
  if (url.protocol === "data:") return resourceType === "image" || resourceType === "font";
  return url.protocol === "devtools:" || url.origin === appOrigin;
}

export type Navigation =
  | { kind: "desk"; deskId: string }
  | { kind: "app" }
  | { kind: "external"; url: string }
  | { kind: "deny" };

/** Same-origin `/desk/<id>` → a native Desk window; plain http(s) elsewhere → the OS browser; anything else is refused. */
export function classifyUrl(raw: string, appOrigin: string): Navigation {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { kind: "deny" };
  }
  if (appOrigin && url.origin === appOrigin) {
    const match = /^\/desk\/([^/]+)\/?$/.exec(url.pathname);
    if (!match) return { kind: "app" };
    try {
      const deskId = decodeURIComponent(match[1]!);
      return deskId && !/[\x00-\x1f/\\]/.test(deskId) ? { kind: "desk", deskId } : { kind: "deny" };
    } catch {
      return { kind: "deny" };
    }
  }
  if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && url.hostname) {
    return { kind: "external", url: url.href };
  }
  return { kind: "deny" };
}

export interface WindowPresence {
  deskId: string | null;
  audienceKind: AudienceKind;
  visible: boolean;
  focused: boolean;
}

export interface NotifyPayload {
  title: string;
  body: string;
  deskId: string;
  isPrivate: boolean;
}

/** T10 made physical: while any group / shared_screen Desk is on screen, nothing private may surface. */
export function privateMuted(windows: readonly WindowPresence[]) {
  return windows.some(w => (w.visible || w.focused) && w.audienceKind !== "private");
}

export function shouldNotify(payload: NotifyPayload, windows: readonly WindowPresence[]) {
  if (payload.isPrivate && privateMuted(windows)) return false;
  // The user is already looking at that Desk.
  return !windows.some(w => w.focused && w.deskId === payload.deskId);
}

export function parseNotifyPayload(raw: unknown): NotifyPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const { title, body, deskId, isPrivate } = raw as Record<string, unknown>;
  if (typeof title !== "string" || typeof body !== "string" || typeof deskId !== "string" || !deskId) return null;
  // Anything not explicitly marked public is treated as private.
  return { title: title.slice(0, 200), body: body.slice(0, 1000), deskId, isPrivate: isPrivate !== false };
}

export interface TrayDesk {
  id: string;
  title: string;
  audienceKind: AudienceKind;
  updatedAt: number;
  openProposalCount?: number;
}

/** Recent Desks for the tray menu; private titles are withheld while an audience Desk is on screen. */
export function trayEntries(desks: readonly TrayDesk[], muted: boolean, limit = 6) {
  const visible = desks.filter(d => !muted || d.audienceKind !== "private");
  visible.sort((a, b) => b.updatedAt - a.updatedAt);
  const letters = visible.reduce((sum, d) => sum + (d.openProposalCount ?? 0), 0);
  const letterDesk = visible.find(d => (d.openProposalCount ?? 0) > 0)?.id ?? null;
  return { recent: visible.slice(0, limit), letters, letterDesk };
}

export interface DesktopArgs {
  homeDir?: string;
  workspace?: string;
  demo: boolean;
}

/**
 * Parses Ithaca's own flags (`--home`, `--demo`, `--workspace`, or one positional folder), ignoring Chromium
 * switches. Chromium may move the app path behind the switches, so callers pass it in `ignore`.
 */
export function parseDesktopArgs(argv: readonly string[], cwd: string, ignore: readonly string[] = [], homeDir?: string): DesktopArgs {
  const out: DesktopArgs = { demo: false };
  const abs = (path: string) => resolve(cwd, expandTilde(path, homeDir));
  const skip = new Set(ignore.map(abs));
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const [flag, inline] = arg.startsWith("--") ? [arg.split("=", 1)[0]!, arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : undefined] : [arg, undefined];
    if (flag === "--demo") out.demo = true;
    else if (flag === "--home" || flag === "--workspace") {
      const value = inline ?? argv[++i];
      if (value) out[flag === "--home" ? "homeDir" : "workspace"] = abs(value);
    } else if (!arg.startsWith("-") && !out.workspace && !skip.has(abs(arg))) out.workspace = abs(arg);
  }
  return out;
}
