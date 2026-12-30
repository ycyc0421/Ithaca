import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { ShellSessionAuthSnapshot, ShellSignalName, ShellStdinMode } from "../contracts/types.ts";
export type { ShellSessionAuthSnapshot, ShellSignalName, ShellStdinMode } from "../contracts/types.ts";

// ============================================================================
// Canonical v2.4 Types (re-exportable directly to src/contracts/types.ts)
// ============================================================================

export type ShellSessionState =
  | "running"
  | "exited_uncollected"
  | "collected"
  | "terminated"
  | "lost";

// ============================================================================
// Runtime Interfaces & Error Types
// ============================================================================

export interface ShellCommandWrapper {
  file: string;
  argsPrefix: string[];
}

export interface ShellHeartbeatInfo {
  sessionId: string;
  elapsedMs: number;
  totalBytes: number;
}

export type UnreadSpillCallback = (
  sessionId: string,
  unreadText: string,
) => { artifactId: string } | null;

export interface TtyBackendProbeResult {
  available: boolean;
  flavor: "util-linux" | "bsd" | "none";
  binaryPath?: string;
}

export interface ProcessManagerOptions {
  /** Default yield horizon when startSession omits yieldMs (default: 15_000 ms). */
  defaultYieldMs?: number;
  /** Default heartbeat interval while waiting in continueSession (default: 5_000 ms). */
  heartbeatIntervalMs?: number;
  /** Grace window between SIGTERM and SIGKILL when terminating -pgid (default: 1_500 ms). */
  defaultTerminateGraceMs?: number;
  /** Post-exit pipe drain grace window so fast-path daemons never block (default: 250 ms). */
  postExitDrainMs?: number;
  /** Coalesce floor after writing stdin when yieldMs is supplied (default: 50 ms). */
  stdinCoalesceMs?: number;
  /** Maximum concurrent "running" sessions per branch (default: 8). */
  maxLiveSessionsPerBranch?: number;
  /** Maximum retained "exited_uncollected" sessions per branch (default: 4). */
  maxUncollectedPerBranch?: number;
  /** Per-session unread memory buffer cap preserving head+tail (default: 4 MiB). */
  maxBufferedBytesPerSession?: number;
  /** Uncollected turns after notice delivery before retiring session (default: 2). */
  maxUncollectedTurnsAfterNotice?: number;
  /** Cleanup delay after transitioning to "collected"/"terminated" (default: 30_000 ms). */
  retiredCleanupDelayMs?: number;
  /** Optional auto-spill callback when uncollected cap forces eviction between turns. */
  onAutoSpill?: UnreadSpillCallback;
  /** Clock function for deterministic testing (default: Date.now). */
  now?: () => number;
  /** Optional TTY probe override for testing fallback behavior. */
  ttyBackendProbe?: () => TtyBackendProbeResult;
  /** Bash executable path (default: "bash"). */
  bashPath?: string;
}

export interface StartSessionInput {
  identityId: string;
  surfaceId: string;
  branchId: string;
  executionGeneration: number;
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdinMode?: ShellStdinMode;
  yieldMs?: number;
  hardTimeoutMs?: number;
  deadlineAt?: number | null;
  /** Caller cancellation signal (alias `signal` also accepted). */
  abortSignal?: AbortSignal;
  signal?: AbortSignal;
  wrapCommand?: ShellCommandWrapper;
  maxOutputBytes?: number;
  onHeartbeat?: (info: ShellHeartbeatInfo) => void;
  heartbeatIntervalMs?: number;
}

export interface StartSessionExitedResult {
  status: "exited";
  exitCode: number | null;
  signalName: NodeJS.Signals | null;
  timedOut: false;
  output: string;
  truncated: boolean;
  totalBytes: number;
  droppedBytes: number;
  durationMs: number;
  effectiveStdinMode: ShellStdinMode;
  note?: string;
}

export interface StartSessionTerminatedResult {
  status: "terminated";
  exitCode: number | null;
  signalName: NodeJS.Signals | null;
  timedOut: boolean;
  revoked: boolean;
  aborted: boolean;
  output: string;
  truncated: boolean;
  totalBytes: number;
  droppedBytes: number;
  durationMs: number;
  effectiveStdinMode: ShellStdinMode;
  note?: string;
}

export interface StartSessionRunningResult {
  status: "running";
  sessionId: string;
  output: string;
  truncated: boolean;
  totalBytes: number;
  droppedBytes: number;
  elapsedMs: number;
  effectiveStdinMode: ShellStdinMode;
  note?: string;
}

export type StartSessionResult =
  | StartSessionExitedResult
  | StartSessionTerminatedResult
  | StartSessionRunningResult;

export interface ContinueSessionInput {
  sessionId: string;
  identityId: string;
  surfaceId: string;
  branchId: string;
  executionGeneration: number;
  stdin?: string;
  closeStdin?: boolean;
  signal?: ShellSignalName;
  /** Omit to waitForExit (Astra 6.3 R4); set to wait up to min(yieldMs, remainingDeadlineMs). */
  yieldMs?: number;
  hardTimeoutMs?: number;
  deadlineAt?: number | null;
  abortSignal?: AbortSignal;
  /** Whether aborting continueSession via abortSignal kills -pgid (default: true). */
  killOnAbort?: boolean;
  maxOutputBytes?: number;
  onHeartbeat?: (info: ShellHeartbeatInfo) => void;
  heartbeatIntervalMs?: number;
}

export interface ContinueSessionRunningResult {
  status: "running";
  sessionId: string;
  output: string;
  truncated: boolean;
  totalBytes: number;
  deltaBytes: number;
  droppedBytes: number;
  elapsedMs: number;
}

export interface ContinueSessionExitedResult {
  status: "exited";
  sessionId: string;
  exitCode: number | null;
  signalName: NodeJS.Signals | null;
  timedOut: false;
  revoked: false;
  aborted: false;
  output: string;
  truncated: boolean;
  totalBytes: number;
  deltaBytes: number;
  droppedBytes: number;
  durationMs: number;
}

export interface ContinueSessionTerminatedResult {
  status: "terminated";
  sessionId: string;
  exitCode: number | null;
  signalName: NodeJS.Signals | null;
  timedOut: boolean;
  revoked: boolean;
  aborted: boolean;
  output: string;
  truncated: boolean;
  totalBytes: number;
  deltaBytes: number;
  droppedBytes: number;
  durationMs: number;
}

export type ContinueSessionResult =
  | ContinueSessionRunningResult
  | ContinueSessionExitedResult
  | ContinueSessionTerminatedResult;

export interface ReapBranchOptions {
  policy?: "reap" | "keep";
  graceMs?: number;
}

export interface ShellSessionSummary {
  sessionId: string;
  identityId: string;
  surfaceId: string;
  branchId: string;
  executionGeneration: number;
  command: string;
  stdinMode: ShellStdinMode;
  state: ShellSessionState;
  pid: number | null;
  startedAt: number;
  exitedAt: number | null;
  exitCode: number | null;
  signalName: NodeJS.Signals | null;
  totalBytes: number;
  unreadBytes: number;
  notified: boolean;
}

export type ShellSessionErrorCode =
  | "SESSION_NOT_FOUND"
  | "SESSION_AUTH_MISMATCH"
  | "SESSION_LIMIT_EXCEEDED"
  | "SESSION_BUSY"
  | "SESSION_ALREADY_COLLECTED"
  | "SESSION_LOST"
  | "SESSION_NOT_RUNNING"
  | "STDIN_CLOSED"
  | "INVALID_SIGNAL"
  | "SPAWN_FAILED";

export class ShellSessionError extends Error {
  readonly code: ShellSessionErrorCode;
  readonly activeSessionIds?: string[];

  constructor(
    code: ShellSessionErrorCode,
    message: string,
    activeSessionIds?: string[],
  ) {
    super(message);
    this.name = "ShellSessionError";
    this.code = code;
    if (activeSessionIds !== undefined) {
      this.activeSessionIds = activeSessionIds;
    }
  }
}

// ============================================================================
// Constants & Helpers
// ============================================================================

const DEFAULT_YIELD_MS = 15_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_TERMINATE_GRACE_MS = 1_500;
const DEFAULT_POST_EXIT_DRAIN_MS = 250;
const DEFAULT_STDIN_COALESCE_MS = 50;
const DEFAULT_MAX_LIVE_SESSIONS_PER_BRANCH = 8;
const DEFAULT_MAX_UNCOLLECTED_PER_BRANCH = 4;
const DEFAULT_MAX_BUFFERED_BYTES_PER_SESSION = 4 * 1024 * 1024;
const DEFAULT_MAX_UNCOLLECTED_TURNS_AFTER_NOTICE = 2;
const DEFAULT_RETIRED_CLEANUP_DELAY_MS = 30_000;
const MAX_DEADLINE_HORIZON_MS = 86_400_000;
const MAX_PENDING_NOTICES_PER_BRANCH = 32;

const VALID_SIGNALS = new Set<ShellSignalName>(["SIGINT", "SIGTERM", "SIGKILL"]);

function generateSessionId(): string {
  return `sh_${randomBytes(8).toString("hex")}`;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Probe the host for a pure-POSIX `script` binary so opt-in `stdinMode: "tty"`
 * runs identically on Node 24 and Bun 1.4 without native C++ addons.
 */
export function probeTtyBackend(): TtyBackendProbeResult {
  if (process.platform === "win32") {
    return { available: false, flavor: "none" };
  }
  const probeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    LC_ALL: "C",
    LANG: "C",
  };
  if (process.platform === "linux") {
    try {
      const out = execFileSync("script", ["--version"], {
        env: probeEnv,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 2_000,
      });
      if (/util-linux/i.test(out)) {
        return { available: true, flavor: "util-linux", binaryPath: "script" };
      }
      return { available: false, flavor: "none" };
    } catch {
      return { available: false, flavor: "none" };
    }
  }
  if (
    process.platform === "darwin" ||
    process.platform === "freebsd" ||
    process.platform === "openbsd"
  ) {
    try {
      const resolved = execFileSync("which", ["script"], {
        env: probeEnv,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 2_000,
      }).trim();
      if (resolved.length > 0) {
        return { available: true, flavor: "bsd", binaryPath: resolved };
      }
    } catch {
      return { available: false, flavor: "none" };
    }
  }
  return { available: false, flavor: "none" };
}

