import { useEffect, useRef, useState } from "react";

/** Baseline reveal velocity (chars/second) — a calm reading pace. */
export const BASE_CPS = 52;
/** Adaptive catch-up: each buffered char adds this many chars/second, so bursts glide instead of pop. */
export const CATCHUP_PER_CHAR = 6.5;
/** How long revealing stays on after the last char lands, so its ink-bloom can finish. */
export const LINGER_MS = 550;
/** Ink-bloom length (+ a frame): spans older than this are settled and never re-animate on remount. */
export const SETTLE_MS = 560;
/** Commit at most ~30 fps: Markdown re-parses on each commit, the CSS bloom carries the smoothness. */
const COMMIT_MS = 32;

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** Never cut between the halves of a surrogate pair (emoji, rare CJK). */
export function snapCodePoint(text: string, length: number): number {
  if (length > 0 && length < text.length && isHigh(text.charCodeAt(length - 1)) && isLow(text.charCodeAt(length))) {
    return length + 1;
  }
  return Math.min(Math.max(length, 0), text.length);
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
  return { length: snapCodePoint(text, Math.min(text.length, shown + step)), carry: budget - step };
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

export interface SmoothStream {
  /** The prefix of the target currently on the page. */
  text: string;
  /** True while chars are still arriving or blooming; render ink spans only then. */
  revealing: boolean;
  /** Source offset below which every char has finished blooming. */
  settledLength: number;
}

/**
 * Paces a live assistant turn onto the page like ink: bursty network deltas (and a final
 * `assistant_message` that lands all at once) are revealed at a smooth, adaptive pace and keep
 * gliding after the stream ends. Historical turns (`live: false`) and reduced-motion readers get
 * the full text immediately.
 */
export function useSmoothStream(target: string, opts: { live: boolean; streaming: boolean }): SmoothStream {
  const reduced = useReducedMotion();
  const animate = opts.live && !reduced;
  const [view, setView] = useState(() => ({ shown: animate ? 0 : target.length, settled: animate ? 0 : target.length }));
  const [lingering, setLingering] = useState(animate);

  const targetRef = useRef(target);
  targetRef.current = target;
  const shownRef = useRef(view.shown);
  const carry = useRef(0);
  const lastTs = useRef(0);
  const lastCommit = useRef(0);
  const history = useRef<Array<[number, number]>>([]);
  const frame = useRef<number | null>(null);

  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);

  useEffect(() => {
    if (!animate) return;
    if (shownRef.current > target.length) {
      shownRef.current = target.length;
      setView((v) => ({ shown: target.length, settled: Math.min(v.settled, target.length) }));
    }
    if (shownRef.current >= target.length || frame.current !== null) return;
    setLingering(true);
    const tick = (ts: number) => {
      const text = targetRef.current;
      const dt = lastTs.current ? Math.min(ts - lastTs.current, 100) : 16;
      lastTs.current = ts;
      const next = nextRevealLength(text, shownRef.current, dt, carry.current);
      carry.current = next.carry;
      const changed = next.length !== shownRef.current;
      shownRef.current = next.length;
      const done = next.length >= text.length;
      if (changed) history.current.push([ts, next.length]);
      if (done || (changed && ts - lastCommit.current >= COMMIT_MS)) {
        lastCommit.current = ts;
        let settled = 0;
        while (history.current.length && history.current[0]![0] <= ts - SETTLE_MS) settled = history.current.shift()![1];
        setView((v) => ({ shown: next.length, settled: Math.max(v.settled, settled) }));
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

  // Once everything is on the page and the stream is over, let the last words bloom, then settle.
  const caughtUp = view.shown >= target.length;
  useEffect(() => {
    if (!animate || opts.streaming || !caughtUp) return;
    const timer = setTimeout(() => {
      setLingering(false);
      history.current = [];
    }, LINGER_MS);
    return () => clearTimeout(timer);
  }, [animate, opts.streaming, caughtUp, target.length]);

  if (!animate) return { text: target, revealing: false, settledLength: target.length };
  const shown = snapCodePoint(target, Math.min(view.shown, target.length));
  return {
    text: target.slice(0, shown),
    revealing: opts.streaming || shown < target.length || lingering,
    settledLength: view.settled,
  };
}
