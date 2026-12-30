import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Bounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** deskId → last normal (un-maximized) bounds, oldest first. */
export type WindowState = Record<string, Bounds>;

export const DEFAULT_SIZE = { width: 1120, height: 800 };
export const MIN_SIZE = { width: 560, height: 420 };
const MAX_DESKS = 200;
const CASCADE = 28;

const int = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.round(value) : undefined);

export function sanitizeState(raw: unknown): WindowState {
  const out: WindowState = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [deskId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const b = value as Record<string, unknown>;
    const width = int(b.width);
    const height = int(b.height);
    if (!width || !height || width < 100 || height < 100) continue;
    const x = int(b.x);
    const y = int(b.y);
    out[deskId] = x === undefined || y === undefined ? { width, height } : { x, y, width, height };
  }
  return out;
}

export function loadWindowState(file: string): WindowState {
  try {
    return sanitizeState(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return {};
  }
}

export function saveWindowState(file: string, state: WindowState) {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = file + "." + process.pid + ".tmp";
    writeFileSync(temporary, JSON.stringify(state) + "\n", { mode: 0o600 });
    renameSync(temporary, file);
  } catch {
    // Window placement is a nicety; never let it break the app.
  }
}

/** Records bounds for a Desk, keeping the most recently touched Desks last and capping the file size. */
export function recordBounds(state: WindowState, deskId: string, bounds: Rect): WindowState {
  const next = { ...state };
  delete next[deskId];
  next[deskId] = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
  const keys = Object.keys(next);
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_DESKS))) delete next[key];
  return next;
}

function visibleOn(b: Required<Bounds>, area: Rect) {
  const w = Math.min(b.x + b.width, area.x + area.width) - Math.max(b.x, area.x);
  const h = Math.min(b.y + b.height, area.y + area.height) - Math.max(b.y, area.y);
  return w >= 96 && h >= 48;
}

/**
 * Bounds for opening a Desk window: its remembered placement when still on a
 * connected display, otherwise a default size cascaded from the centre of the
 * primary work area (first entry).
 */
export function boundsFor(state: WindowState, deskId: string, workAreas: readonly Rect[], openCount = 0): Bounds {
  const primary = workAreas[0];
  const fit = (size: { width: number; height: number }) => ({
    width: Math.max(MIN_SIZE.width, primary ? Math.min(size.width, primary.width) : size.width),
    height: Math.max(MIN_SIZE.height, primary ? Math.min(size.height, primary.height) : size.height),
  });
  const saved = state[deskId];
  if (saved) {
    const size = { width: Math.max(MIN_SIZE.width, saved.width), height: Math.max(MIN_SIZE.height, saved.height) };
    if (saved.x !== undefined && saved.y !== undefined) {
      const placed = { x: saved.x, y: saved.y, ...size };
      if (workAreas.some(area => visibleOn(placed, area))) return placed;
    }
    return fit(size);
  }
  const size = fit(DEFAULT_SIZE);
  if (!primary || openCount <= 0) return size;
  const step = (openCount % 8) * CASCADE;
  return {
    ...size,
    x: Math.round(primary.x + Math.max(0, (primary.width - size.width) / 2) + step),
    y: Math.round(primary.y + Math.max(0, (primary.height - size.height) / 2) + step),
  };
}

export function debounce(fn: () => void, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    call() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        fn();
      }, ms);
    },
    flush() {
      if (!timer) return;
      clearTimeout(timer);
      timer = undefined;
      fn();
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