function isProcessGroupAlive(pgid: number): boolean {
  if (process.platform === "win32" || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function signalProcessGroup(
  child: ChildProcess,
  detached: boolean,
  signal: ShellSignalName,
): void {
  const pid = child.pid;
  if (detached && pid != null && pid > 0 && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ESRCH") {
        // Process group is already gone; still attempt direct child kill as safety net.
        try {
          child.kill(signal);
        } catch {
          // Already exited.
        }
        return;
      }
      // Fallback to direct child signal (e.g. EPERM).
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited.
  }
}

function destroyChildStreams(child: ChildProcess): void {
  try {
    child.stdout?.removeAllListeners("data");
    child.stdout?.destroy();
  } catch {
    // Ignore stream teardown errors.
  }
  try {
    child.stderr?.removeAllListeners("data");
    child.stderr?.destroy();
  } catch {
    // Ignore stream teardown errors.
  }
  try {
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.destroy();
    }
  } catch {
    // Ignore stream teardown errors.
  }
}

// ============================================================================
// UTF-8 Boundary Helpers & Bounded Head+Tail Output Buffer
// ============================================================================

/**
 * Return the length of any trailing incomplete multi-byte UTF-8 sequence
 * (0..3 bytes) at the end of `buf`.
 */
function trailingIncompleteUtf8Length(buf: Buffer): number {
  const len = buf.length;
  if (len === 0) return 0;

  let continuations = 0;
  let i = len - 1;
  while (i >= 0 && continuations < 3 && (buf[i]! & 0xc0) === 0x80) {
    continuations++;
    i--;
  }
  if (i < 0) return 0;

  const lead = buf[i]!;
  let expectedLength = 1;
  if ((lead & 0x80) === 0x00) {
    expectedLength = 1;
  } else if ((lead & 0xe0) === 0xc0) {
    expectedLength = 2;
  } else if ((lead & 0xf0) === 0xe0) {
    expectedLength = 3;
  } else if ((lead & 0xf8) === 0xf0) {
    expectedLength = 4;
  } else {
    return 0;
  }

  const presentLength = len - i;
  return presentLength < expectedLength ? presentLength : 0;
}

function trimUtf8TailSafe(buf: Buffer): Buffer {
  const incomplete = trailingIncompleteUtf8Length(buf);
  return incomplete > 0 ? buf.subarray(0, buf.length - incomplete) : buf;
}

function trimUtf8LeadingContinuation(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  return start > 0 ? buf.subarray(start) : buf;
}

function truncateUtf8HeadTail(
  buf: Buffer,
  maxOutputBytes: number,
): { text: string; truncated: boolean } {
  if (buf.length <= maxOutputBytes) {
    return { text: buf.toString("utf8"), truncated: false };
  }
  const safeMax = Math.max(1, Math.floor(maxOutputBytes));
  const half = Math.max(1, Math.floor(safeMax / 2));
  let headEnd = half;
  while (headEnd > 0 && (buf[headEnd]! & 0xc0) === 0x80) {
    headEnd--;
  }
  let tailStart = Math.max(headEnd, buf.length - (safeMax - half));
  while (tailStart < buf.length && (buf[tailStart]! & 0xc0) === 0x80) {
    tailStart++;
  }
  const omitted = Math.max(0, tailStart - headEnd);
  const head = buf.subarray(0, headEnd).toString("utf8");
  const tail = buf.subarray(tailStart).toString("utf8");
  return {
    text: `${head}\n... [${omitted} bytes truncated] ...\n${tail}`,
    truncated: true,
  };
}

interface UnreadSlice {
  text: string;
  truncated: boolean;
  deltaBytes: number;
  droppedBytes: number;
}

/**
 * Bounded per-session unread byte buffer.
 * Keeps O(1) amortized append and preserves head + tail on overflow while
 * tracking exact `droppedBytes` and respecting UTF-8 codepoint boundaries.
 */
class BoundedOutputBuffer {
  private readonly maxBufferedBytes: number;
  private readonly headCap: number;
  private readonly tailCap: number;

  private totalBytesWritten = 0;
  private unreadBytesWritten = 0;
  private unreadDroppedBytes = 0;

  private overflowed = false;
  private unsplitChunks: Buffer[] = [];
  private unsplitBytes = 0;

  private headBuf: Buffer | null = null;
  private tailChunks: Buffer[] = [];
  private tailStartIdx = 0;
  private tailBytes = 0;

  constructor(maxBufferedBytes: number) {
    this.maxBufferedBytes = Math.max(16, Math.floor(maxBufferedBytes));
    this.headCap = Math.floor(this.maxBufferedBytes / 2);
    this.tailCap = this.maxBufferedBytes - this.headCap;
  }

  getTotalBytes(): number {
    return this.totalBytesWritten;
  }

  getUnreadBytes(): number {
    return this.unreadBytesWritten;
  }

  getUnreadDroppedBytes(): number {
    return this.unreadDroppedBytes;
  }

  hasUnread(): boolean {
    return this.unreadBytesWritten > 0;
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytesWritten += chunk.length;
    this.unreadBytesWritten += chunk.length;

    if (!this.overflowed) {
      if (this.unsplitBytes + chunk.length <= this.maxBufferedBytes) {
        this.unsplitChunks.push(chunk);
        this.unsplitBytes += chunk.length;
        return;
      }
      this.transitionToOverflow(chunk);
      return;
    }

    this.appendTail(chunk);
  }

  private transitionToOverflow(incoming: Buffer): void {
    this.overflowed = true;
    const allChunks = [...this.unsplitChunks, incoming];
    this.unsplitChunks = [];
    this.unsplitBytes = 0;

    // Fill headBuf with exact headCap bytes.
    const headParts: Buffer[] = [];
    let headRemaining = this.headCap;
    const remainderChunks: Buffer[] = [];

    for (const part of allChunks) {
      if (headRemaining <= 0) {
        remainderChunks.push(part);
      } else if (part.length <= headRemaining) {
        headParts.push(part);
        headRemaining -= part.length;
      } else {
        headParts.push(part.subarray(0, headRemaining));
        remainderChunks.push(part.subarray(headRemaining));
        headRemaining = 0;
      }
    }

    this.headBuf = Buffer.concat(headParts, this.headCap);
    this.tailChunks = [];
    this.tailStartIdx = 0;
    this.tailBytes = 0;

    for (const rem of remainderChunks) {
      this.appendTail(rem);
    }
  }

  private appendTail(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (this.tailCap <= 0) {
      this.unreadDroppedBytes += chunk.length;
      return;
    }
    if (chunk.length >= this.tailCap) {
      const dropped = this.tailBytes + (chunk.length - this.tailCap);
      this.unreadDroppedBytes += dropped;
      this.tailChunks = [chunk.subarray(chunk.length - this.tailCap)];
      this.tailStartIdx = 0;
      this.tailBytes = this.tailCap;
      return;
    }

    this.tailChunks.push(chunk);
    this.tailBytes += chunk.length;

    while (this.tailBytes > this.tailCap && this.tailStartIdx < this.tailChunks.length) {
      const excess = this.tailBytes - this.tailCap;
      const front = this.tailChunks[this.tailStartIdx]!;
      if (front.length <= excess) {
        this.tailStartIdx++;
        this.tailBytes -= front.length;
        this.unreadDroppedBytes += front.length;
      } else {
        this.tailChunks[this.tailStartIdx] = front.subarray(excess);
        this.tailBytes -= excess;
        this.unreadDroppedBytes += excess;
      }
    }

    if (this.tailStartIdx > 64) {
      this.tailChunks = this.tailChunks.slice(this.tailStartIdx);
      this.tailStartIdx = 0;
    }
  }

  peekUnread(maxOutputBytes?: number, isFinal = true): UnreadSlice {
    return this.readInternal(maxOutputBytes, isFinal, false);
  }

  consumeUnread(maxOutputBytes?: number, isFinal = false): UnreadSlice {
    return this.readInternal(maxOutputBytes, isFinal, true);
  }

  clearUnread(): void {
    this.unreadBytesWritten = 0;
    this.unreadDroppedBytes = 0;
    this.overflowed = false;
    this.unsplitChunks = [];
    this.unsplitBytes = 0;
    this.headBuf = null;
    this.tailChunks = [];
    this.tailStartIdx = 0;
    this.tailBytes = 0;
  }

