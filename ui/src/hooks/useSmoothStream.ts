import { useEffect, useMemo, useRef, useState } from "react";

/** Baseline reveal velocity (chars/second) — a calm reading pace. */
export const BASE_CPS = 52;
/** Adaptive catch-up: each buffered char adds this many chars/second, so bursts glide instead of pop. */
export const CATCHUP_PER_CHAR = 6.5;
/** A short fade for the newest text only. Give the final frame time to paint before removing spans. */
export const INK_MS = 180;
export const LINGER_MS = INK_MS + 32;
/** Commit at most ~30 fps: Markdown re-parses on each commit, CSS handles the fade. */
const COMMIT_MS = 32;

const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : null;
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** Never cut between the halves of a surrogate pair (emoji, rare CJK). */
export function snapCodePoint(text: string, length: number): number {
  if (length > 0 && length < text.length && isHigh(text.charCodeAt(length - 1)) && isLow(text.charCodeAt(length))) {
    return length + 1;
  }
  return Math.min(Math.max(length, 0), text.length);
}

function snapGrapheme(text: string, offset: number, segments = graphemes?.segment(text)): number {
  const cluster = segments?.containing(offset - 1);
  return cluster ? cluster.index + cluster.segment.length : snapCodePoint(text, offset);
}

/**
 * One pacing step: advance `shown` towards `text.length` at `BASE_CPS + remaining * CATCHUP_PER_CHAR`
 * chars/second. `carry` keeps the fractional chars between frames.
 */
export function nextRevealLength(text: string, shown: number, dtMs: number, carry = 0): { length: number; carry: number } {
  const remaining = text.length - shown;
  if (remaining <= 0) return { length: text.length, carry: 0 };
  const budget = carry + ((BASE_CPS + remaining * CATCHUP_PER_CHAR) * Math.max(0, dtMs)) / 1000;
  const step = Math.floor(budget);
  if (step <= 0) return { length: shown, carry: budget };
  return { length: step >= remaining ? text.length : snapGrapheme(text, shown + step), carry: budget - step };
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(prefersReducedMotion);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(query.matches);
    query.addEventListener?.("change", sync);
    return () => query.removeEventListener?.("change", sync);
  }, []);
  return reduced;
}

/** Source offset and frame time of a batch of text first shown together. */
export interface InkBatch {
  start: number;
  at: number;
}

export interface SmoothStream {
  /** The prefix of the target currently on the page. */
  text: string;
  /** True while chars are still arriving or blooming; render ink spans only then. */
  revealing: boolean;
  /** Only the batches still fading. Earlier text is ordinary Markdown. */
  ink?: InkBatch[];
}

/**
 * Paces a live assistant turn onto the page like ink: bursty network deltas (and a final
 * `assistant_message` that lands all at once) are revealed at a smooth, adaptive pace and keep
 * gliding after the stream ends. Historical turns (`live: false`) and reduced-motion readers get
 * the full text immediately.
 */
export function useSmoothStream(input: string, opts: { live: boolean; streaming: boolean }): SmoothStream {
  // A network delta can end between the two UTF-16 halves of an emoji.
  const target = opts.streaming && isHigh(input.charCodeAt(input.length - 1)) ? input.slice(0, -1) : input;
  const reduced = useReducedMotion();
  const animate = opts.live && !reduced;
  const [view, setView] = useState<{ shown: number; ink: InkBatch[] }>(() => ({
    shown: animate ? 0 : target.length,
    ink: [],
  }));

  const targetRef = useRef(target);
  targetRef.current = target;
  const shownRef = useRef(view.shown);
  const carry = useRef(0);
  const lastTs = useRef(0);
  const lastCommit = useRef(0);
  const frame = useRef<number | null>(null);

  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);

  useEffect(() => {
    if (!animate || shownRef.current > target.length) {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      lastTs.current = carry.current = 0;
      shownRef.current = target.length;
      setView((v) => v.shown === target.length && !v.ink.length ? v : { shown: target.length, ink: [] });
      return;
    }
    if (shownRef.current >= target.length || frame.current !== null) return;
    const tick = (ts: number) => {
      const text = targetRef.current;
      const dt = lastTs.current ? Math.min(ts - lastTs.current, 100) : 16;
      lastTs.current = ts;
      const next = nextRevealLength(text, shownRef.current, dt, carry.current);
      carry.current = next.carry;
      const changed = next.length !== shownRef.current;
      shownRef.current = next.length;
      const done = next.length >= text.length;
      if (done || (changed && ts - lastCommit.current >= COMMIT_MS)) {
        lastCommit.current = ts;
        setView((v) => ({
          shown: next.length,
          ink: [...v.ink.filter((batch) => ts - batch.at < INK_MS), { start: v.shown, at: ts }],
        }));
      }
      if (done) {
        frame.current = null;
        lastTs.current = 0;
        carry.current = 0;
      } else {
        frame.current = requestAnimationFrame(tick);
      }
    };
    frame.current = requestAnimationFrame(tick);
  }, [animate, target]);

  // Also clear spans during network pauses; the next delta starts at the visible prefix.
  const caughtUp = view.shown >= target.length;
  useEffect(() => {
    if (!caughtUp || !view.ink.length) return;
    const timer = setTimeout(() => {
      setView((v) => v.ink === view.ink ? { shown: v.shown, ink: [] } : v);
    }, LINGER_MS);
    return () => clearTimeout(timer);
  }, [caughtUp, view.ink]);

  const text = animate ? target.slice(0, snapCodePoint(target, view.shown)) : target;
  // A later delta can extend an earlier glyph (accent, skin tone, ZWJ). Keep that
  // cluster in its original batch. Only recompute when the *visible* text changes.
  const ink = useMemo(() => {
    if (!view.ink.length) return view.ink;
    const segments = graphemes?.segment(text);
    return view.ink.map(({ start, at }) => ({ start: snapGrapheme(text, start, segments), at }));
  }, [text, view.ink]);

  if (!animate) return { text, revealing: false };
  return { text, revealing: opts.streaming || !caughtUp || ink.length > 0, ink };
}