  private readInternal(
    maxOutputBytes: number | undefined,
    isFinal: boolean,
    advanceCursor: boolean,
  ): UnreadSlice {
    if (this.unreadBytesWritten === 0) {
      return { text: "", truncated: false, deltaBytes: 0, droppedBytes: 0 };
    }

    if (!this.overflowed) {
      const full =
        this.unsplitChunks.length === 1
          ? this.unsplitChunks[0]!
          : Buffer.concat(this.unsplitChunks, this.unsplitBytes);

      let holdback: Buffer | null = null;
      let toEmit = full;

      if (!isFinal && (maxOutputBytes === undefined || full.length <= maxOutputBytes)) {
        const incompleteLen = trailingIncompleteUtf8Length(full);
        if (incompleteLen > 0) {
          toEmit = full.subarray(0, full.length - incompleteLen);
          holdback = Buffer.from(full.subarray(full.length - incompleteLen));
        }
      }

      const deltaBytes = toEmit.length;
      if (advanceCursor) {
        if (holdback && holdback.length > 0) {
          this.unsplitChunks = [holdback];
          this.unsplitBytes = holdback.length;
          this.unreadBytesWritten = holdback.length;
        } else {
          this.clearUnread();
        }
      }

      if (maxOutputBytes !== undefined && toEmit.length > maxOutputBytes) {
        const sliced = truncateUtf8HeadTail(toEmit, maxOutputBytes);
        return {
          text: sliced.text,
          truncated: sliced.truncated,
          deltaBytes,
          droppedBytes: 0,
        };
      }

      return {
        text: toEmit.toString("utf8"),
        truncated: false,
        deltaBytes,
        droppedBytes: 0,
      };
    }

    // Overflowed: combine UTF-8-safe head + drop marker + UTF-8-safe tail.
    const rawHead = this.headBuf ?? Buffer.alloc(0);
    const activeTailParts =
      this.tailStartIdx > 0 ? this.tailChunks.slice(this.tailStartIdx) : this.tailChunks;
    const rawTail =
      activeTailParts.length === 1
        ? activeTailParts[0]!
        : Buffer.concat(activeTailParts, this.tailBytes);

    let safeHead = trimUtf8TailSafe(rawHead);
    let safeTail = trimUtf8LeadingContinuation(rawTail);
    if (!isFinal) {
      safeTail = trimUtf8TailSafe(safeTail);
    }

    const deltaBytes = this.unreadBytesWritten;
    const droppedBytes = this.unreadDroppedBytes;

    if (maxOutputBytes !== undefined && safeHead.length + safeTail.length > maxOutputBytes) {
      const half = Math.max(1, Math.floor(maxOutputBytes / 2));
      if (safeHead.length > half) {
        safeHead = trimUtf8TailSafe(safeHead.subarray(0, half));
      }
      const tailLimit = Math.max(1, maxOutputBytes - half);
      if (safeTail.length > tailLimit) {
        safeTail = trimUtf8LeadingContinuation(
          safeTail.subarray(safeTail.length - tailLimit),
        );
      }
    }

    const text = `${safeHead.toString("utf8")}\n... [${droppedBytes} bytes dropped from middle due to buffer cap] ...\n${safeTail.toString("utf8")}`;

    if (advanceCursor) {
      this.clearUnread();
    }

    return {
      text,
      truncated: true,
      deltaBytes,
      droppedBytes,
    };
  }
}

// ============================================================================
// Internal Session Record & Pending Notice Types
// ============================================================================

interface ActiveWaitInterrupt {
  kind: "revoked" | "reaped";
}

interface PendingExitNotice {
  sessionId: string;
  identityId: string;
  surfaceId: string;
  branchId: string;
  executionGeneration: number;
  command: string;
  stdinMode: ShellStdinMode;
  notice: string;
}

interface LiveSessionRecord {
  sessionId: string;
  identityId: string;
  surfaceId: string;
  branchId: string;
  executionGeneration: number;
  command: string;
  requestedStdinMode: ShellStdinMode;
  effectiveStdinMode: ShellStdinMode;
  note?: string;

  child: ChildProcess;
  detached: boolean;
  pid: number | null;
  stdinClosed: boolean;

  state: ShellSessionState;
  startedAt: number;
  exitedAt: number | null;
  exitCode: number | null;
  signalName: NodeJS.Signals | null;
  exited: boolean;
  exitDrained: boolean;

  timedOut: boolean;
  revoked: boolean;
  aborted: boolean;
  terminatedByUs: boolean;

  notified: boolean;
  uncollectedTurnsAfterNotice: number;
  spilledArtifactId: string | null;

  mortalityAt: number;
  mortalityTimer: ReturnType<typeof setTimeout> | null;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
  postExitDrainTimer: ReturnType<typeof setTimeout> | null;

  buffer: BoundedOutputBuffer;

  stdoutClosed: boolean;
  stderrClosed: boolean;
  childClosed: boolean;

  exitPromise: Promise<void>;
  resolveExit: () => void;
  drainPromise: Promise<void>;
  resolveDrain: () => void;
  terminationPromise: Promise<void> | null;

  activeContinuation: boolean;
  activeWaiter: ((interrupt: ActiveWaitInterrupt) => void) | null;
}

// ============================================================================
// ProcessManager Implementation
// ============================================================================

export class ProcessManager {
  private readonly defaultYieldMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly defaultTerminateGraceMs: number;
  private readonly postExitDrainMs: number;
  private readonly stdinCoalesceMs: number;
  private readonly maxLiveSessionsPerBranch: number;
  private readonly maxUncollectedPerBranch: number;
  private readonly maxBufferedBytesPerSession: number;
  private readonly maxUncollectedTurnsAfterNotice: number;
  private readonly retiredCleanupDelayMs: number;
  private readonly onAutoSpill?: UnreadSpillCallback;
  private readonly now: () => number;
  private readonly ttyBackendProbe: () => TtyBackendProbeResult;
  private readonly bashPath: string;

  private cachedTtyProbe: TtyBackendProbeResult | null = null;
  private readonly inFlightStarts = new Set<LiveSessionRecord>();
  private readonly sessions = new Map<string, LiveSessionRecord>();
  private readonly lostSessions = new Map<string, ShellSessionAuthSnapshot>();
  private readonly pendingNotices: PendingExitNotice[] = [];

  constructor(options: ProcessManagerOptions = {}) {
    this.defaultYieldMs = Math.max(0, options.defaultYieldMs ?? DEFAULT_YIELD_MS);
    this.heartbeatIntervalMs = Math.max(
      10,
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    );
    this.defaultTerminateGraceMs = Math.max(
      10,
      options.defaultTerminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS,
    );
    this.postExitDrainMs = Math.max(
      10,
      options.postExitDrainMs ?? DEFAULT_POST_EXIT_DRAIN_MS,
    );
    this.stdinCoalesceMs = Math.max(
      0,
      options.stdinCoalesceMs ?? DEFAULT_STDIN_COALESCE_MS,
    );
    this.maxLiveSessionsPerBranch = Math.max(
      1,
      options.maxLiveSessionsPerBranch ?? DEFAULT_MAX_LIVE_SESSIONS_PER_BRANCH,
    );
    this.maxUncollectedPerBranch = Math.max(
      1,
      options.maxUncollectedPerBranch ?? DEFAULT_MAX_UNCOLLECTED_PER_BRANCH,
    );
    this.maxBufferedBytesPerSession = Math.max(
      64,
      options.maxBufferedBytesPerSession ?? DEFAULT_MAX_BUFFERED_BYTES_PER_SESSION,
    );
    this.maxUncollectedTurnsAfterNotice = Math.max(
      1,
      options.maxUncollectedTurnsAfterNotice ?? DEFAULT_MAX_UNCOLLECTED_TURNS_AFTER_NOTICE,
    );
    this.retiredCleanupDelayMs = Math.max(
      0,
      options.retiredCleanupDelayMs ?? DEFAULT_RETIRED_CLEANUP_DELAY_MS,
    );
    this.onAutoSpill = options.onAutoSpill;
    this.now = options.now ?? (() => Date.now());
    this.ttyBackendProbe = options.ttyBackendProbe ?? probeTtyBackend;
    this.bashPath = options.bashPath ?? "bash";
  }

  // --------------------------------------------------------------------------
  // 1. Start Session (Fast Path + Yield Path)
  // --------------------------------------------------------------------------

  async startSession(input: StartSessionInput): Promise<StartSessionResult> {
    const startTime = this.now();
    const requestedStdinMode: ShellStdinMode = input.stdinMode ?? "closed";
    const callerAbort = input.abortSignal ?? input.signal;

    // Resolve TTY backend / fallback plan before spawning.
    const launchPlan = this.buildLaunchPlan(
      input.command,
      requestedStdinMode,
      input.wrapCommand,
    );

    // Pre-spawn abort check.
    if (callerAbort?.aborted) {
      return {
        status: "terminated",
        exitCode: null,
        signalName: null,
        timedOut: false,
        revoked: false,
        aborted: true,
        output: "",
        truncated: false,
        totalBytes: 0,
        droppedBytes: 0,
        durationMs: 0,
        effectiveStdinMode: launchPlan.effectiveStdinMode,
        ...(launchPlan.note ? { note: launchPlan.note } : {}),
      };
    }

    // Pre-spawn deadline check: never spawn work past an already-expired deadline.
    if (input.deadlineAt != null && input.deadlineAt <= startTime) {
      return {
        status: "terminated",
        exitCode: null,
        signalName: null,
        timedOut: true,
        revoked: false,
        aborted: false,
        output: "",
        truncated: false,
        totalBytes: 0,
        droppedBytes: 0,
        durationMs: 0,
        effectiveStdinMode: launchPlan.effectiveStdinMode,
        ...(launchPlan.note ? { note: launchPlan.note } : {}),
      };
    }

    // Upfront branch live-session cap enforcement.
    const activeIds = this.getRunningSessionIds(input.branchId);
    if (activeIds.length >= this.maxLiveSessionsPerBranch) {
      throw new ShellSessionError(
        "SESSION_LIMIT_EXCEEDED",
        `Branch ${input.branchId} already has ${activeIds.length}/${this.maxLiveSessionsPerBranch} running shell sessions (${activeIds.join(", ")}). Stop or wait for an existing session before starting another.`,
        activeIds,
      );
    }

    const remainingDeadlineMs =
      input.deadlineAt != null
        ? Math.max(1, input.deadlineAt - startTime)
        : MAX_DEADLINE_HORIZON_MS;
    const hardBoundMs =
      input.hardTimeoutMs != null ? Math.max(1, input.hardTimeoutMs) : Infinity;
    const requestedYieldMs = Math.max(0, input.yieldMs ?? this.defaultYieldMs);
    const effectiveYieldMs = Math.max(
      0,
      Math.min(requestedYieldMs, hardBoundMs, remainingDeadlineMs),
    );

    const hardAt =
      input.hardTimeoutMs != null ? startTime + Math.max(1, input.hardTimeoutMs) : Infinity;
    const dlAt = input.deadlineAt != null ? input.deadlineAt : Infinity;
    const mortalityAt = Math.min(hardAt, dlAt);
    const isMortalityBound =
      Number.isFinite(mortalityAt) && mortalityAt - startTime <= requestedYieldMs;

    // Build environment with non-interactive TERM="dumb" for closed/pipe.
    const env: NodeJS.ProcessEnv = { ...process.env, ...input.env };
    if (launchPlan.effectiveStdinMode === "tty") {
      if (input.env?.TERM === undefined) {
        env.TERM = process.env.TERM || "xterm-256color";
      }
    } else if (input.env?.TERM === undefined) {
      env.TERM = "dumb";
    }

    const detached = process.platform !== "win32";
    const stdio: ["ignore" | "pipe", "pipe", "pipe"] = [
      launchPlan.effectiveStdinMode === "closed" ? "ignore" : "pipe",
      "pipe",
      "pipe",
    ];

    let child: ChildProcess;
    try {
      child = spawn(launchPlan.file, launchPlan.args, {
        cwd: input.cwd,
        env,
        stdio,
        detached,
      });
    } catch (cause) {
      throw new ShellSessionError(
        "SPAWN_FAILED",
        `Failed to spawn shell command: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }

    const record = this.createLiveRecord({
      sessionId: generateSessionId(),
      identityId: input.identityId,
      surfaceId: input.surfaceId,
      branchId: input.branchId,
      executionGeneration: input.executionGeneration,
      command: input.command,
      requestedStdinMode,
      effectiveStdinMode: launchPlan.effectiveStdinMode,
      note: launchPlan.note,
      child,
      detached,
      startedAt: startTime,
      mortalityAt,
    });

    this.inFlightStarts.add(record);

    const spawnErrorPromise = new Promise<never>((_, reject) => {
      child.once("error", (err) => {
        reject(
          new ShellSessionError(
            "SPAWN_FAILED",
            `Failed to spawn shell command: ${err.message}`,
          ),
        );
      });
    });
    // Prevent unhandled rejection if spawn succeeds and exits normally.
    spawnErrorPromise.catch(() => {});

    type StartRaceOutcome =
      | { kind: "exited" }
      | { kind: "horizon" }
      | { kind: "aborted" }
      | { kind: "revoked" }
      | { kind: "reaped" }
      | { kind: "spawn_error"; error: ShellSessionError };

    let horizonTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let onAbort: (() => void) | null = null;

    const outcome = await new Promise<StartRaceOutcome>((resolve) => {
      let settled = false;
      const finish = (res: StartRaceOutcome): void => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      if (callerAbort) {
        onAbort = () => finish({ kind: "aborted" });
        if (callerAbort.aborted) {
          finish({ kind: "aborted" });
          return;
        }
        callerAbort.addEventListener("abort", onAbort, { once: true });
      }

      record.activeWaiter = (interrupt) => {
        finish({ kind: interrupt.kind });
      };

      void spawnErrorPromise.catch((err: ShellSessionError) => {
        finish({ kind: "spawn_error", error: err });
      });

      void record.exitPromise.then(() => {
        // Cancel horizon timer as soon as child exits so fast-path gets the
        // full post-exit pipe drain window without turning into a yield!
        if (horizonTimer) {
          clearTimeout(horizonTimer);
          horizonTimer = null;
        }
        finish({ kind: "exited" });
      });

      horizonTimer = setTimeout(() => {
        horizonTimer = null;
        finish({ kind: "horizon" });
      }, effectiveYieldMs);

      if (input.onHeartbeat) {
        const hbInterval = Math.max(
          10,
          input.heartbeatIntervalMs ?? this.heartbeatIntervalMs,
        );
        const cb = input.onHeartbeat;
        heartbeatTimer = setInterval(() => {
          try {
            cb({
              sessionId: record.sessionId,
              elapsedMs: Math.max(0, this.now() - record.startedAt),
              totalBytes: record.buffer.getTotalBytes(),
            });
          } catch {
            // Never let a callback error destabilize the process lifecycle.
          }
        }, hbInterval);
      }
    }).finally(() => {
      if (horizonTimer) {
        clearTimeout(horizonTimer);
        horizonTimer = null;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (callerAbort && onAbort) {
        callerAbort.removeEventListener("abort", onAbort);
      }
      record.activeWaiter = null;
    });

    if (outcome.kind === "spawn_error") {
      this.inFlightStarts.delete(record);
      this.clearRecordTimers(record);
      destroyChildStreams(record.child);
      throw outcome.error;
    }

    // Revoked mid-flight during startSession: already SIGKILLed and unread discarded.
    if (outcome.kind === "revoked" || record.revoked) {
      this.inFlightStarts.delete(record);
      this.clearRecordTimers(record);
      record.buffer.clearUnread();
      destroyChildStreams(record.child);
      return {
        status: "terminated",
        exitCode: null,
        signalName: "SIGKILL",
        timedOut: false,
        revoked: true,
        aborted: false,
        output: "",
        truncated: false,
        totalBytes: record.buffer.getTotalBytes(),
        droppedBytes: 0,
        durationMs: Math.max(0, this.now() - record.startedAt),
        effectiveStdinMode: record.effectiveStdinMode,
        ...(record.note ? { note: record.note } : {}),
      };
    }

    // Fast Path: child exited within effectiveYieldMs (zero session allocation!).
    if (outcome.kind === "exited") {
      await record.drainPromise;
      this.inFlightStarts.delete(record);
      this.clearRecordTimers(record);

      // Re-check revocation that might have occurred during drain.
      if (record.revoked) {
        record.buffer.clearUnread();
        return {
          status: "terminated",
          exitCode: null,
          signalName: "SIGKILL",
          timedOut: false,
          revoked: true,
          aborted: false,
          output: "",
          truncated: false,
          totalBytes: record.buffer.getTotalBytes(),
          droppedBytes: 0,
          durationMs: Math.max(0, (record.exitedAt ?? this.now()) - record.startedAt),
          effectiveStdinMode: record.effectiveStdinMode,
          ...(record.note ? { note: record.note } : {}),
        };
      }

      const slice = record.buffer.consumeUnread(input.maxOutputBytes, true);
      const output = this.prependNoteIfPresent(slice.text, record.note);
      return {
        status: "exited",
        exitCode: record.exitCode,
        signalName: record.signalName,
        timedOut: false,
        output,
        truncated: slice.truncated,
        totalBytes: record.buffer.getTotalBytes(),
        droppedBytes: slice.droppedBytes,
        durationMs: Math.max(0, (record.exitedAt ?? this.now()) - record.startedAt),
        effectiveStdinMode: record.effectiveStdinMode,
        ...(record.note ? { note: record.note } : {}),
      };
    }

    // Aborted, reaped, or mortality-bound timeout during startSession -> terminate -pgid!
    if (
      outcome.kind === "aborted" ||
      outcome.kind === "reaped" ||
      (outcome.kind === "horizon" && isMortalityBound)
    ) {
      const timedOut = outcome.kind === "horizon" && isMortalityBound;
      const aborted = outcome.kind === "aborted" || outcome.kind === "reaped";
      record.timedOut = timedOut;
      record.aborted = aborted;
      record.terminatedByUs = true;

      await this.terminateRecordProcessGroup(record, this.defaultTerminateGraceMs);
      await record.drainPromise;

      this.inFlightStarts.delete(record);
      this.clearRecordTimers(record);

      const slice = record.buffer.consumeUnread(input.maxOutputBytes, true);
      const output = this.prependNoteIfPresent(slice.text, record.note);
      return {
        status: "terminated",
        exitCode: record.exitCode,
        signalName: record.signalName,
        timedOut,
        revoked: false,
        aborted,
        output,
        truncated: slice.truncated,
        totalBytes: record.buffer.getTotalBytes(),
        droppedBytes: slice.droppedBytes,
        durationMs: Math.max(0, (record.exitedAt ?? this.now()) - record.startedAt),
        effectiveStdinMode: record.effectiveStdinMode,
        ...(record.note ? { note: record.note } : {}),
      };
    }

    // Yield Path: process is still running and observation horizon elapsed!
    // Re-check branch cap under concurrent startSession races.
    const currentRunningIds = this.getRunningSessionIds(input.branchId);
    if (currentRunningIds.length >= this.maxLiveSessionsPerBranch) {
      record.terminatedByUs = true;
      await this.terminateRecordProcessGroup(record, this.defaultTerminateGraceMs);
      await record.drainPromise;
      this.inFlightStarts.delete(record);
      this.clearRecordTimers(record);
      throw new ShellSessionError(
        "SESSION_LIMIT_EXCEEDED",
        `Branch ${input.branchId} already has ${currentRunningIds.length}/${this.maxLiveSessionsPerBranch} running shell sessions (${currentRunningIds.join(", ")}). Stop or wait for an existing session before starting another.`,
        currentRunningIds,
      );
    }

    // Promote atomically from inFlightStarts into persistent live sessions map.
    this.inFlightStarts.delete(record);
    this.sessions.set(record.sessionId, record);

    // Attach asynchronous background exit handler & background mortality timer.
    this.attachBackgroundLifecycle(record);

    const slice = record.buffer.consumeUnread(input.maxOutputBytes, false);
    const output = this.prependNoteIfPresent(slice.text, record.note);
    return {
      status: "running",
      sessionId: record.sessionId,
      output,
      truncated: slice.truncated,
      totalBytes: record.buffer.getTotalBytes(),
      droppedBytes: slice.droppedBytes,
      elapsedMs: Math.max(0, this.now() - record.startedAt),
      effectiveStdinMode: record.effectiveStdinMode,
      ...(record.note ? { note: record.note } : {}),
    };
  }

  // --------------------------------------------------------------------------
  // 2. Continue Session (waitForExit Default, Stdin, Signals, Heartbeats)
  // --------------------------------------------------------------------------

  async continueSession(input: ContinueSessionInput): Promise<ContinueSessionResult> {
    const lost = this.lostSessions.get(input.sessionId);
    if (lost) {
      this.assertOwnership(lost, input);
      throw new ShellSessionError(
        "SESSION_LOST",
        `Shell session ${input.sessionId} was lost after runtime restart.`,
      );
    }

    const record = this.sessions.get(input.sessionId);
    if (!record) {
      throw new ShellSessionError(
        "SESSION_NOT_FOUND",
        `Shell session not found: ${input.sessionId}`,
      );
    }

    // Fail-closed ownership & executionGeneration check.
    this.assertOwnership(this.snapshotOf(record), input);

    if (record.activeContinuation || record.activeWaiter) {
      throw new ShellSessionError(
        "SESSION_BUSY",
        `Shell session ${input.sessionId} already has an active continuation waiter.`,
      );
    }

    record.activeContinuation = true;
    try {
      return await this.continueSessionLocked(record, input);
    } finally {
      record.activeContinuation = false;
    }
  }

  private async continueSessionLocked(
    record: LiveSessionRecord,
    input: ContinueSessionInput,
  ): Promise<ContinueSessionResult> {
    if (record.state === "collected") {
      throw new ShellSessionError(
        "SESSION_ALREADY_COLLECTED",
        `Shell session ${input.sessionId} has already been collected.`,
      );
    }

    if (record.state === "lost") {
      throw new ShellSessionError(
        "SESSION_LOST",
        `Shell session ${input.sessionId} was lost.`,
      );
    }

    if (record.state === "terminated") {
      const durationMs = Math.max(0, (record.exitedAt ?? this.now()) - record.startedAt);
      if (record.revoked) {
        record.buffer.clearUnread();
      }
      const slice = record.buffer.consumeUnread(input.maxOutputBytes, true);
      record.notified = true;
      record.state = "collected";
      this.scheduleRetiredCleanup(record);
      return {
        status: "terminated",
        sessionId: record.sessionId,
        exitCode: record.exitCode,
        signalName: record.signalName,
        timedOut: record.timedOut,
        revoked: record.revoked,
        aborted: record.aborted,
        output: record.revoked ? "" : slice.text,
        truncated: record.revoked ? false : slice.truncated,
        totalBytes: record.buffer.getTotalBytes(),
        deltaBytes: record.revoked ? 0 : slice.deltaBytes,
        droppedBytes: record.revoked ? 0 : slice.droppedBytes,
        durationMs,
      };
    }

    // Validate signal upfront if provided.
    if (input.signal !== undefined && !VALID_SIGNALS.has(input.signal)) {
      throw new ShellSessionError(
        "INVALID_SIGNAL",
        `Unsupported shell signal: ${String(input.signal)}`,
      );
    }

    // If process already exited asynchronously (or is in post-exit pipe drain), collect cleanly.
    if (record.state === "exited_uncollected" || record.exited) {
      if (input.stdin !== undefined) {
        throw new ShellSessionError(
          "SESSION_NOT_RUNNING",
          `Cannot write stdin to shell session ${record.sessionId}: process has already exited.`,
        );
      }
      await record.drainPromise;
      return this.collectExitedRecord(record, input.maxOutputBytes);
    }

    // Process is currently "running". Apply stdin / closeStdin / signal actions first.
    let stdinWritten = false;
    if (input.stdin !== undefined) {
      if (record.effectiveStdinMode === "closed") {
        throw new ShellSessionError(
          "STDIN_CLOSED",
          `Cannot write stdin to shell session ${record.sessionId}: session stdinMode is "closed".`,
        );
      }
      if (
        record.stdinClosed ||
        !record.child.stdin ||
        record.child.stdin.writableEnded ||
        record.child.stdin.destroyed
      ) {
        throw new ShellSessionError(
          "STDIN_CLOSED",
          `Cannot write stdin to shell session ${record.sessionId}: stdin is already closed.`,
        );
      }
      record.child.stdin.write(input.stdin, "utf8");
      stdinWritten = true;
    }

    if (input.closeStdin === true) {
      if (
        record.effectiveStdinMode !== "closed" &&
        record.child.stdin &&
        !record.stdinClosed &&
        !record.child.stdin.destroyed
      ) {
        record.stdinClosed = true;
        record.child.stdin.end();
      }
    }

    if (input.signal !== undefined) {
      signalProcessGroup(record.child, record.detached, input.signal);
    }

    // Compute wait horizon & mortality bounds.
    const waitStart = this.now();
    const inputDlAt = input.deadlineAt != null ? input.deadlineAt : Infinity;
    const inputHardAt =
      input.hardTimeoutMs != null ? waitStart + Math.max(1, input.hardTimeoutMs) : Infinity;
    const effectiveMortalityAt = Math.min(record.mortalityAt, inputDlAt, inputHardAt);

    // Tighten background mortality timer if caller passed a stricter deadlineAt or hardTimeoutMs.
    if (effectiveMortalityAt < record.mortalityAt) {
      record.mortalityAt = effectiveMortalityAt;
      this.armBackgroundMortalityTimer(record);
    }

    // Pre-wait abort / deadline checks.
    const killOnAbort = input.killOnAbort ?? true;
    if (input.abortSignal?.aborted) {
      if (killOnAbort) {
        record.aborted = true;
        record.terminatedByUs = true;
        await this.terminateRecordProcessGroup(record, this.defaultTerminateGraceMs);
        await record.drainPromise;
        return this.collectTerminatedRecord(record, input.maxOutputBytes);
      }
      const slice = record.buffer.consumeUnread(input.maxOutputBytes, false);
      return {
        status: "running",
        sessionId: record.sessionId,
        output: slice.text,
        truncated: slice.truncated,
        totalBytes: record.buffer.getTotalBytes(),
        deltaBytes: slice.deltaBytes,
        droppedBytes: slice.droppedBytes,
        elapsedMs: Math.max(0, this.now() - record.startedAt),
      };
    }

    if (Number.isFinite(effectiveMortalityAt) && effectiveMortalityAt <= waitStart) {
      record.timedOut = true;
      record.terminatedByUs = true;
      await this.terminateRecordProcessGroup(record, this.defaultTerminateGraceMs);
      await record.drainPromise;
      return this.collectTerminatedRecord(record, input.maxOutputBytes);
    }

    const remainingMortalityMs = Number.isFinite(effectiveMortalityAt)
      ? Math.max(1, effectiveMortalityAt - waitStart)
      : MAX_DEADLINE_HORIZON_MS;

    const hasYieldHorizon = input.yieldMs !== undefined;
    const requestedYieldMs = hasYieldHorizon
      ? Math.max(stdinWritten ? this.stdinCoalesceMs : 0, input.yieldMs!)
      : Infinity;

    const mortalityFiresFirst =
      Number.isFinite(effectiveMortalityAt) &&
      (!hasYieldHorizon || remainingMortalityMs <= requestedYieldMs);

    const timerMs = mortalityFiresFirst
      ? remainingMortalityMs
      : hasYieldHorizon
        ? Math.min(requestedYieldMs, remainingMortalityMs)
        : null;

    type ContinueOutcome =
      | { kind: "exited" }
      | { kind: "yield" }
      | { kind: "timeout" }
      | { kind: "aborted" }
      | { kind: "revoked" }
      | { kind: "reaped" };

    let waitTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let onAbort: (() => void) | null = null;

    const outcome = await new Promise<ContinueOutcome>((resolve) => {
      let settled = false;
      const finish = (res: ContinueOutcome): void => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      if (record.revoked) {
        finish({ kind: "revoked" });
        return;
      }
      if (record.exited) {
        finish({ kind: "exited" });
        return;
      }

      record.activeWaiter = (interrupt) => {
        finish({ kind: interrupt.kind });
      };

      if (input.abortSignal) {
        onAbort = () => finish({ kind: "aborted" });
        if (input.abortSignal.aborted) {
          finish({ kind: "aborted" });
          return;
        }
        input.abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      void record.exitPromise.then(() => {
        if (waitTimer) {
          clearTimeout(waitTimer);
          waitTimer = null;
        }
        finish({ kind: "exited" });
      });

      if (timerMs !== null) {
        waitTimer = setTimeout(() => {
          waitTimer = null;
          finish({ kind: mortalityFiresFirst ? "timeout" : "yield" });
        }, timerMs);
      }

      if (input.onHeartbeat) {
        const hbInterval = Math.max(
          10,
          input.heartbeatIntervalMs ?? this.heartbeatIntervalMs,
        );
        const cb = input.onHeartbeat;
        heartbeatTimer = setInterval(() => {
          try {
            cb({
              sessionId: record.sessionId,
              elapsedMs: Math.max(0, this.now() - record.startedAt),
              totalBytes: record.buffer.getTotalBytes(),
            });
          } catch {
            // Isolate heartbeat callback failures.
          }
        }, hbInterval);
      }
    }).finally(() => {
      if (waitTimer) {
        clearTimeout(waitTimer);
        waitTimer = null;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (input.abortSignal && onAbort) {
        input.abortSignal.removeEventListener("abort", onAbort);
      }
      record.activeWaiter = null;
    });

    if (outcome.kind === "revoked" || record.revoked) {
      record.buffer.clearUnread();
      return this.collectRevokedRecord(record);
    }

    if (outcome.kind === "reaped") {
      if (record.terminationPromise) {
        await record.terminationPromise;
      }
      await record.drainPromise;
      return this.collectTerminatedRecord(record, input.maxOutputBytes);
    }

    if (outcome.kind === "aborted") {
      if (killOnAbort) {
        record.aborted = true;
        record.terminatedByUs = true;
        await this.terminateRecordProcessGroup(record, this.defaultTerminateGraceMs);
        await record.drainPromise;
        return this.collectTerminatedRecord(record, input.maxOutputBytes);
      }
      const slice = record.buffer.consumeUnread(input.maxOutputBytes, false);
      return {
        status: "running",
        sessionId: record.sessionId,
        output: slice.text,
        truncated: slice.truncated,
        totalBytes: record.buffer.getTotalBytes(),
        deltaBytes: slice.deltaBytes,
        droppedBytes: slice.droppedBytes,
        elapsedMs: Math.max(0, this.now() - record.startedAt),
      };
    }

    if (outcome.kind === "timeout") {
      record.timedOut = true;
      record.terminatedByUs = true;
      await this.terminateRecordProcessGroup(record, this.defaultTerminateGraceMs);
      await record.drainPromise;
      return this.collectTerminatedRecord(record, input.maxOutputBytes);
    }

    if (outcome.kind === "exited") {
      if (record.terminationPromise) {
        await record.terminationPromise;
      }
      await record.drainPromise;
      if (record.revoked) {
        record.buffer.clearUnread();
        return this.collectRevokedRecord(record);
      }
      return this.collectExitedRecord(record, input.maxOutputBytes);
    }

    // Still running after bounded yieldMs: deliver incremental unread bytes only.
    const slice = record.buffer.consumeUnread(input.maxOutputBytes, false);
    return {
      status: "running",
      sessionId: record.sessionId,
      output: slice.text,
      truncated: slice.truncated,
      totalBytes: record.buffer.getTotalBytes(),
      deltaBytes: slice.deltaBytes,
      droppedBytes: slice.droppedBytes,
      elapsedMs: Math.max(0, this.now() - record.startedAt),
    };
  }

  // --------------------------------------------------------------------------
  // 3. Zero-Bloat Edge-Triggered Exit Notices
  // --------------------------------------------------------------------------

  consumeExitNotices(
    branchId: string,
    executionGeneration: number,
    spillUnread?: UnreadSpillCallback,
  ): string[] {
    const notices: string[] = [];

    // 1. Drain any compact pre-retired notices for this branch/generation.
    for (let i = this.pendingNotices.length - 1; i >= 0; i--) {
      const item = this.pendingNotices[i]!;
      if (
        item.branchId === branchId &&
        item.executionGeneration === executionGeneration
      ) {
        notices.unshift(item.notice);
        this.pendingNotices.splice(i, 1);
      }
    }

    // 2. Process exited_uncollected sessions in chronological exit order.
    const uncollected = this.getUncollectedSessions(branchId, executionGeneration);

    for (const record of uncollected) {
      if (record.notified) {
        record.uncollectedTurnsAfterNotice += 1;
        if (record.uncollectedTurnsAfterNotice >= this.maxUncollectedTurnsAfterNotice) {
          this.retireAndDeleteRecord(record);
        }
        continue;
      }

      record.notified = true;
      record.uncollectedTurnsAfterNotice = 0;

      const unreadBytes = record.buffer.getUnreadBytes();
      const base = this.formatExitSummary(record);

      if (unreadBytes === 0) {
        notices.push(`[${base}]`);
        // 0-byte unread exited sessions retire immediately upon notice delivery.
        this.retireAndDeleteRecord(record);
        continue;
      }

      const unreadText = record.buffer.peekUnread(undefined, true).text;
      const spilled = spillUnread?.(record.sessionId, unreadText) ?? null;
      if (spilled) {
        record.spilledArtifactId = spilled.artifactId;
        notices.push(`[${base}; unread output -> artifact:${spilled.artifactId}]`);
      } else {
        notices.push(`[${base}; ${unreadBytes}B unread]`);
      }
    }

    // 3. Enforce maxUncollectedPerBranch across all remaining uncollected sessions.
    this.enforceUncollectedCap(branchId, spillUnread ?? this.onAutoSpill);

    return notices;
  }

  // --------------------------------------------------------------------------
  // 4. T11 Live Revocation, Auth Snapshots & Reaping
  // --------------------------------------------------------------------------

  getAuthSnapshot(sessionId: string): ShellSessionAuthSnapshot | undefined {
    const lost = this.lostSessions.get(sessionId);
    if (lost) return { ...lost };

    const record = this.sessions.get(sessionId);
    if (!record) return undefined;
    if (record.state !== "running" && record.state !== "exited_uncollected") {
      return undefined;
    }
    return this.snapshotOf(record);
  }

  /**
   * T11 live revocation: immediately SIGKILLs -pgid of matching live sessions,
   * aborts any in-flight startSession/continueSession wait with revocation status,
   * and discards unread post-revocation output.
   */
  revokeSessions(predicate: (snap: ShellSessionAuthSnapshot) => boolean): string[] {
    const revokedIds: string[] = [];

    // 1. Revoke any matching in-flight startSession processes immediately.
    for (const record of [...this.inFlightStarts]) {
      const snap = this.snapshotOf(record);
      if (!predicate(snap)) continue;

      record.revoked = true;
      record.notified = true;
      record.terminatedByUs = true;
      record.exitedAt = record.exitedAt ?? this.now();
      record.signalName = record.signalName ?? "SIGKILL";
      record.state = "terminated";
      this.clearRecordTimers(record);
      record.buffer.clearUnread();
      destroyChildStreams(record.child);
      if (!record.exited) {
        signalProcessGroup(record.child, record.detached, "SIGKILL");
      }
      record.resolveDrain();
      record.activeWaiter?.({ kind: "revoked" });
      revokedIds.push(record.sessionId);
    }

    // 2. Revoke matching live and uncollected sessions in this.sessions.
    for (const record of [...this.sessions.values()]) {
      if (record.state !== "running" && record.state !== "exited_uncollected") {
        continue;
      }
      const snap = this.snapshotOf(record);
      if (!predicate(snap)) continue;

      const wasRunning = record.state === "running" && !record.exited;
      record.revoked = true;
      record.notified = true;
      record.terminatedByUs = true;
      record.exitedAt = record.exitedAt ?? this.now();
      if (wasRunning) {
        record.signalName = "SIGKILL";
      }
      record.state = "terminated";
      this.clearRecordTimers(record);
      record.buffer.clearUnread();
      destroyChildStreams(record.child);
      if (wasRunning) {
        signalProcessGroup(record.child, record.detached, "SIGKILL");
      }
      record.resolveDrain();

      const waiter = record.activeWaiter;
      if (waiter) {
        waiter({ kind: "revoked" });
      } else {
        this.scheduleRetiredCleanup(record);
      }
      revokedIds.push(record.sessionId);
    }

    // 3. Drop any pending pre-retired notices matching the revoked scope.
    for (let i = this.pendingNotices.length - 1; i >= 0; i--) {
      const item = this.pendingNotices[i]!;
      const snap: ShellSessionAuthSnapshot = {
        sessionId: item.sessionId,
        identityId: item.identityId,
        surfaceId: item.surfaceId,
        branchId: item.branchId,
        executionGeneration: item.executionGeneration,
        command: item.command,
        stdinMode: item.stdinMode,
      };
      if (predicate(snap)) {
        this.pendingNotices.splice(i, 1);
      }
    }

    return revokedIds;
  }

  /**
   * Reap all "running" sessions (and in-flight startSession calls) for a branch.
   * When policy === "keep", running sessions are intentionally preserved.
   * Fast-path daemons (e.g. `nohup ... </dev/null >/tmp/x.log 2>&1 &`) exited
   * without creating a running session, so they survive `reapBranch(..., { policy: "reap" })`.
   */
  async reapBranch(
    branchId: string,
    options: ReapBranchOptions = {},
  ): Promise<string[]> {
    if (options.policy === "keep") {
      return [];
    }
    const graceMs = Math.max(10, options.graceMs ?? this.defaultTerminateGraceMs);
    const targets: LiveSessionRecord[] = [];

    for (const record of this.inFlightStarts) {
      if (record.branchId === branchId && !record.exited && !record.revoked) {
        targets.push(record);
      }
    }
    for (const record of this.sessions.values()) {
      if (record.branchId === branchId && record.state === "running") {
        targets.push(record);
      }
    }

    if (targets.length === 0) return [];

    const reapedIds = await Promise.all(
      targets.map(async (record) => {
        record.aborted = true;
        record.terminatedByUs = true;
        record.notified = true;
        this.clearRecordTimers(record);
        const waiter = record.activeWaiter;
        const termPromise = this.terminateRecordProcessGroup(record, graceMs);
        if (waiter) {
          waiter({ kind: "reaped" });
        }
        await termPromise;
        await record.drainPromise;
        record.state = "terminated";
        if (!record.activeContinuation && this.sessions.has(record.sessionId)) {
          this.scheduleRetiredCleanup(record);
        }
        return record.sessionId;
      }),
    );

    return reapedIds;
  }

  /** Clean teardown for CLI / daemon shutdown. */
  async reapAll(graceMs?: number): Promise<string[]> {
    const effectiveGraceMs = Math.max(10, graceMs ?? this.defaultTerminateGraceMs);
    const targets: LiveSessionRecord[] = [];

    for (const record of this.inFlightStarts) {
      if (!record.exited && !record.revoked) {
        targets.push(record);
      }
    }
    for (const record of this.sessions.values()) {
      if (record.state === "running") {
        targets.push(record);
      }
    }

    const reapedIds = await Promise.all(
      targets.map(async (record) => {
        record.aborted = true;
        record.terminatedByUs = true;
        record.notified = true;
        this.clearRecordTimers(record);
        const waiter = record.activeWaiter;
        const termPromise = this.terminateRecordProcessGroup(record, effectiveGraceMs);
        if (waiter) {
          waiter({ kind: "reaped" });
        }
        await termPromise;
        await record.drainPromise;
        record.state = "terminated";
        return record.sessionId;
      }),
    );

    for (const record of this.sessions.values()) {
      this.clearRecordTimers(record);
      record.buffer.clearUnread();
      destroyChildStreams(record.child);
    }
    this.sessions.clear();
    this.lostSessions.clear();
    this.pendingNotices.length = 0;

    return reapedIds;
  }

  // --------------------------------------------------------------------------
  // Inspection & Restart Recovery Helpers
  // --------------------------------------------------------------------------

  markLostSession(snapshot: ShellSessionAuthSnapshot): void {
    if (!this.sessions.has(snapshot.sessionId)) {
      this.lostSessions.set(snapshot.sessionId, { ...snapshot });
    }
  }

  getSessionState(sessionId: string): ShellSessionState | undefined {
    if (this.lostSessions.has(sessionId)) return "lost";
    return this.sessions.get(sessionId)?.state;
  }

  hasRunningSessionForBranch(branchId: string): boolean {
    return [...this.inFlightStarts].some(record => record.branchId === branchId && !record.exited && !record.revoked) ||
      [...this.sessions.values()].some(record => record.branchId === branchId && record.state === "running");
  }

  listBranchSessions(branchId: string): ShellSessionSummary[] {
    const list: ShellSessionSummary[] = [];
    for (const record of this.sessions.values()) {
      if (record.branchId !== branchId) continue;
      list.push({
        sessionId: record.sessionId,
        identityId: record.identityId,
        surfaceId: record.surfaceId,
        branchId: record.branchId,
        executionGeneration: record.executionGeneration,
        command: record.command,
        stdinMode: record.effectiveStdinMode,
        state: record.state,
        pid: record.pid,
        startedAt: record.startedAt,
        exitedAt: record.exitedAt,
        exitCode: record.exitCode,
        signalName: record.signalName,
        totalBytes: record.buffer.getTotalBytes(),
        unreadBytes: record.buffer.getUnreadBytes(),
        notified: record.notified,
      });
    }
    return list;
  }

  countRunningSessions(branchId: string): number {
    return this.getRunningSessionIds(branchId).length;
  }

  // --------------------------------------------------------------------------
  // Internal Mechanics
  // --------------------------------------------------------------------------

  private getTtyProbe(): TtyBackendProbeResult {
    if (this.cachedTtyProbe === null) {
      this.cachedTtyProbe = this.ttyBackendProbe();
    }
    return this.cachedTtyProbe;
  }

  private buildLaunchPlan(
    command: string,
    requestedStdinMode: ShellStdinMode,
    wrapCommand?: ShellCommandWrapper,
  ): {
    file: string;
    args: string[];
    effectiveStdinMode: ShellStdinMode;
    note?: string;
  } {
    let spawnFile = this.bashPath;
    let spawnArgs: string[] = ["-c", command];
    let effectiveStdinMode: ShellStdinMode = requestedStdinMode;
    let note: string | undefined;

    if (requestedStdinMode === "tty") {
      const probe = this.getTtyProbe();
      if (probe.available && probe.flavor === "util-linux") {
        spawnFile = probe.binaryPath ?? "script";
        const bashInvocation = `${shellQuote(this.bashPath)} -c ${shellQuote(command)}`;
        spawnArgs = ["-qefc", bashInvocation, "/dev/null"];
        effectiveStdinMode = "tty";
      } else if (probe.available && probe.flavor === "bsd") {
        spawnFile = probe.binaryPath ?? "script";
        spawnArgs = ["-q", "/dev/null", this.bashPath, "-c", command];
        effectiveStdinMode = "tty";
      } else {
        effectiveStdinMode = "pipe";
        note = "TTY backend 'script' unavailable; fell back to pipe mode.";
      }
    }

    if (wrapCommand) {
      return {
        file: wrapCommand.file,
        args: [...wrapCommand.argsPrefix, spawnFile, ...spawnArgs],
        effectiveStdinMode,
        ...(note ? { note } : {}),
      };
    }

    return {
      file: spawnFile,
      args: spawnArgs,
      effectiveStdinMode,
      ...(note ? { note } : {}),
    };
  }

  private prependNoteIfPresent(text: string, note: string | undefined): string {
    if (!note) return text;
    const prefix = `[note: ${note}]`;
    return text.length > 0 ? `${prefix}\n${text}` : prefix;
  }

  private createLiveRecord(params: {
    sessionId: string;
    identityId: string;
    surfaceId: string;
    branchId: string;
    executionGeneration: number;
    command: string;
    requestedStdinMode: ShellStdinMode;
    effectiveStdinMode: ShellStdinMode;
    note?: string;
    child: ChildProcess;
    detached: boolean;
    startedAt: number;
    mortalityAt: number;
  }): LiveSessionRecord {
    const exitDeferred = Promise.withResolvers<void>();
    const drainDeferred = Promise.withResolvers<void>();

    const record: LiveSessionRecord = {
      sessionId: params.sessionId,
      identityId: params.identityId,
      surfaceId: params.surfaceId,
      branchId: params.branchId,
      executionGeneration: params.executionGeneration,
      command: params.command,
      requestedStdinMode: params.requestedStdinMode,
      effectiveStdinMode: params.effectiveStdinMode,
      ...(params.note ? { note: params.note } : {}),

      child: params.child,
      detached: params.detached,
      pid: params.child.pid ?? null,
      stdinClosed: params.effectiveStdinMode === "closed",

      state: "running",
      startedAt: params.startedAt,
      exitedAt: null,
      exitCode: null,
      signalName: null,
      exited: false,
      exitDrained: false,

      timedOut: false,
      revoked: false,
      aborted: false,
      terminatedByUs: false,

      notified: false,
      uncollectedTurnsAfterNotice: 0,
      spilledArtifactId: null,

      mortalityAt: params.mortalityAt,
      mortalityTimer: null,
      cleanupTimer: null,
      postExitDrainTimer: null,

      buffer: new BoundedOutputBuffer(this.maxBufferedBytesPerSession),

      stdoutClosed: params.child.stdout === null,
      stderrClosed: params.child.stderr === null,
      childClosed: false,

      exitPromise: exitDeferred.promise,
      resolveExit: exitDeferred.resolve,
      drainPromise: drainDeferred.promise,
      resolveDrain: drainDeferred.resolve,
      terminationPromise: null,

      activeContinuation: false,
      activeWaiter: null,
    };

    const finishDrain = (forceDetachPipes: boolean): void => {
      if (record.exitDrained) return;
      record.exitDrained = true;
      if (record.postExitDrainTimer) {
        clearTimeout(record.postExitDrainTimer);
        record.postExitDrainTimer = null;
      }
      if (forceDetachPipes) {
        destroyChildStreams(record.child);
        try {
          record.child.unref();
        } catch {
          // Ignore if already exited.
        }
      }
      record.resolveDrain();
    };

    const maybeFinishDrain = (): void => {
      if (
        record.exited &&
        (record.childClosed || (record.stdoutClosed && record.stderrClosed))
      ) {
        finishDrain(false);
      }
    };

    params.child.stdin?.on("error", () => {
      record.stdinClosed = true;
    });
    params.child.stdin?.on("close", () => {
      record.stdinClosed = true;
    });

    const onChunk = (chunk: Buffer | string): void => {
      if (record.revoked || record.exitDrained) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      record.buffer.append(buf);
    };

    params.child.stdout?.on("data", onChunk);
    params.child.stderr?.on("data", onChunk);

    const markStdoutClosed = (): void => {
      record.stdoutClosed = true;
      maybeFinishDrain();
    };
    const markStderrClosed = (): void => {
      record.stderrClosed = true;
      maybeFinishDrain();
    };

    params.child.stdout?.once("end", markStdoutClosed);
    params.child.stdout?.once("close", markStdoutClosed);
    params.child.stderr?.once("end", markStderrClosed);
    params.child.stderr?.once("close", markStderrClosed);

    params.child.once("exit", (code, signal) => {
      record.exited = true;
      record.exitedAt = record.exitedAt ?? this.now();
      record.exitCode = code;
      record.signalName = signal;
      record.stdinClosed = true;
      record.resolveExit();

      if (record.childClosed || (record.stdoutClosed && record.stderrClosed)) {
        finishDrain(false);
      } else if (!record.exitDrained && !record.postExitDrainTimer) {
        record.postExitDrainTimer = setTimeout(() => {
          record.postExitDrainTimer = null;
          finishDrain(true);
        }, this.postExitDrainMs);
        record.postExitDrainTimer.unref?.();
      }
    });

    params.child.once("close", () => {
      record.childClosed = true;
      record.stdoutClosed = true;
      record.stderrClosed = true;
      maybeFinishDrain();
    });

    return record;
  }

  private attachBackgroundLifecycle(record: LiveSessionRecord): void {
    this.armBackgroundMortalityTimer(record);

    void record.drainPromise.then(() => {
      if (record.mortalityTimer) {
        clearTimeout(record.mortalityTimer);
        record.mortalityTimer = null;
      }
      if (record.revoked || record.notified || record.state !== "running") {
        return;
      }
      // If a continueSession call is actively awaiting this exit, it will collect directly.
      if (record.activeContinuation || record.activeWaiter) {
        return;
      }
      record.state = "exited_uncollected";
      this.enforceUncollectedCap(record.branchId, this.onAutoSpill);
    });
  }

  private armBackgroundMortalityTimer(record: LiveSessionRecord): void {
    if (record.mortalityTimer) {
      clearTimeout(record.mortalityTimer);
      record.mortalityTimer = null;
    }
    if (!Number.isFinite(record.mortalityAt) || record.exited || record.revoked) {
      return;
    }
    const delayMs = Math.max(1, record.mortalityAt - this.now());
    record.mortalityTimer = setTimeout(() => {
      record.mortalityTimer = null;
      if (record.exited || record.revoked || record.state !== "running") {
        return;
      }
      // If a continueSession waiter is active, its own mortality timer handles termination.
      if (record.activeContinuation || record.activeWaiter) {
        return;
      }
      record.timedOut = true;
      record.terminatedByUs = true;
      void this.terminateRecordProcessGroup(record, this.defaultTerminateGraceMs);
    }, delayMs);
    record.mortalityTimer.unref?.();
  }

  private terminateRecordProcessGroup(
    record: LiveSessionRecord,
    graceMs: number,
  ): Promise<void> {
    if (record.terminationPromise) {
      return record.terminationPromise;
    }

    const pgid = record.pid;
    const usePgid =
      record.detached && pgid != null && pgid > 0 && process.platform !== "win32";

    const run = async (): Promise<void> => {
      if (record.exited && (!usePgid || !isProcessGroupAlive(pgid))) {
        return;
      }

      signalProcessGroup(record.child, record.detached, "SIGTERM");

      const deadline = Date.now() + Math.max(10, graceMs);
      let escalated = false;

      // Wait until both leader exited AND process group has no remaining members, or grace expires.
      await new Promise<void>((resolve) => {
        let done = false;
        let pollTimer: ReturnType<typeof setInterval> | null = null;
        let graceTimer: ReturnType<typeof setTimeout> | null = null;

        const finish = (): void => {
          if (done) return;
          done = true;
          if (pollTimer) clearInterval(pollTimer);
          if (graceTimer) clearTimeout(graceTimer);
          resolve();
        };

        const checkGone = (): boolean => {
          if (!record.exited) return false;
          if (usePgid && isProcessGroupAlive(pgid)) return false;
          return true;
        };

        if (checkGone()) {
          finish();
          return;
        }

        void record.exitPromise.then(() => {
          if (checkGone()) {
            finish();
            return;
          }
          // Leader exited, but grandchild in -pgid is still alive; poll briefly until grace expires.
          if (!done && !pollTimer) {
            pollTimer = setInterval(() => {
              if (checkGone() || Date.now() >= deadline) {
                finish();
              }
            }, 20);
            pollTimer.unref?.();
          }
        });

        graceTimer = setTimeout(() => {
          escalated = true;
          finish();
        }, Math.max(10, graceMs));
        graceTimer.unref?.();
      });

      if (escalated || !record.exited || (usePgid && isProcessGroupAlive(pgid))) {
        signalProcessGroup(record.child, record.detached, "SIGKILL");
        // Wait briefly for kernel reap after SIGKILL.
        await new Promise<void>((resolve) => {
          if (record.exited && (!usePgid || !isProcessGroupAlive(pgid))) {
            resolve();
            return;
          }
          let finished = false;
          const finish = (): void => {
            if (finished) return;
            finished = true;
            clearTimeout(safetyTimer);
            if (poll) clearInterval(poll);
            resolve();
          };
          const safetyTimer = setTimeout(finish, 500);
          safetyTimer.unref?.();
          const poll = setInterval(() => {
            if (record.exited && (!usePgid || !isProcessGroupAlive(pgid))) {
              finish();
            }
          }, 15);
          poll.unref?.();
          void record.exitPromise.then(() => {
            if (!usePgid || !isProcessGroupAlive(pgid)) {
              finish();
            }
          });
        });
      }
    };

    record.terminationPromise = run();
    return record.terminationPromise;
  }

  private collectExitedRecord(
    record: LiveSessionRecord,
    maxOutputBytes?: number,
  ): ContinueSessionExitedResult | ContinueSessionTerminatedResult {
    if (record.terminatedByUs || record.timedOut || record.aborted || record.revoked) {
      return this.collectTerminatedRecord(record, maxOutputBytes);
    }
    const slice = record.buffer.consumeUnread(maxOutputBytes, true);
    const durationMs = Math.max(0, (record.exitedAt ?? this.now()) - record.startedAt);
    record.notified = true;
    record.state = "collected";
    this.clearRecordTimers(record);
    this.scheduleRetiredCleanup(record);

    return {
      status: "exited",
      sessionId: record.sessionId,
      exitCode: record.exitCode,
      signalName: record.signalName,
      timedOut: false,
      revoked: false,
      aborted: false,
      output: slice.text,
      truncated: slice.truncated,
      totalBytes: record.buffer.getTotalBytes(),
      deltaBytes: slice.deltaBytes,
      droppedBytes: slice.droppedBytes,
      durationMs,
    };
  }

  private collectTerminatedRecord(
    record: LiveSessionRecord,
    maxOutputBytes?: number,
  ): ContinueSessionTerminatedResult {
    if (record.revoked) {
      return this.collectRevokedRecord(record);
    }
    const slice = record.buffer.consumeUnread(maxOutputBytes, true);
    const durationMs = Math.max(0, (record.exitedAt ?? this.now()) - record.startedAt);
    record.notified = true;
    record.state = "terminated";
    this.clearRecordTimers(record);
    this.scheduleRetiredCleanup(record);

    return {
      status: "terminated",
      sessionId: record.sessionId,
      exitCode: record.exitCode,
      signalName: record.signalName,
      timedOut: record.timedOut,
      revoked: false,
      aborted: record.aborted,
      output: slice.text,
      truncated: slice.truncated,
      totalBytes: record.buffer.getTotalBytes(),
      deltaBytes: slice.deltaBytes,
      droppedBytes: slice.droppedBytes,
      durationMs,
    };
  }

  private collectRevokedRecord(
    record: LiveSessionRecord,
  ): ContinueSessionTerminatedResult {
    const durationMs = Math.max(0, (record.exitedAt ?? this.now()) - record.startedAt);
    record.buffer.clearUnread();
    record.notified = true;
    record.state = "terminated";
    this.clearRecordTimers(record);
    this.scheduleRetiredCleanup(record);

    return {
      status: "terminated",
      sessionId: record.sessionId,
      exitCode: null,
      signalName: "SIGKILL",
      timedOut: false,
      revoked: true,
      aborted: false,
      output: "",
      truncated: false,
      totalBytes: record.buffer.getTotalBytes(),
      deltaBytes: 0,
      droppedBytes: 0,
      durationMs,
    };
  }

  private enforceUncollectedCap(
    branchId: string,
    spillUnread?: UnreadSpillCallback,
  ): void {
    const uncollected = this.getUncollectedSessions(branchId);
    if (uncollected.length <= this.maxUncollectedPerBranch) return;

    // Prefer retiring oldest already-notified sessions first, then oldest unnotified.
    const sorted = [...uncollected].sort((a, b) => {
      if (a.notified !== b.notified) return a.notified ? -1 : 1;
      return (a.exitedAt ?? a.startedAt) - (b.exitedAt ?? b.startedAt);
    });

    let excess = sorted.length - this.maxUncollectedPerBranch;
    for (const record of sorted) {
      if (excess <= 0) break;
      excess--;

      const unreadBytes = record.buffer.getUnreadBytes();
      let artifactId = record.spilledArtifactId;
      if (unreadBytes > 0 && artifactId === null && spillUnread) {
        const unreadText = record.buffer.peekUnread(undefined, true).text;
        const spilled = spillUnread(record.sessionId, unreadText);
        if (spilled) {
          artifactId = spilled.artifactId;
          record.spilledArtifactId = artifactId;
        }
      }

      if (!record.notified) {
        const base = this.formatExitSummary(record);
        const notice =
          unreadBytes === 0
            ? `[${base}]`
            : artifactId !== null
              ? `[${base}; unread output -> artifact:${artifactId}]`
              : `[${base}; ${unreadBytes}B unread]`;
        this.enqueuePendingNotice(record, notice);
      }

      this.retireAndDeleteRecord(record);
    }
  }

  private enqueuePendingNotice(record: LiveSessionRecord, notice: string): void {
    this.pendingNotices.push({
      sessionId: record.sessionId,
      identityId: record.identityId,
      surfaceId: record.surfaceId,
      branchId: record.branchId,
      executionGeneration: record.executionGeneration,
      command: record.command,
      stdinMode: record.effectiveStdinMode,
      notice,
    });
    // Bound pending notice queue per branch so runaway exits never grow unbounded.
    let count = 0;
    for (const item of this.pendingNotices) {
      if (item.branchId === record.branchId) count++;
    }
    while (count > MAX_PENDING_NOTICES_PER_BRANCH) {
      const idx = this.pendingNotices.findIndex((item) => item.branchId === record.branchId);
      if (idx < 0) break;
      this.pendingNotices.splice(idx, 1);
      count--;
    }
  }

  private formatExitSummary(record: LiveSessionRecord): string {
    const codeOrSig =
      record.exitCode !== null
        ? String(record.exitCode)
        : record.signalName !== null
          ? record.signalName
          : "unknown";
    const sec = Math.max(
      0,
      ((record.exitedAt ?? this.now()) - record.startedAt) / 1000,
    ).toFixed(1);
    return `session ${record.sessionId} exited ${codeOrSig} (${sec}s)`;
  }

  private getRunningSessionIds(branchId: string): string[] {
    const ids: string[] = [];
    for (const record of this.sessions.values()) {
      if (record.branchId === branchId && record.state === "running") {
        ids.push(record.sessionId);
      }
    }
    return ids;
  }

  private getUncollectedSessions(
    branchId: string,
    executionGeneration?: number,
  ): LiveSessionRecord[] {
    const list: LiveSessionRecord[] = [];
    for (const record of this.sessions.values()) {
      if (record.branchId !== branchId) continue;
      if (record.state !== "exited_uncollected") continue;
      if (
        executionGeneration !== undefined &&
        record.executionGeneration !== executionGeneration
      ) {
        continue;
      }
      list.push(record);
    }
    list.sort((a, b) => (a.exitedAt ?? a.startedAt) - (b.exitedAt ?? b.startedAt));
    return list;
  }

  private snapshotOf(record: LiveSessionRecord): ShellSessionAuthSnapshot {
    return {
      sessionId: record.sessionId,
      identityId: record.identityId,
      surfaceId: record.surfaceId,
      branchId: record.branchId,
      executionGeneration: record.executionGeneration,
      command: record.command,
      stdinMode: record.effectiveStdinMode,
    };
  }

  private assertOwnership(
    snap: ShellSessionAuthSnapshot,
    caller: {
      identityId: string;
      surfaceId: string;
      branchId: string;
      executionGeneration: number;
    },
  ): void {
    if (
      snap.identityId !== caller.identityId ||
      snap.surfaceId !== caller.surfaceId ||
      snap.branchId !== caller.branchId ||
      snap.executionGeneration !== caller.executionGeneration
    ) {
      throw new ShellSessionError(
        "SESSION_AUTH_MISMATCH",
        `Shell session ${snap.sessionId} is not accessible from the requested execution context.`,
      );
    }
  }

  private clearRecordTimers(record: LiveSessionRecord): void {
    if (record.mortalityTimer) {
      clearTimeout(record.mortalityTimer);
      record.mortalityTimer = null;
    }
    if (record.cleanupTimer) {
      clearTimeout(record.cleanupTimer);
      record.cleanupTimer = null;
    }
    if (record.postExitDrainTimer) {
      clearTimeout(record.postExitDrainTimer);
      record.postExitDrainTimer = null;
    }
  }

  private retireAndDeleteRecord(record: LiveSessionRecord): void {
    this.clearRecordTimers(record);
    record.buffer.clearUnread();
    destroyChildStreams(record.child);
    record.state = "collected";
    this.sessions.delete(record.sessionId);
  }

  private scheduleRetiredCleanup(record: LiveSessionRecord): void {
    if (record.cleanupTimer) {
      clearTimeout(record.cleanupTimer);
      record.cleanupTimer = null;
    }
    if (this.retiredCleanupDelayMs === 0) {
      record.buffer.clearUnread();
      destroyChildStreams(record.child);
      this.sessions.delete(record.sessionId);
      return;
    }
    record.cleanupTimer = setTimeout(() => {
      record.cleanupTimer = null;
      record.buffer.clearUnread();
      destroyChildStreams(record.child);
      this.sessions.delete(record.sessionId);
    }, this.retiredCleanupDelayMs);
    record.cleanupTimer.unref?.();
  }
}

export function createProcessManager(
  options?: ProcessManagerOptions,
): ProcessManager {
  return new ProcessManager(options);
}
