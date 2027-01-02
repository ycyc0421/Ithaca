import { isUtf8 } from "node:buffer";
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  branchSecrecy,
  canonicalAudienceId,
  compactionUntrustedTokens,
  eligibleCard,
  eventForSurface,
  hasRevokedCardPath,
  matchesAudience,
  matchesWorkspace,
  recentMemoryWindow,
  scanUncompactedUserConstraints,
  sharesInbox,
  verifyAutoFactClaim,
  type RecallView,
} from "../policy/index.ts";
import { isContextOverflow } from "../model/pi-ai-driver.ts";
import { discoverSkills } from "./skills.ts";
import type { AssistantMessage, ImageContent, JsonObject, Message, ToolCall } from "@earendil-works/pi-ai";
import { estimateTokens, estimateWireTokens, newId, sha256Hex } from "../contracts/ids.ts";
import type { ForkPromptLocation, ForkPromptVariant, ForkSurface, ProposalJoinMode, WorkWorkspaceMode } from "../config/config.ts";
import type { BranchControlAction, BranchControlAuthSnapshot, BwrapMode, ReasoningEffort, UnattendedExitPolicy } from "../contracts/types.ts";
import { allowsCommand, allowsPath, hasStaleShellAccess, intersectCapability, isPathRevoked } from "../policy/capabilities.ts";
import { ProcessManager } from "../runtime/process-manager.ts";
import {
  BudgetExceededError,
  IthacaError,
  PolicyDeniedError,
  RequestConflictError,
  StaleEpochError,
  type AutoFactInput,
  type InspectResult,
  type IthacaHarness,
  type IthacaStore,
  type ModelCallInput,
  type ModelDriver,
  type PatchApplicator,
  type PolicyEngine,
  type Projector,
  type SplitForegroundInput,
  type SplitForegroundResult,
  type SubmitUserMessageInput,
  type ToolExecutionResult,
  type ToolRegistry,
  type ToolRuntimeContext,
  type WorkspaceView,
} from "../contracts/interfaces.ts";
import type {
  AnchorRecord,
  BranchProjectionInput,
  BranchRecord,
  BranchRole,
  BudgetLimits,
  BudgetUsage,
  Capability,
  CheckpointEventPayload,
  EventRecord,
  ForkContextPayload,
  IdentityConfig,
  IdentityRecord,
  InboxDeliveryKind,
  InboxItemRecord,
  JoinRequest,
  MemoryCardRecord,
  ModelRef,
  ProjectedModelRequest,
  ProposalCardDraft,
  ProposalItem,
  ProposalPatchDraft,
  ProposalRecord,
  ReceiptRecord,
  ScopeTag,
  ToolInvocationRecord,
  TrapDecision,
  WorkspaceMode,
  WorkspaceOverlayMap,
} from "../contracts/types.ts";
import {
  allocateWorktree, createWorkspaceView, diffPreview, harvestWorktree, materializeWorktree, removeResolvedPatches,
  removeWorktree, removeWorktreeDirectory, selectWorktreeBaseDir, workspaceDeny,
  materializeIsolatedWorktree, harvestIsolatedWorktree, captureWorkspaceFingerprint, detectWorkspaceEscape,
  probeBwrapSupport, buildBwrapWrap, isIsolatedWorktree, LARGE_FILE_THRESHOLD_BYTES, reapIsolatedWorktreeProcesses,
  type WorktreeBackendManifest, workspaceReadDeny,
} from "../workspace/index.ts";
import {
  buildCompactInstruction,
  eventTokenCost,
  extractJsonObject,
  parseCompactionOutput,
  selectSafeCompactionCut,
  type SafeCompactionCut,
} from "./compaction.ts";
import { forkPromptGuidance } from "../tools/fork.ts";
import {
  normalizeDeliverPaths,
  normalizeFileToolArgs,
  normalizeScopePathsForWorkspace,
  stripNullOptionalToolArgs,
} from "./tool-args.ts";

type UserMessageInput = Parameters<IthacaHarness["submitUserMessage"]>[0];
type Submission = ReturnType<IthacaHarness["submitUserMessage"]>;
type CompactionMode = "async" | "sync_soft_limit" | "sync_hard_limit" | "manual";

export type HarnessEvent =
  | { type: "user_message"; surfaceId: string; branchId: string; eventId: string; text: string; clientMessageId: string | null; createdAt: number }
  | { type: "memory_updated"; action: "remembered" | "updated" | "forgotten"; surfaceId: string; cardId: string; title: string }
  | { type: "branch_status"; branchId: string; role: BranchRole; runStatus: string; goal: string | null }
  | { type: "tool_started"; branchId: string; toolName: string; invocationId: string }
  | { type: "tool_completed"; branchId: string; toolName: string; invocationId: string; isError: boolean; artifactRefs: string[] }
  | { type: "branch_forked"; branchId: string; parentBranchId: string | null; role: BranchRole; goal: string | null }
  | { type: "foreground_split"; surfaceId: string; workerBranchId: string; newForegroundBranchId: string }
  | { type: "assistant_stream"; branchId: string; kind: "reset" | "text_delta" | "thinking_delta" | "toolcall_start"; delta?: string; toolName?: string; isForeground: boolean }
  | { type: "assistant_message"; branchId: string; eventId: string; text: string; isForeground: boolean }
  | { type: "model_usage"; at: number; startedAt?: number; stopReason: AssistantMessage["stopReason"]; branchId: string; role: BranchRole; prefixDigest: string; inputTokens: number; outputTokens: number; reasoningTokens?: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd?: number }
  | { type: "turn_interrupted"; branchId: string; reason: string }
  | { type: "proposal_created"; surfaceId: string; proposalId: string; branchId: string; summary: string; itemCount: number; autoJoin: boolean }
  | { type: "proposal_held"; surfaceId: string; proposalId: string; reason: string }
  | { type: "receipt_applied"; surfaceId: string; receiptId: string; proposalId: string; automatic: boolean; acceptedCount: number; rejectedCount: number }
  | { type: "compaction_started"; branchId: string; tokenEstimate: number; softLimitTokens: number; mode: CompactionMode }
  | { type: "compaction_discarded"; branchId: string; reason: string }
  | { type: "checkpoint_committed"; branchId: string; eventId: string; epochNo: number; summary: string; keptEvents: number }
  | { type: "branch_error"; branchId: string; message: string };

export type HarnessEventListener = (event: HarnessEvent) => void;

export interface ForkTraceTelemetry {
  branchId: string;
  role: BranchRole;
  goal: string | null;
  contextInheritance: {
    contextMode: "inherit" | "fresh";
    canSharePrefix: boolean;
    firstCallInputTokens: number;
    firstCallCacheReadTokens: number;
    firstCallCacheWriteTokens: number;
    firstCallUncachedInputTokens: number;
  };
  workspacePrep: {
    workspaceMode: WorkspaceMode;
    backend: string;
    bwrapRemapped: boolean;
    materializeDurationMs: number;
    copiedFiles: number;
    copiedBytes: number;
    harvestDurationMs: number;
    escapeDetected: boolean;
    escapedPaths: string[];
  };
  childInference: {
    modelCalls: number;
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    lifecycleStatus: string;
    runStatus: string;
  };
  parentWait: {
    origin: "model_voluntary" | "harness_triggered";
    requestedMode: "foreground" | "background";
    effectiveMode: "foreground" | "background";
    requestedAt: number | null;
    queuedAt: number | null;
    startedAt: number | null;
    completedAt: number | null;
    deliveredAt: number | null;
    consumedAt: number | null;
    parentBlockedMs: number;
    parentChildOverlapMs: number;
    preForkParentCalls: number;
    preForkParentReasoningTokens: number;
    goalChars: number;
  };
  publication: {
    deliverPaths: string[] | null;
    reportChars: number;
    proposalId: string | null;
    patchDraftCount: number;
    acceptedPatchCount: number;
    joinStatus: string | null;
  };
}

export interface HarnessHooks {
  beforeTurn?: (branch: BranchRecord) => void | Promise<void>;
  beforeTool?: (input: {
    branch: BranchRecord;
    toolName: string;
    arguments: JsonObject;
  }) => TrapDecision | Promise<TrapDecision>;
  beforeFork?: (input: {
    anchor: AnchorRecord;
    role: BranchRole;
    goal: string;
  }) => { allow: true } | { allow: false; reason: string };
}

export interface HarnessOptions {
  identityId: string;
  workspaceRoot: string | null;
  deskConfig?: Partial<IdentityConfig>;
  deskCapabilities?: Capability[];
  capabilitiesForWorkspace?: (root: string) => Capability[];
  homeDir?: string;
  store: IthacaStore;
  policy: PolicyEngine;
  projector: Projector;
  tools: ToolRegistry;
  model: ModelDriver;
  hooks?: HarnessHooks;
  proposalJoinMode?: ProposalJoinMode;
  workWorkspaceMode?: WorkWorkspaceMode;
  shellSurface?: "s1" | "s2" | "s3";
  forkSurface?: ForkSurface;
  defaultYieldMs?: number;
  branchWaitYieldMs?: number;
  enableScratch?: boolean;
  bwrapMode?: BwrapMode;
  unattendedExitPolicy?: UnattendedExitPolicy;
  forkPromptVariant?: ForkPromptVariant;
  forkPromptLocation?: ForkPromptLocation;
  /** Current CLI limits may be tighter than the persisted identity's defaults. */
  runBudgetLimit?: BudgetLimits;
  /** Automatically run background forks and package their final reply + staged patches into a Proposal (no extra LLM turn). */
  autoProposeBackground?: boolean;
  /** Opt-in: run an extra Suffix-Only LLM distill pass after background work finishes. */
  autoDistillBackground?: boolean;
  /** Compact at closed tool boundaries and optionally while idle. */
  autoCompactBackground?: boolean;
  autoCompactOnIdle?: boolean;
}

interface SyncCompactionOptions {
  keepRecentEvents?: number;
  coveredThroughEventId?: string;
  major?: boolean;
  mode?: Exclude<CompactionMode, "async">;
  emergencyOverflow?: boolean;
  signal?: AbortSignal;
}

interface CompactionPlan {
  snapshot: BranchProjectionInput;
  before: ProjectedModelRequest;
  inputHeadEventId: string;
  cut: SafeCompactionCut;
  previous?: CheckpointEventPayload;
  major: boolean;
}

interface PreparedCompaction {
  major: boolean;
  autoFacts: AutoFactInput[];
  branchId: string;
  role: BranchRole;
  surfaceId: string;
  payload: CheckpointEventPayload;
  secrecy: ScopeTag[];
  audience: ScopeTag[];
  expectedPolicyVersion: number;
  keptEvents: number;
}

interface V2ChildProgress {
  startedAt: number;
  turnsCompleted: number;
  modifiedFiles: Set<string>;
  lastToolSummary: string | null;
  consecutiveToolErrors: number;
}

interface V2ChildOutcome {
  branchId: string;
  parentBranchId: string | null;
  status: "completed" | "revoked" | "failed";
  turns: number;
  elapsedMs: number;
  summary: string;
  proposalId: string | null;
  stagedPaths: string[];
  diffArtifactId?: string;
  traceArtifactId?: string;
  secrecy: ScopeTag[];
}

const STREAM_TEXT_RING_MAX_CHARS = 16_384;

function defaultBudgetForChild(parent: BudgetLimits, override?: Partial<BudgetLimits>): BudgetLimits {
  const clamp = (p: number, req?: number) => (req === undefined ? p : Math.min(p, req));
  const deadline =
    parent.deadlineAt != null && override?.deadlineAt != null
      ? Math.min(parent.deadlineAt, override.deadlineAt)
      : (override?.deadlineAt ?? parent.deadlineAt ?? null);
  return {
    maxTokens: clamp(parent.maxTokens, override?.maxTokens),
    maxTurns: clamp(parent.maxTurns, override?.maxTurns),
    maxDepth: Math.max(0, clamp(parent.maxDepth - 1, override?.maxDepth)),
    deadlineAt: deadline,
  };
}

function extractAssistantText(message: AssistantMessage): string {
  return message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();
}

class ModelAbortedError extends Error {}

function conciseSummary(text: string, limit = 160): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= limit ? line : line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
}

interface IsolatedForkGroupEntry {
  branchId: string;
  proposal: ProposalRecord | null;
  patchPaths: string[];
}

interface IsolatedForkGroupResult {
  contending: boolean;
  stagedDiffArtifactId?: string;
}

const activeScratchDirs = new Set<string>();

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

class IsolatedForkGroup {
  private readonly registrations: Array<{ invocationId: string; entry: IsolatedForkGroupEntry }> = [];
  private readonly results = new Map<string, IsolatedForkGroupResult>();
  private readonly ready = Promise.withResolvers<void>();
  private readonly registered = new Set<string>();
  private readonly expected: number;
  private readonly createStagedDiff: (entry: IsolatedForkGroupEntry) => string | undefined;
  private readonly signal?: AbortSignal;
  private readonly onAbort?: () => void;
  private settled = false;

  constructor(
    expected: number,
    createStagedDiff: (entry: IsolatedForkGroupEntry) => string | undefined,
    signal?: AbortSignal,
  ) {
    this.expected = expected;
    this.createStagedDiff = createStagedDiff;
    this.signal = signal;
    if (signal) {
      if (signal.aborted) {
        this.settled = true;
        this.ready.resolve();
      } else {
        this.onAbort = () => {
          if (this.settled) return;
          this.settled = true;
          this.ready.resolve();
        };
        signal.addEventListener("abort", this.onAbort, { once: true });
      }
    }
  }

  async register(invocationId: string, entry: IsolatedForkGroupEntry): Promise<IsolatedForkGroupResult> {
    if (this.registered.has(invocationId)) {
      await this.ready.promise;
      return this.results.get(invocationId) ?? { contending: false };
    }
    this.registered.add(invocationId);
    this.registrations.push({ invocationId, entry });
    if (!this.settled && this.registrations.length === this.expected) {
      const owners = new Map<string, Set<string>>();
      for (const { entry: sibling } of this.registrations) {
        for (const path of sibling.patchPaths) {
          const pathOwners = owners.get(path) ?? new Set<string>();
          pathOwners.add(sibling.branchId);
          owners.set(path, pathOwners);
        }
      }
      const contending = new Set([...owners.values()].filter(pathOwners => pathOwners.size > 1).flatMap(pathOwners => [...pathOwners]));
      for (const { invocationId: registeredId, entry: sibling } of this.registrations) {
        const conflicts = contending.has(sibling.branchId);
        this.results.set(registeredId, {
          contending: conflicts,
          ...(conflicts ? { stagedDiffArtifactId: this.createStagedDiff(sibling) } : {}),
        });
      }
      this.settled = true;
      if (this.signal && this.onAbort) this.signal.removeEventListener("abort", this.onAbort);
      this.ready.resolve();
    }
    await this.ready.promise;
    return this.results.get(invocationId) ?? { contending: false };
  }

  get completedEntries(): IsolatedForkGroupEntry[] {
    return this.registrations.map(item => item.entry);
  }
}

class TurnBranchWaitGroup {
  readonly awaitedBranchIds: ReadonlySet<string>;
  private deadlineAt: number;
  private readonly listeners = new Set<() => void>();
  private tightened = false;

  constructor(awaitedBranchIds: Iterable<string>, yieldMs: number) {
    this.awaitedBranchIds = new Set(awaitedBranchIds);
    this.deadlineAt = Date.now() + yieldMs;
  }

  getDeadlineAt(): number {
    return this.deadlineAt;
  }

  signalReady(coalesceMs: number): void {
    if (this.tightened) return;
    this.tightened = true;
    const nextDeadline = Date.now() + coalesceMs;
    if (nextDeadline < this.deadlineAt) {
      this.deadlineAt = nextDeadline;
      for (const listener of [...this.listeners]) {
        listener();
      }
    }
  }

  onDeadlineTightened(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export class DefaultIthacaHarness implements IthacaHarness {
  readonly store: IthacaStore;
  readonly policy: PolicyEngine;
  readonly projector: Projector;

  private readonly identityId: string;
  private readonly workspaceRoot: string | null;
  private readonly deskConfig?: Partial<IdentityConfig>;
  private readonly deskCapabilities?: Capability[];
  private readonly capabilitiesForWorkspace?: HarnessOptions["capabilitiesForWorkspace"];
  private readonly submissions = new Map<string, Submission>();
  private readonly homeDir?: string;
  private readonly tools: ToolRegistry;
  private readonly model: ModelDriver;
  private readonly hooks: HarnessHooks;
  private readonly runBudgetLimit?: BudgetLimits;
  private readonly runBaselines = new Map<string, BudgetUsage>();
  private readonly localReservations = new Map<string, number>();
  // The persisted overlay and anchor snapshots belong to the branch's original workspace.
  private readonly sessionOverlays = new Map<string, WorkspaceOverlayMap>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly splitAnchors = new Map<string, string>();
  private readonly preCallAnchors = new Map<string, string>();
  private readonly foregroundForks = new Set<string>();
  private readonly autoJoinHeldBranches = new Set<string>();
  private readonly measurements = new Map<string, {
    lastActualInputTokens: number;
    lastMeasuredHeadEventId: string;
    lastMeasuredCheckpointEventId: string | null;
    outputTokens: number;
  }>();
  private readonly lastPrefixDigest = new Map<string, string>();
  private readonly activeBackgroundTasks = new Map<string, Promise<void>>();
  private readonly suffixControllers = new Map<string, { kind: "distill" | "compact"; controller: AbortController }>();
  private readonly activeCompactions = new Map<string, Promise<void>>();
  private readonly compactionAbortControllers = new Map<string, AbortController>();
  private readonly pendingCompactions = new Map<string, PreparedCompaction>();
  private readonly listeners = new Set<HarnessEventListener>();
  readonly workWorkspaceMode: WorkWorkspaceMode;
  private proposalJoinMode: ProposalJoinMode;
  private readonly autoProposeBackground: boolean;
  private readonly autoDistillBackground: boolean;
  private readonly autoCompactBackground: boolean;
  private readonly autoCompactOnIdle: boolean;
  private readonly processManager: ProcessManager;
  private readonly shellSurface: "s1" | "s2" | "s3";
  private readonly forkSurface: ForkSurface;
  private readonly defaultYieldMs: number;
  private readonly branchWaitYieldMs: number;
  private readonly enableScratch: boolean;
  private readonly bwrapMode: BwrapMode;
  private readonly unattendedExitPolicy: UnattendedExitPolicy;
  private readonly forkPromptVariant: ForkPromptVariant;
  private readonly forkPromptLocation: ForkPromptLocation;
  private readonly scratchLeases = new Map<string, { leaseId: string; branch: BranchRecord; manifest: WorktreeBackendManifest }>();
  private readonly workspaceTelemetry = new Map<string, {
    materializeDurationMs: number; copiedFiles: number; copiedBytes: number; harvestDurationMs: number;
    escapeDetected: boolean; escapedPaths: string[];
  }>();
  private readonly workspaceEscapeBaselines = new Map<string, { before: ReturnType<typeof captureWorkspaceFingerprint>; deny: string[] }>();
  private readonly forkTraces = new Map<string, ForkTraceTelemetry>();
  private readonly recordedFirstChildCall = new Set<string>();
  private readonly modelUsageHistory = new Map<string, Array<{ at: number; reasoningTokens: number }>>();
  private readonly pendingForkConsumption = new Map<string, string[]>();
  private readonly shellStats = { totalBashCalls: 0, yieldedSessions: 0, continuations: 0, reapedSessions: 0, revokedSessions: 0 };
  private readonly yieldedSessionIds = new Set<string>();
  private readonly v2ManagedChildren = new Set<string>();
  private readonly v2InitialOverlays = new Map<string, WorkspaceOverlayMap>();
  private readonly v2ChildProgress = new Map<string, V2ChildProgress>();
  private readonly v2ChildOutcomes = new Map<string, V2ChildOutcome>();
  private readonly v2DeliveredTerminals = new Set<string>();
  private readonly v2AnomalyNotified = new Set<string>();
  private readonly v2WaitListeners = new Set<(parentBranchId: string) => void>();
  private readonly childRunRawPromises = new Map<string, Promise<EventRecord | null>>();
  private readonly branchFinalizers = new Map<string, Promise<V2ChildOutcome>>();
  private readonly streamTextBuffers = new Map<string, string>();
  private readonly compactionCooldowns = new Map<string, {
    consecutiveFailures: number;
    remainingTurns: number;
    retryAtTailTokens: number;
  }>();

  constructor(options: HarnessOptions) {
    this.identityId = options.identityId;
    this.workspaceRoot = options.workspaceRoot === null ? null : resolve(options.workspaceRoot);
    this.deskConfig = options.deskConfig && { ...options.deskConfig };
    this.deskCapabilities = options.deskCapabilities;
    this.capabilitiesForWorkspace = options.capabilitiesForWorkspace;
    this.homeDir = options.homeDir ?? process.env.ITHACA_HOME;
    this.store = options.store;
    this.policy = options.policy;
    this.projector = options.projector;
    this.tools = options.tools;
    this.model = options.model;
    this.hooks = options.hooks ?? {};
    this.workWorkspaceMode = options.workWorkspaceMode ?? "virtual_overlay";
    this.proposalJoinMode = options.proposalJoinMode ?? "review";
    this.runBudgetLimit = options.runBudgetLimit;
    this.autoProposeBackground = options.autoProposeBackground ?? false;
    this.autoDistillBackground = options.autoDistillBackground ?? false;
    this.autoCompactBackground = options.autoCompactBackground ?? false;
    this.autoCompactOnIdle = options.autoCompactOnIdle ?? this.autoCompactBackground;
    this.shellSurface = options.shellSurface ?? "s1";
    this.forkSurface = options.forkSurface ?? "v1";
    this.defaultYieldMs = options.defaultYieldMs ?? 30_000;
    this.branchWaitYieldMs = Math.max(10, Math.floor(options.branchWaitYieldMs ?? 60_000));
    this.enableScratch = options.enableScratch ?? false;
    this.bwrapMode = options.bwrapMode ?? "off";
    this.unattendedExitPolicy = options.unattendedExitPolicy ?? "none";
    this.forkPromptVariant = options.forkPromptVariant ?? "a_baseline";
    this.forkPromptLocation = options.forkPromptLocation ?? "tool";
    this.processManager = new ProcessManager({ defaultYieldMs: this.defaultYieldMs });
  }

  getProposalJoinMode(): ProposalJoinMode {
    return this.proposalJoinMode;
  }

  getShellTrace() {
    return { shellSurface: this.shellSurface, defaultYieldMs: this.defaultYieldMs, ...this.shellStats };
  }

  getForkTrace(): ForkTraceTelemetry[] {
    return [...this.forkTraces.values()].map(trace => {
      const branch = this.store.getBranch(trace.branchId);
      return {
        ...trace,
        contextInheritance: { ...trace.contextInheritance },
        workspacePrep: {
          ...trace.workspacePrep,
          ...(this.workspaceTelemetry.get(trace.branchId) ?? {}),
          escapedPaths: [...(this.workspaceTelemetry.get(trace.branchId)?.escapedPaths ?? trace.workspacePrep.escapedPaths)],
        },
        childInference: {
          ...trace.childInference,
          lifecycleStatus: branch?.lifecycleStatus ?? trace.childInference.lifecycleStatus,
          runStatus: branch?.runStatus ?? trace.childInference.runStatus,
        },
        parentWait: { ...trace.parentWait },
        publication: { ...trace.publication, deliverPaths: trace.publication.deliverPaths ? [...trace.publication.deliverPaths] : null },
      };
    });
  }

  getWorkspaceTelemetry(branchId: string) {
    const telemetry = this.workspaceTelemetry.get(branchId);
    return telemetry ? { ...telemetry, escapedPaths: [...telemetry.escapedPaths] } : undefined;
  }

  setProposalJoinMode(mode: ProposalJoinMode): void {
    this.proposalJoinMode = mode;
  }

  onEvent(listener: HarnessEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never allow UI listeners to break harness state transitions.
      }
    }
  }

  private cancelBranchCompaction(branchId: string, reason: string): void {
    const ctrl = this.compactionAbortControllers.get(branchId);
    if (ctrl) {
      ctrl.abort(new Error(reason));
      this.compactionAbortControllers.delete(branchId);
    }
    if (this.pendingCompactions.delete(branchId)) {
      this.emit({ type: "compaction_discarded", branchId, reason });
    }
  }

  private worktreeOptions(branch: BranchRecord) {
    const identity = this.requireIdentity();
    const capabilities = this.policy.attenuateCapabilities(identity.defaultCapabilities, branch.capabilities, {
      role: branch.role, workspaceMode: branch.workspaceMode, revokedScopes: identity.revokedScopes,
    });
    return {
      branch, store: this.store, workspaceRoot: this.requireWorkspaceRoot(), capabilities,
      deny: workspaceDeny(identity, branch.capabilities),
      readDeny: workspaceReadDeny(identity, capabilities), identity,
    };
  }

  private effectiveDeadlineAt(branch: BranchRecord): number | null {
    const deadlines = [this.requireIdentity().budgetLimit.deadlineAt, branch.budgetLimit.deadlineAt, this.runBudgetLimit?.deadlineAt]
      .filter((value): value is number => value != null);
    return deadlines.length ? Math.min(...deadlines) : null;
  }

  private shellWorkspaceRoot(branch: BranchRecord, workspace?: "branch" | "scratch"): string {
    if (workspace !== "scratch") return this.workspaceRootFor(branch);
    if (!this.enableScratch) throw new PolicyDeniedError("Scratch workspaces are disabled");
    const existing = this.scratchLeases.get(branch.id);
    if (existing) return existing.branch.workspaceRef!;
    const workspaceRoot = this.requireWorkspaceRoot();
    const leaseId = `scratch-${process.pid}-${newId("br")}`;
    const scratchDir = allocateWorktree(workspaceRoot, leaseId, { ithacaHome: this.homeDir });
    activeScratchDirs.add(scratchDir);
    const scratchBranch: BranchRecord = {
      ...branch,
      id: branch.id,
      workspaceMode: "worktree_copy",
      workspaceRef: scratchDir,
      overlay: {},
    };
    const options = this.worktreeOptions(branch);
    let manifest: WorktreeBackendManifest;
    try {
      manifest = materializeIsolatedWorktree({
        ...options,
        branch: scratchBranch,
        sourceRoot: this.workspaceRootFor(branch),
        overlay: {},
        requestedMode: "worktree_copy",
        ...(isIsolatedWorktree(branch.workspaceMode) && this.store.getWorktreeManifest(branch.id)
          ? { parentManifest: this.store.getWorktreeManifest(branch.id) as WorktreeBackendManifest } : {}),
        deliverPaths: [],
      });
    } catch (error) {
      activeScratchDirs.delete(scratchDir);
      removeWorktreeDirectory(scratchDir, leaseId);
      throw error;
    }
    this.scratchLeases.set(branch.id, { leaseId, branch: scratchBranch, manifest });
    return scratchDir;
  }

  private notifyV2ParentWaiters(parentBranchId: string | null): void {
    if (!parentBranchId) return;
    for (const listener of [...this.v2WaitListeners]) {
      try {
        listener(parentBranchId);
      } catch {
        // Ignore waiter listener errors.
      }
    }
  }

  private isV2ModelChild(branch: BranchRecord): boolean {
    if (this.v2ManagedChildren.has(branch.id)) return true;
    if (branch.role !== "work" || !branch.parentBranchId) return false;
    const manifest = this.store.getWorktreeManifest(branch.id);
    if (manifest?.netChangesOnly) return true;
    if (!branch.headEventId) return false;
    const forkEvent = this.store.getAncestry(branch.headEventId).findLast(event => event.kind === "fork_context");
    return Boolean((forkEvent?.payload as ForkContextPayload | undefined)?.stagedMode);
  }

  private collectBranchSubtree(rootBranchId: string): BranchRecord[] {
    const all = this.store.listBranches(this.identityId);
    const childrenByParent = new Map<string, BranchRecord[]>();
    for (const item of all) {
      if (!item.parentBranchId) continue;
      const list = childrenByParent.get(item.parentBranchId) ?? [];
      list.push(item);
      childrenByParent.set(item.parentBranchId, list);
    }
    const ordered: BranchRecord[] = [];
    const visit = (id: string) => {
      for (const child of childrenByParent.get(id) ?? []) visit(child.id);
      const self = this.store.getBranch(id);
      if (self) ordered.push(self);
    };
    visit(rootBranchId);
    return ordered;
  }

  private workPatchesForV2Child(branch: BranchRecord): ProposalPatchDraft[] {
    if (!this.workspaceRoot || branch.workspaceMode === "direct" || !branch.capabilities.some(cap => cap.kind === "fs.write")) {
      return [];
    }
    if (isIsolatedWorktree(branch.workspaceMode)) {
      const manifest = this.store.getWorktreeManifest(branch.id);
      if (!branch.workspaceRef || !existsSync(branch.workspaceRef)) return [];
      if (!manifest) throw new RequestConflictError("Missing worktree manifest during salvage");
      const startedAt = Date.now();
      const patches = harvestIsolatedWorktree(
        { ...this.worktreeOptions(branch), netChangesOnly: true },
        manifest as WorktreeBackendManifest,
      );
      const telemetry = this.workspaceTelemetry.get(branch.id);
      if (telemetry) telemetry.harvestDurationMs += Date.now() - startedAt;
      return patches;
    }
    // virtual_overlay: compute net child edits relative to parent's fork-time overlay snapshot.
    const initialOverlay = this.v2InitialOverlays.get(branch.id) ??
      (branch.originAnchorId ? this.store.getAnchor(branch.originAnchorId)?.overlaySnapshot : undefined) ?? {};
    const liveOverlay = this.usesSessionOverlay(branch) ? (this.sessionOverlays.get(branch.id) ?? {}) : branch.overlay;
    const { capabilities, deny } = this.worktreeOptions(branch);
    const writeRoots = capabilities.flatMap(cap => cap.kind === "fs.write" ? cap.roots : []);
    const patches: ProposalPatchDraft[] = [];
    for (const [rel, entry] of Object.entries(liveOverlay)) {
      if (!allowsPath(rel, writeRoots, deny)) continue;
      const baseEntry = Object.hasOwn(initialOverlay, rel) ? initialOverlay[rel] : undefined;
      const forkSha = baseEntry
        ? (baseEntry.deleted ? null : (baseEntry.stagedArtifactId ? baseEntry.stagedSha256 : baseEntry.baseSha256))
        : entry.baseSha256;
      const forkExec = baseEntry
        ? (!baseEntry.deleted && (baseEntry.executable ?? baseEntry.baseExecutable ?? false))
        : (entry.baseExecutable ?? false);
      const childSha = entry.deleted ? null : (entry.stagedArtifactId ? entry.stagedSha256 : entry.baseSha256);
      const childExec = !entry.deleted && (entry.executable ?? entry.baseExecutable ?? false);
      if (!entry.deleted && !entry.stagedArtifactId) continue;
      if (childSha === forkSha && (childSha === null || childExec === forkExec)) continue;
      const operation = entry.deleted ? "delete" : (forkSha === null ? "create" : "modify");
      const baseText = !entry.binary && forkSha !== null
        ? (baseEntry?.stagedArtifactId ? this.store.readArtifactContent(baseEntry.stagedArtifactId)
          : entry.baseArtifactId ? this.store.readArtifactContent(entry.baseArtifactId) : null)
        : null;
      const targetText = entry.deleted || entry.binary || !entry.stagedArtifactId
        ? null
        : this.store.readArtifactContent(entry.stagedArtifactId);
      patches.push({
        relativePath: rel,
        operation,
        baseSha256: forkSha,
        targetSha256: childSha,
        stagedArtifactId: entry.deleted ? null : entry.stagedArtifactId,
        binary: entry.binary,
        ...(forkSha !== null ? { baseExecutable: forkExec } : {}),
        ...(entry.executable !== undefined ? { executable: entry.executable } : {}),
        diffPreview: entry.binary
          ? `binary ${operation} ${rel}`
          : forkSha && baseText === null
            ? `${operation} ${rel} (baseline ${forkSha})`
            : diffPreview(rel, baseText, targetText),
      });
    }
    return patches.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
  }

  private buildV2PatchDiff(child: BranchRecord, patches: ProposalPatchDraft[]): string {
    const maxFileBytes = 256 * 1024;
    let remaining = 1024 * 1024;
    const parent = child.parentBranchId ? this.requireBranch(child.parentBranchId) : child;
    const root = isIsolatedWorktree(parent.workspaceMode) ? parent.workspaceRef : this.workspaceRoot;
    const workspace = root ? createWorkspaceView({ mode: "direct", rootDir: root }) : null;
    const paths = patches.map(p => p.relativePath);
    const readable = new Set(this.filterVisiblePathsForBranch(child, paths));
    const parentReadable = new Set(this.filterVisiblePathsForBranch(parent, paths));
    const initial = this.v2InitialOverlays.get(child.id);
    const blocks: string[] = [];

    const artifactText = (id: string, path: string, expected: string) => {
      const artifact = this.store.getArtifact(id);
      if (!artifact || artifact.path !== path || artifact.sha256 !== expected || artifact.byteLength > maxFileBytes) return null;
      try {
        return this.readArtifact(child, id).content;
      } catch (error) {
        if (error instanceof PolicyDeniedError) return null;
        throw error;
      }
    };
    const baselineText = (patch: ProposalPatchDraft) => {
      const { relativePath: path, baseSha256 } = patch;
      if (!baseSha256) return null;
      const baseId = patch.inheritedArtifactId ?? initial?.[path]?.stagedArtifactId ?? child.overlay[path]?.baseArtifactId;
      if (baseId) return artifactText(baseId, path, baseSha256);
      // Never use a concurrent parent edit as the fork baseline.
      try {
        const bytes = workspace?.readPatchBase(path, maxFileBytes);
        if (bytes && sha256Hex(bytes) === baseSha256 && !bytes.includes(0) && isUtf8(bytes)) return bytes.toString("utf8");
      } catch {
        // Oversized, replaced, or no longer readable. Show only the staged revision.
      }
      return null;
    };
    const render = (patch: ProposalPatchDraft) => {
      if (patch.binary) return patch.diffPreview;
      const { relativePath: path, targetSha256, stagedArtifactId } = patch;
      const target = stagedArtifactId && targetSha256 ? artifactText(stagedArtifactId, path, targetSha256) : null;
      if (targetSha256 && target === null) return "[Text diff omitted: staged file too large or unavailable.]";
      const base = baselineText(patch);
      if (patch.baseSha256 && base === null) {
        return `[Baseline ${patch.baseSha256} unavailable or too large.]` + (target === null ? "" : `\nStaged contents:\n${target}`);
      }
      return diffPreview(path, base, target, "full");
    };

    for (const patch of patches) {
      const path = patch.relativePath;
      if (!readable.has(path) || !parentReadable.has(path)) continue;
      const block = `--- ${patch.operation} ${path} ---\n${render(patch)}`;
      remaining -= Buffer.byteLength(block) + 2;
      if (remaining < 0) {
        blocks.push("[Remaining diffs omitted: artifact size limit.]");
        break;
      }
      blocks.push(block);
    }
    return blocks.join("\n\n");
  }

  private buildV2DiagnosticSummary(
    branch: BranchRecord,
    reason: "completed" | "revoked" | "failed",
    partialStreamText: string | undefined,
    errorText?: string,
  ): { summary: string; traceArtifactId?: string; secrecy: ScopeTag[] } {
    const secrecy = branchSecrecy(branch);
    const ancestry = branch.headEventId ? this.store.getAncestry(branch.headEventId) : [];
    const originAnchor = branch.originAnchorId ? this.store.getAnchor(branch.originAnchorId) : null;
    const originIdx = originAnchor ? ancestry.findIndex(e => e.id === originAnchor.eventId) : -1;
    const branchEvents = originIdx >= 0 ? ancestry.slice(originIdx + 1) : ancestry;
    const assistantTexts: string[] = [];
    const toolNotes: string[] = [];
    let lastAssistantEventId: string | null = null;
    for (const ev of branchEvents) {
      if (ev.kind === "assistant") {
        lastAssistantEventId = ev.id;
        const msg = (ev.payload as { message: AssistantMessage }).message;
        const txt = extractAssistantText(msg);
        if (txt) assistantTexts.push(txt);
      } else if (ev.kind === "tool_result") {
        const msg = (ev.payload as { message: { toolName: string; isError?: boolean; content?: Array<{ type: string; text?: string }> } }).message;
        const snippet = (msg.content?.find(c => c.type === "text")?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
        toolNotes.push(`${msg.toolName} (${msg.isError ? "error" : "ok"}): ${snippet || "(no output)"}`);
      }
    }
    if (reason === "completed") {
      const fullText = assistantTexts.at(-1) ?? "";
      if (fullText.length <= 18_000) return { summary: fullText || "(completed with empty report)", secrecy };
      const traceArtifactId = this.store.createArtifact({
        identityId: this.identityId,
        branchId: branch.id,
        eventId: lastAssistantEventId,
        kind: "diagnostic",
        content: fullText,
        secrecy,
        evidenceKind: "model_inference",
      }).id;
      const head = fullText.slice(0, 12_000).replace(/[\uD800-\uDBFF]$/, "");
      const tail = fullText.slice(-6_000).replace(/^[\uDC00-\uDFFF]/, "");
      return { summary: `${head}\n…\n${tail}\n[full report: artifact:${traceArtifactId}]`, traceArtifactId, secrecy };
    }
    const sections: string[] = [];
    if (reason === "revoked") sections.push(`Branch ${branch.id} revoked.`);
    else sections.push(`Branch ${branch.id} failed${errorText ? `: ${errorText}` : "."}`);
    if (assistantTexts.length) sections.push(`Last completed assistant output:\n${assistantTexts.at(-1)!}`);
    if (partialStreamText?.trim()) sections.push(`In-flight visible text before stop:\n${partialStreamText.trim()}`);
    if (toolNotes.length) sections.push(`Recent tool observations:\n${toolNotes.slice(-5).map(n => `- ${n}`).join("\n")}`);
    const fullTrace = sections.join("\n\n");
    const traceArtifactId = this.store.createArtifact({
      identityId: this.identityId,
      branchId: branch.id,
      eventId: branch.headEventId,
      kind: "diagnostic",
      content: fullTrace,
      secrecy,
      evidenceKind: "execution_receipt",
    }).id;
    const inline = fullTrace.length <= 2_400
      ? fullTrace
      : `${fullTrace.slice(0, 2_200).replace(/[\uD800-\uDBFF]$/, "")}\n… [partial trace: artifact:${traceArtifactId}]`;
    return { summary: inline, traceArtifactId, secrecy };
  }

  private preserveFailedSalvage(branch: BranchRecord, error: unknown): void {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown error";
    this.emit({ type: "branch_error", branchId: branch.id, message: `Salvage failed: ${message}` });
    if (!isIsolatedWorktree(branch.workspaceMode)) return;
    try {
      // Unlike a live finalization claim this guard must survive owner exit and recovery.
      const manifest = this.store.getWorktreeManifest(branch.id);
      if (manifest) this.store.saveWorktreeManifest(branch.id, { ...manifest, salvageFailed: true });
    } catch {
      // Storage may itself be the cause. Never remove the directory on this path.
      this.emit({ type: "branch_error", branchId: branch.id, message: "Could not persist worktree recovery guard" });
    }
  }

  private failedV2Finalization(child: BranchRecord, error: unknown): V2ChildOutcome {
    this.preserveFailedSalvage(child, error);
    try {
      child = this.requireBranch(child.id);
      if (child.lifecycleStatus === "active") this.store.cancelBranch(child.id, "Branch finalization failed");
    } catch {
      // Publication to in-process waiters must not depend on another successful store write.
    }
    return {
      branchId: child.id,
      parentBranchId: child.parentBranchId,
      status: "failed",
      turns: child.budgetUsed.turns,
      elapsedMs: Math.max(0, Date.now() - child.createdAt),
      summary: "Branch finalization failed; partial work could not be confirmed. Check the branch workspace before retrying.",
      proposalId: null,
      stagedPaths: [],
      secrecy: branchSecrecy(child),
    };
  }

  private finalizeV2ChildBranch(
    rootChild: BranchRecord,
    reason: "completed" | "revoked" | "failed",
    errorText?: string,
  ): Promise<V2ChildOutcome> {
    const branchId = rootChild.id;
    const cached = this.v2ChildOutcomes.get(branchId);
    if (cached) return Promise.resolve(cached);
    const existing = this.branchFinalizers.get(branchId);
    if (existing) {
      if (reason === "revoked") this.suffixControllers.get(branchId)?.controller.abort(new Error("Branch revoked"));
      return existing;
    }
    const promise = (async (): Promise<V2ChildOutcome> => {
      const subtree = this.collectBranchSubtree(branchId);
      const partialStreamText = this.streamTextBuffers.get(branchId);
      this.streamTextBuffers.delete(branchId);

      // 1. Durable finalization claim on active worktrees + immediate abort across entire subtree.
      for (const node of subtree) {
        this.cancelBranchCompaction(node.id, reason === "revoked" ? "branch_revoked" : "branch_finalizing");
        this.suffixControllers.get(node.id)?.controller.abort(new Error(`Branch ${reason}`));
        this.abortControllers.get(node.id)?.abort(new Error(`Branch ${reason}`));
        if (node.lifecycleStatus === "active" && isIsolatedWorktree(node.workspaceMode)) {
          const manifest = this.store.getWorktreeManifest(node.id);
          if (manifest && !manifest.finalizing) {
            try {
              this.store.saveWorktreeManifest(node.id, { ...manifest, finalizing: true });
            } catch {
              // Branch already left active state.
            }
          }
        }
      }

      // Each live model child owns its own harvest. Do not race its finalizer by
      // deleting a descendant worktree while publication is still in flight.
      await Promise.all(subtree
        .filter(node => node.parentBranchId === branchId && this.isV2ModelChild(node) && this.isV2ChildRunning(node))
        .map(node => this.finalizeV2ChildBranch(node, "revoked")));

      // 2. Quiesce all running shell sessions, detached worktree writers, and in-flight runBranch loops.
      for (const node of subtree) {
        await this.reapBranchSessions(node.id);
        if (isIsolatedWorktree(node.workspaceMode) && node.workspaceRef) {
          reapIsolatedWorktreeProcesses(node.workspaceRef);
        }
        const rawRun = this.childRunRawPromises.get(node.id);
        if (rawRun) {
          await rawRun.catch(() => null);
        }
        await this.reapBranchSessions(node.id);
        if (isIsolatedWorktree(node.workspaceMode) && node.workspaceRef) {
          reapIsolatedWorktreeProcesses(node.workspaceRef);
        }
      }

      this.recordWorkspaceEscape(branchId);

      // 3. Harvest authorized net changes & deterministic cognitive trace BEFORE worktree deletion.
      const refreshedChild = this.requireBranch(branchId);
      const patches = this.workPatchesForV2Child(refreshedChild);
      const diag = this.buildV2DiagnosticSummary(refreshedChild, reason, partialStreamText, errorText);
      const identity = this.requireIdentity();
      let proposal: ProposalRecord | null = null;
      let diffArtifactId: string | undefined;

      if (patches.length > 0 && refreshedChild.headEventId) {
        diffArtifactId = this.store.createArtifact({
          identityId: this.identityId,
          branchId,
          eventId: refreshedChild.headEventId,
          kind: "patch_diff",
          path: patches.map(p => p.relativePath).join("\n"),
          content: this.buildV2PatchDiff(refreshedChild, patches),
          secrecy: diag.secrecy,
          evidenceKind: "tool_observation",
        }).id;
      }

      if (this.proposalJoinMode === "review" && reason === "completed" && this.autoDistillBackground) {
        try {
          proposal = await this.distill(branchId);
        } catch {
          proposal = this.packageWorkProposal(refreshedChild, patches);
        }
      } else if (this.proposalJoinMode === "review" && reason === "completed" && this.autoProposeBackground) {
        proposal = this.packageWorkProposal(refreshedChild, patches);
      } else if (patches.length > 0 && refreshedChild.headEventId) {
        const agentStaged = this.proposalJoinMode !== "review";
        const items: ProposalItem[] = patches.map(patchDraft => ({
          itemId: newId("pi"),
          kind: "patch",
          evidenceKind: "tool_observation",
          summary: `${patchDraft.operation} ${patchDraft.relativePath}`,
          evidenceRefs: [refreshedChild.headEventId!],
          scopeTags: diag.secrecy,
          patchDraft,
          agentStaged,
          decision: "pending",
          adoptedReceiptId: null,
        }));
        proposal = this.store.createProposal({
          identityId: this.identityId,
          surfaceId: refreshedChild.surfaceId,
          branchId,
          sourceHeadEventId: refreshedChild.headEventId,
          policyVersion: identity.policyVersion,
          summary: conciseSummary(diag.summary || refreshedChild.goal || `Staged changes from ${branchId}`),
          items,
          secrecy: diag.secrecy,
        });
        if (!agentStaged) {
          this.emit({
            type: "proposal_created",
            surfaceId: proposal.surfaceId,
            autoJoin: false,
            proposalId: proposal.id,
            branchId: proposal.branchId,
            summary: proposal.summary,
            itemCount: proposal.items.length,
          });
        }
      }

      if (patches.length && !proposal) throw new Error("No proposal saved for staged changes");

      // 4. Transition descendant & child lifecycles in SQLite and cancel stale inbox items.
      for (const node of subtree) {
        if (node.id === branchId) continue;
        const latestNode = this.store.getBranch(node.id);
        if (latestNode && latestNode.lifecycleStatus === "active") {
          this.store.cancelBranch(node.id, "Ancestor branch terminated");
        }
        if (latestNode && isIsolatedWorktree(latestNode.workspaceMode) &&
            !this.v2ChildOutcomes.has(node.id) && !this.store.getWorktreeManifest(node.id)?.salvageFailed) {
          removeWorktree(this.requireBranch(node.id), this.store);
        }
      }

      const preCancelChild = this.requireBranch(branchId);
      if (reason === "revoked" || reason === "failed") {
        if (preCancelChild.lifecycleStatus === "active") {
          this.store.cancelBranch(
            branchId,
            reason === "revoked" ? "Branch revoked by parent" : (errorText ?? "Branch failed"),
          );
        }
      }
      if (rootChild.parentBranchId) {
        this.store.cancelQueuedInboxByPrefix?.(rootChild.parentBranchId, `background:${branchId}:`);
      }

      // 5. Reclaim disk worktree immediately (clearWorktree retains manifest in SQLite while open proposal exists).
      const finalChild = this.requireBranch(branchId);
      if (isIsolatedWorktree(finalChild.workspaceMode)) {
        removeWorktree(finalChild, this.store);
      }

      const progress = this.v2ChildProgress.get(branchId);
      const startedAt = progress?.startedAt ?? rootChild.createdAt;
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      const turns = finalChild.budgetUsed.turns;
      const stagedPaths = patches.map(p => p.relativePath);
      const outcome: V2ChildOutcome = {
        branchId,
        parentBranchId: rootChild.parentBranchId,
        status: reason,
        turns,
        elapsedMs,
        summary: diag.summary,
        proposalId: proposal?.id ?? null,
        stagedPaths,
        ...(diffArtifactId ? { diffArtifactId } : {}),
        ...(diag.traceArtifactId ? { traceArtifactId: diag.traceArtifactId } : {}),
        secrecy: diag.secrecy,
      };
      const trace = this.forkTraces.get(branchId);
      if (trace) {
        if (trace.parentWait.completedAt === null) trace.parentWait.completedAt = Date.now();
        trace.publication.reportChars = outcome.summary.length;
        trace.publication.proposalId = outcome.proposalId;
        trace.publication.patchDraftCount = stagedPaths.length;
        trace.publication.joinStatus = proposal?.status ?? null;
      }
      return outcome;
    })().catch(error => this.failedV2Finalization(rootChild, error)).then(outcome => {
      this.v2ChildOutcomes.set(branchId, outcome);
      return outcome;
    }).finally(() => {
      this.branchFinalizers.delete(branchId);
      this.notifyV2ParentWaiters(rootChild.parentBranchId);
    });
    this.branchFinalizers.set(branchId, promise);
    return promise;
  }

  private async ensureV2ChildOutcome(child: BranchRecord): Promise<V2ChildOutcome> {
    const cached = this.v2ChildOutcomes.get(child.id);
    if (cached) return cached;
    const inflight = this.branchFinalizers.get(child.id);
    if (inflight) return inflight;
    if (child.lifecycleStatus === "active" && (child.runStatus === "running" || child.runStatus === "queued" || child.runStatus === "suspended")) {
      return this.finalizeV2ChildBranch(child, "completed");
    }
    const proposals = this.store.listProposals(this.identityId, { branchId: child.id });
    const latestProposal = proposals.at(-1) ?? null;
    const stagedPaths = latestProposal
      ? latestProposal.items.flatMap(it => it.kind === "patch" && it.patchDraft && it.decision === "pending" ? [it.patchDraft.relativePath] : [])
      : [];
    const status: V2ChildOutcome["status"] = child.lifecycleStatus === "cancelled" ? "revoked" : "completed";
    const diag = this.buildV2DiagnosticSummary(child, status, undefined);
    const outcome: V2ChildOutcome = {
      branchId: child.id,
      parentBranchId: child.parentBranchId,
      status,
      turns: child.budgetUsed.turns,
      elapsedMs: Math.max(0, child.updatedAt - child.createdAt),
      summary: diag.summary,
      proposalId: latestProposal?.id ?? null,
      stagedPaths,
      ...(diag.traceArtifactId ? { traceArtifactId: diag.traceArtifactId } : {}),
      secrecy: diag.secrecy,
    };
    this.v2ChildOutcomes.set(child.id, outcome);
    return outcome;
  }

  private launchV2ChildWork(child: BranchRecord): Promise<void> {
    const branchId = child.id;
    const existing = this.activeBackgroundTasks.get(branchId);
    if (existing) return existing;
    this.v2ChildProgress.set(branchId, {
      startedAt: Date.now(),
      turnsCompleted: 0,
      modifiedFiles: new Set(),
      lastToolSummary: null,
      consecutiveToolErrors: 0,
    });
    const task = (async () => {
      let runError: unknown;
      let answer: EventRecord | null = null;
      try {
        const rawPromise = this.runBranch(branchId);
        this.childRunRawPromises.set(branchId, rawPromise);
        answer = await rawPromise;
      } catch (error) {
        runError = error;
      } finally {
        this.childRunRawPromises.delete(branchId);
      }
      try {
        if (this.store.getBranch(branchId)?.lifecycleStatus === "cancelled") {
          await this.finalizeV2ChildBranch(child, "revoked");
        } else if (runError) {
          const msg = runError instanceof Error ? runError.message : String(runError);
          await this.finalizeV2ChildBranch(child, "failed", msg);
        } else if (!answer || (answer.payload as { message: AssistantMessage }).message.stopReason === "toolUse") {
          await this.finalizeV2ChildBranch(child, "failed", "Branch stopped with incomplete tool calls");
        } else {
          await this.finalizeV2ChildBranch(child, "completed");
        }
        // In interactive mode, if parent is currently idle and outcome hasn't been delivered yet,
        // enqueue a background notification (cancelled automatically if consumed via branch(wait) or HUD).
        const outcome = this.v2ChildOutcomes.get(branchId);
        const parent = outcome?.parentBranchId ? this.store.getBranch(outcome.parentBranchId) : null;
        if (outcome && parent && parent.lifecycleStatus === "active" && parent.runStatus === "idle" &&
            !this.isUnattendedTask(parent) && !this.isV2TerminalDelivered(parent, branchId)) {
          const identity = this.requireIdentity();
          const surface = this.requireSurface(parent.surfaceId);
          const clearance = surface.allowedScopes.filter(tag => parent.secrecyCeiling.includes(tag));
          if (this.policy.canFlow(outcome.secrecy, clearance, identity.revokedScopes)) {
            this.store.enqueueInbox({
              identityId: this.identityId,
              targetBranchId: parent.id,
              deliveryKind: "fault_result",
              sourceEventId: this.store.getBranch(branchId)?.headEventId ?? null,
              secrecy: outcome.secrecy,
              payload: {
                status: "background_completed",
                detail: this.formatV2TerminalCard(parent, outcome, false),
              },
              idempotencyKey: `background:${branchId}:terminal`,
            });
          }
        }
      } catch (error) {
        if (this.v2ChildOutcomes.has(branchId)) {
          // Failure of an optional idle-parent notification cannot invalidate a published outcome.
          const message = error instanceof Error ? error.message : "Idle-parent notification failed";
          this.emit({ type: "branch_error", branchId, message });
        } else {
          this.v2ChildOutcomes.set(branchId, this.failedV2Finalization(child, error));
          this.notifyV2ParentWaiters(child.parentBranchId);
        }
      } finally {
        this.activeBackgroundTasks.delete(branchId);
      }
    })();
    this.activeBackgroundTasks.set(branchId, task);
    return task;
  }

  private v2TerminalKey(parentId: string, childId: string): string {
    return `${parentId}::${childId}`;
  }

  private isV2TerminalDelivered(parent: BranchRecord, childId: string): boolean {
    if (this.v2DeliveredTerminals.has(this.v2TerminalKey(parent.id, childId))) return true;
    if (!parent.headEventId) return false;
    // A wait/check-in can include a terminal card for A and a running line for B.
    // Match the ID and terminal status on the same header, never across cards.
    const hasTerminal = (text: string) => {
      for (const match of text.matchAll(/^\[branch ([^\s\]]+) (?:completed|revoked|failed)\b/gm)) {
        if (match[1] === childId) return true;
      }
      return false;
    };
    for (const ev of this.store.getAncestry(parent.headEventId)) {
      if (ev.branchId !== parent.id) continue;
      if (ev.kind === "tool_result") {
        const msg = (ev.payload as { message: { content?: Array<{ type: string; text?: string }> } }).message;
        if (!msg.content?.some(b => b.type === "text" && b.text && hasTerminal(b.text))) continue;
      } else if (ev.kind === "status") {
        if (!("detail" in ev.payload) || !hasTerminal(ev.payload.detail)) continue;
      } else continue;
      this.v2DeliveredTerminals.add(this.v2TerminalKey(parent.id, childId));
      return true;
    }
    return false;
  }

  private markV2TerminalDelivered(parent: BranchRecord, childId: string): void {
    this.v2DeliveredTerminals.add(this.v2TerminalKey(parent.id, childId));
    this.store.cancelQueuedInboxByPrefix?.(parent.id, `background:${childId}:`);
    const trace = this.forkTraces.get(childId);
    if (trace && trace.parentWait.deliveredAt === null) trace.parentWait.deliveredAt = Date.now();
    const pending = this.pendingForkConsumption.get(parent.id) ?? [];
    if (!pending.includes(childId)) {
      pending.push(childId);
      this.pendingForkConsumption.set(parent.id, pending);
    }
  }

  private filterVisiblePathsForBranch(branch: BranchRecord, paths: Iterable<string>): string[] {
    const identity = this.requireIdentity();
    const { capabilities } = this.worktreeOptions(branch);
    const readCaps = capabilities.filter((c): c is Extract<Capability, { kind: "fs.read" }> => c.kind === "fs.read");
    const out: string[] = [];
    for (const rel of paths) {
      if (isPathRevoked(rel, identity.revokedScopes)) continue;
      if (!readCaps.some(cap => allowsPath(rel, cap.roots, cap.deny ?? []))) continue;
      out.push(rel);
    }
    return out;
  }

  private v2RunningSiblings(parent: BranchRecord, excludeId: string) {
    const running = this.directV2Children(parent).filter(sib => sib.id !== excludeId && this.isV2ChildRunning(sib));
    return {
      lines: running.map(sib => this.formatV2RunningLine(parent, sib)),
      secrecy: this.policy.unionScopes(...running.map(branchSecrecy)),
    };
  }

  private formatV2RunningLine(parent: BranchRecord, child: BranchRecord): string {
    const progress = this.v2ChildProgress.get(child.id);
    const elapsedS = Math.max(0, Math.round((Date.now() - (progress?.startedAt ?? child.createdAt)) / 1000));
    const turns = progress?.turnsCompleted ?? child.budgetUsed.turns;
    const files = this.filterVisiblePathsForBranch(parent, progress?.modifiedFiles ?? []);
    const filesPart = files.length > 0
      ? ` · modified: ${files.slice(0, 4).join(", ")}${files.length > 4 ? ` (+${files.length - 4})` : ""}`
      : "";
    const toolPart = progress?.lastToolSummary ? ` · last: ${progress.lastToolSummary}` : "";
    return `[branch ${child.id} running (turn ${turns}, ${elapsedS}s)${filesPart}${toolPart}]`;
  }

  private formatV2TerminalCard(parent: BranchRecord, outcome: V2ChildOutcome, fullReport: boolean): string {
    const identity = this.requireIdentity();
    const elapsedS = Math.max(0, Math.round(outcome.elapsedMs / 1000));
    const visibleStaged = this.filterVisiblePathsForBranch(parent, outcome.stagedPaths);
    const diffAllowed = outcome.diffArtifactId &&
      outcome.stagedPaths.every(p => !isPathRevoked(p, identity.revokedScopes) && visibleStaged.includes(p));
    const filesPart = visibleStaged.length > 0
      ? ` · ${visibleStaged.length} staged file(s): ${visibleStaged.slice(0, 6).join(", ")}${visibleStaged.length > 6 ? ` (+${visibleStaged.length - 6})` : ""}`
      : " · 0 staged files";
    const diffPart = diffAllowed ? ` · diff: artifact:${outcome.diffArtifactId}` : "";
    const canApply = visibleStaged.length > 0 && (this.proposalJoinMode !== "review" || parent.workspaceMode !== "direct") &&
      this.worktreeOptions(parent).capabilities.some(cap => cap.kind === "commit.workspace");
    const applyPart = canApply
      ? `\n apply: branch({ action: "apply", branchId: "${outcome.branchId}" })`
      : "";
    const reportBody = fullReport || outcome.summary.length <= 1_200
      ? outcome.summary
      : `${outcome.summary.slice(0, 1_100).replace(/[\uD800-\uDBFF]$/, "")}… (call branch({ action: "wait", branchId: "${outcome.branchId}" }) for full report)`;
    const goal = conciseSummary(this.store.getBranch(outcome.branchId)?.goal ?? "", 72);
    const goalPart = goal ? ` · goal: ${goal}` : "";
    return `[branch ${outcome.branchId} ${outcome.status} (${outcome.turns} turn(s), ${elapsedS}s)${goalPart}${filesPart}${diffPart}\n report: ${reportBody}${applyPart}]`;
  }

  private directV2Children(parent: BranchRecord): BranchRecord[] {
    const identity = this.requireIdentity();
    const surface = this.requireSurface(parent.surfaceId);
    const clearance = surface.allowedScopes.filter(tag => parent.secrecyCeiling.includes(tag));
    return this.store
      .listBranches(this.identityId, { surfaceId: parent.surfaceId, role: "work" })
      .filter(child =>
        child.parentBranchId === parent.id &&
        this.isV2ModelChild(child) &&
        this.policy.canFlow(branchSecrecy(child), clearance, identity.revokedScopes),
      );
  }

  private consumeV2BranchNotices(
    parent: BranchRecord,
  ): { lines: string[]; artifactRefs: string[]; taintAdded: ScopeTag[] } {
    if (this.forkSurface !== "v2") return { lines: [], artifactRefs: [], taintAdded: [] };
    const children = this.directV2Children(parent);
    if (!children.length) return { lines: [], artifactRefs: [], taintAdded: [] };
    const identity = this.requireIdentity();
    const lines: string[] = [];
    const artifactRefs: string[] = [];
    const taint = new Set<ScopeTag>();

    for (const child of children) {
      const outcome = this.v2ChildOutcomes.get(child.id);
      if (outcome) {
        if (!this.isV2TerminalDelivered(parent, child.id)) {
          lines.push(this.formatV2TerminalCard(parent, outcome, false));
          this.markV2TerminalDelivered(parent, child.id);
          for (const tag of outcome.secrecy) taint.add(tag);
          if (outcome.diffArtifactId && outcome.stagedPaths.every(p => !isPathRevoked(p, identity.revokedScopes))) {
            artifactRefs.push(outcome.diffArtifactId);
          }
          if (outcome.traceArtifactId) artifactRefs.push(outcome.traceArtifactId);
        }
        continue;
      }
      const progress = this.v2ChildProgress.get(child.id);
      if (!progress || progress.consecutiveToolErrors < 2 || !this.isV2ChildRunning(child)) continue;
      const anomalyKey = `${parent.id}::${child.id}::${progress.consecutiveToolErrors}`;
      if (this.v2AnomalyNotified.has(anomalyKey)) continue;
      this.v2AnomalyNotified.add(anomalyKey);
      lines.push(`${this.formatV2RunningLine(parent, child)} — ${progress.consecutiveToolErrors} consecutive tool errors observed.`);
      for (const tag of branchSecrecy(child)) taint.add(tag);
    }
    return { lines, artifactRefs, taintAdded: [...taint] };
  }

  private isV2ChildRunning(child: BranchRecord): boolean {
    if (this.v2ChildOutcomes.has(child.id)) return false;
    return (
      this.branchFinalizers.has(child.id) ||
      this.activeBackgroundTasks.has(child.id) ||
      (child.lifecycleStatus === "active" &&
        (child.runStatus === "running" || child.runStatus === "queued" || child.runStatus === "suspended"))
    );
  }

  private branchWaitCoalesceMs(): number {
    return Math.min(1_000, Math.max(25, Math.floor(this.branchWaitYieldMs / 4)));
  }

  private async waitForNextV2ChildEvent(
    parent: BranchRecord,
    opts: {
      signal: AbortSignal;
      targetBranchId?: string;
      maxWaitDeadlineAt?: number;
      waitGroup?: TurnBranchWaitGroup;
      wakeOnAnomaly?: boolean;
    },
  ): Promise<"ready" | "yielded"> {
    const { signal, targetBranchId, maxWaitDeadlineAt, waitGroup, wakeOnAnomaly = true } = opts;
    const hasImmediate = (): boolean => {
      if (targetBranchId) {
        if (this.v2ChildOutcomes.has(targetBranchId)) return true;
        const target = this.store.getBranch(targetBranchId);
        if (!target || !this.isV2ChildRunning(target)) return true;
        if (wakeOnAnomaly) {
          const progress = this.v2ChildProgress.get(targetBranchId);
          const anomalyKey = `${parent.id}::${targetBranchId}::${progress?.consecutiveToolErrors ?? 0}`;
          if (progress && progress.consecutiveToolErrors >= 2 && !this.v2AnomalyNotified.has(anomalyKey)) {
            return true;
          }
        }
        return false;
      }
      for (const child of this.directV2Children(parent)) {
        const outcome = this.v2ChildOutcomes.get(child.id);
        if (outcome && !this.isV2TerminalDelivered(parent, child.id)) return true;
        if (wakeOnAnomaly) {
          const progress = this.v2ChildProgress.get(child.id);
          const anomalyKey = `${parent.id}::${child.id}::${progress?.consecutiveToolErrors ?? 0}`;
          if (progress && progress.consecutiveToolErrors >= 2 && !this.v2AnomalyNotified.has(anomalyKey)) return true;
        }
      }
      return !this.directV2Children(parent).some(child => this.isV2ChildRunning(child));
    };
    if (hasImmediate()) return "ready";
    signal.throwIfAborted();
    const hardDeadlineAt = this.effectiveDeadlineAt(parent);
    return await new Promise<"ready" | "yielded">((resolveWait, rejectWait) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      let unsubscribeGroup: (() => void) | undefined;

      const cleanup = () => {
        if (settled) return;
        settled = true;
        this.v2WaitListeners.delete(onChildEvent);
        signal.removeEventListener("abort", onAbort);
        unsubscribeGroup?.();
        if (timer !== undefined) clearTimeout(timer);
      };
      const onAbort = () => {
        cleanup();
        rejectWait(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
      };
      const onChildEvent = (notifiedParentId: string) => {
        if (notifiedParentId !== parent.id || settled) return;
        try {
          if (!hasImmediate()) return;
          cleanup();
          resolveWait("ready");
        } catch (error) {
          cleanup();
          rejectWait(error);
        }
      };
      const armTimer = () => {
        if (settled) return;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        const now = Date.now();
        if (hardDeadlineAt !== null && hardDeadlineAt <= now) {
          cleanup();
          rejectWait(new BudgetExceededError("Identity deadline exceeded"));
          return;
        }
        let yieldAt: number | null = null;
        if (maxWaitDeadlineAt !== undefined) yieldAt = maxWaitDeadlineAt;
        if (waitGroup) {
          const groupAt = waitGroup.getDeadlineAt();
          yieldAt = yieldAt === null ? groupAt : Math.min(yieldAt, groupAt);
        }
        if (yieldAt !== null && hardDeadlineAt !== null && hardDeadlineAt - now > 15_000) {
          yieldAt = Math.min(yieldAt, hardDeadlineAt - 15_000);
        }
        if (yieldAt !== null && (hardDeadlineAt === null || yieldAt < hardDeadlineAt)) {
          const delay = yieldAt - now;
          if (delay <= 0) {
            cleanup();
            resolveWait(hasImmediate() ? "ready" : "yielded");
            return;
          }
          timer = setTimeout(() => {
            cleanup();
            resolveWait(hasImmediate() ? "ready" : "yielded");
          }, Math.min(delay, 2_147_483_647));
          timer.unref?.();
        } else if (hardDeadlineAt !== null) {
          const remaining = hardDeadlineAt - now;
          timer = setTimeout(() => {
            cleanup();
            rejectWait(new BudgetExceededError("Identity deadline exceeded"));
          }, Math.min(remaining, 2_147_483_647));
          timer.unref?.();
        }
      };

      this.v2WaitListeners.add(onChildEvent);
      signal.addEventListener("abort", onAbort, { once: true });
      unsubscribeGroup = waitGroup?.onDeadlineTightened(armTimer);
      armTimer();
    });
  }

  private async handleBranchControlRequest(
    parent: BranchRecord,
    invocationId: string,
    args: { action: BranchControlAction; branchId?: string; paths?: string[] },
    signal: AbortSignal,
    waitGroup?: TurnBranchWaitGroup,
  ): Promise<ToolExecutionResult> {
    const identity = this.requireIdentity();
    const surface = this.requireSurface(parent.surfaceId);
    const clearance = surface.allowedScopes.filter(tag => parent.secrecyCeiling.includes(tag));

    if (args.action === "wait") {
      const coalesceMs = this.branchWaitCoalesceMs();
      const collectUndeliveredSiblingCards = (excludeId?: string): { lines: string[]; artifactRefs: string[]; taint: ScopeTag[] } => {
        const latestIdentity = this.requireIdentity();
        const latestClearance = surface.allowedScopes.filter(tag => parent.secrecyCeiling.includes(tag));
        const lines: string[] = [];
        const artifactRefs: string[] = [];
        const taint = new Set<ScopeTag>();
        for (const sib of this.directV2Children(parent)) {
          if (sib.id === excludeId) continue;
          if (waitGroup?.awaitedBranchIds.has(sib.id)) continue;
          const sibOutcome = this.v2ChildOutcomes.get(sib.id);
          if (!sibOutcome || this.isV2TerminalDelivered(parent, sib.id)) continue;
          if (!this.policy.canFlow(sibOutcome.secrecy, latestClearance, latestIdentity.revokedScopes)) continue;
          this.markV2TerminalDelivered(parent, sib.id);
          lines.push(this.formatV2TerminalCard(parent, sibOutcome, false));
          for (const tag of sibOutcome.secrecy) taint.add(tag);
          if (sibOutcome.diffArtifactId && sibOutcome.stagedPaths.every(p => !isPathRevoked(p, latestIdentity.revokedScopes))) {
            artifactRefs.push(sibOutcome.diffArtifactId);
          }
          if (sibOutcome.traceArtifactId) artifactRefs.push(sibOutcome.traceArtifactId);
        }
        return { lines, artifactRefs, taint: [...taint] };
      };
      const terminalResult = (outcome: V2ChildOutcome): ToolExecutionResult => {
        this.markV2TerminalDelivered(parent, outcome.branchId);
        const siblings = this.v2RunningSiblings(parent, outcome.branchId);
        const revoked = this.requireIdentity().revokedScopes;
        return {
          text: [this.formatV2TerminalCard(parent, outcome, true), ...siblings.lines].join("\n"),
          isError: false,
          artifactRefs: [
            ...(outcome.diffArtifactId && outcome.stagedPaths.every(p => !isPathRevoked(p, revoked)) ? [outcome.diffArtifactId] : []),
            ...(outcome.traceArtifactId ? [outcome.traceArtifactId] : []),
          ],
          taintAdded: this.policy.unionScopes(outcome.secrecy, siblings.secrecy),
        };
      };

      if (args.branchId) {
        const target = this.requireBranch(args.branchId);
        if (target.parentBranchId !== parent.id || target.surfaceId !== parent.surfaceId ||
            !this.policy.canFlow(branchSecrecy(target), clearance, identity.revokedScopes)) {
          return { text: `Branch ${args.branchId} is unavailable.`, isError: true };
        }
        const waitStartedAt = Date.now();
        if (this.isV2ChildRunning(target)) {
          await this.waitForNextV2ChildEvent(parent, {
            signal,
            targetBranchId: target.id,
            maxWaitDeadlineAt: waitStartedAt + this.branchWaitYieldMs,
            waitGroup,
            wakeOnAnomaly: true,
          });
        }
        signal.throwIfAborted();
        const refreshed = this.requireBranch(target.id);
        if (this.v2ChildOutcomes.has(target.id) || !this.isV2ChildRunning(refreshed)) {
          waitGroup?.signalReady(coalesceMs);
          const outcome = await this.ensureV2ChildOutcome(refreshed);
          const latestIdentity = this.requireIdentity();
          if (!this.policy.canFlow(outcome.secrecy, clearance, latestIdentity.revokedScopes)) {
            throw new PolicyDeniedError("Branch report unavailable");
          }
          return terminalResult(outcome);
        }

        // Still running: either target hit anomaly, sibling completed in batch waitGroup, or bounded yield expired.
        const progress = this.v2ChildProgress.get(target.id);
        const anomalyKey = `${parent.id}::${target.id}::${progress?.consecutiveToolErrors ?? 0}`;
        const line = this.formatV2RunningLine(parent, refreshed);
        const extraSibs = collectUndeliveredSiblingCards(target.id);
        const siblings = this.v2RunningSiblings(parent, target.id);
        const baseTaint = this.policy.unionScopes(branchSecrecy(refreshed), extraSibs.taint, siblings.secrecy);
        if (progress && progress.consecutiveToolErrors >= 2 && !this.v2AnomalyNotified.has(anomalyKey)) {
          this.v2AnomalyNotified.add(anomalyKey);
          waitGroup?.signalReady(coalesceMs);
          return {
            text: [
              `${line} — ${progress.consecutiveToolErrors} consecutive tool errors observed (continue waiting or revoke with branch({ action: "revoke", branchId: "${target.id}" })).`,
              ...extraSibs.lines,
              ...siblings.lines,
            ].join("\n"),
            isError: false,
            artifactRefs: extraSibs.artifactRefs,
            taintAdded: baseTaint,
          };
        }
        const waitedS = Math.max(1, Math.round((Date.now() - waitStartedAt) / 1000));
        return {
          text: [
            `${line} — still running after ${waitedS}s (continue waiting with branch({ action: "wait", branchId: "${target.id}" }), work in parallel, or stop and keep partial work with branch({ action: "revoke", branchId: "${target.id}" })).`,
            ...extraSibs.lines,
            ...siblings.lines,
          ].join("\n"),
          isError: false,
          artifactRefs: extraSibs.artifactRefs,
          taintAdded: baseTaint,
        };
      }

      // wait_any across direct v2 children (bounded by branchWaitYieldMs)
      const waitStartedAt = Date.now();
      await this.waitForNextV2ChildEvent(parent, {
        signal,
        maxWaitDeadlineAt: waitStartedAt + this.branchWaitYieldMs,
        waitGroup,
        wakeOnAnomaly: true,
      });
      signal.throwIfAborted();
      const children = this.directV2Children(parent);
      const undeliveredAll = children
        .map(c => this.v2ChildOutcomes.get(c.id))
        .filter((o): o is V2ChildOutcome => Boolean(o) && !this.isV2TerminalDelivered(parent, o!.branchId));
      const undelivered = undeliveredAll.filter(o => !waitGroup?.awaitedBranchIds.has(o.branchId));
      const selectedOutcome = undelivered[0] ?? undeliveredAll[0];

      if (selectedOutcome) {
        waitGroup?.signalReady(coalesceMs);
        return terminalResult(selectedOutcome);
      }

      for (const child of children) {
        const progress = this.v2ChildProgress.get(child.id);
        const anomalyKey = `${parent.id}::${child.id}::${progress?.consecutiveToolErrors ?? 0}`;
        if (progress && progress.consecutiveToolErrors >= 2 && !this.v2AnomalyNotified.has(anomalyKey)) {
          this.v2AnomalyNotified.add(anomalyKey);
          waitGroup?.signalReady(coalesceMs);
          const line = this.formatV2RunningLine(parent, child);
          const siblings = this.v2RunningSiblings(parent, child.id);
          return {
            text: [
              `${line} — ${progress.consecutiveToolErrors} consecutive tool errors observed (continue waiting or revoke with branch({ action: "revoke", branchId: "${child.id}" })).`,
              ...siblings.lines,
            ].join("\n"),
            isError: false,
            taintAdded: this.policy.unionScopes(branchSecrecy(child), siblings.secrecy),
          };
        }
      }

      const running = children.filter(c => this.isV2ChildRunning(c));
      if (running.length > 0) {
        const waitedS = Math.max(1, Math.round((Date.now() - waitStartedAt) / 1000));
        const runningLines = running.map(c => this.formatV2RunningLine(parent, c));
        const taint = running.reduce<ScopeTag[]>((acc, c) => this.policy.unionScopes(acc, branchSecrecy(c)), []);
        return {
          text: [
            ...runningLines,
            `Still running after ${waitedS}s; continue working in parallel, call branch({ action: "wait" }) to check again, or branch({ action: "revoke", branchId: "..." }) to stop a branch and keep its partial work.`,
          ].join("\n"),
          isError: false,
          taintAdded: taint,
        };
      }

      return { text: "No active or unconsumed child branches.", isError: false };
    }

    if (args.action === "revoke") {
      const targetId = args.branchId!;
      const target = this.requireBranch(targetId);
      if (target.parentBranchId !== parent.id || target.surfaceId !== parent.surfaceId ||
          !this.policy.canFlow(branchSecrecy(target), clearance, identity.revokedScopes)) {
        return { text: `Branch ${targetId} is unavailable.`, isError: true };
      }
      const outcome = await this.finalizeV2ChildBranch(target, "revoked");
      const latestIdentity = this.requireIdentity();
      if (!this.policy.canFlow(outcome.secrecy, clearance, latestIdentity.revokedScopes)) {
        throw new PolicyDeniedError("Branch report unavailable");
      }
      this.markV2TerminalDelivered(parent, targetId);
      const artifactRefs = [
        ...(outcome.diffArtifactId && outcome.stagedPaths.every(p => !isPathRevoked(p, latestIdentity.revokedScopes)) ? [outcome.diffArtifactId] : []),
        ...(outcome.traceArtifactId ? [outcome.traceArtifactId] : []),
      ];
      return {
        text: this.formatV2TerminalCard(parent, outcome, true),
        isError: false,
        artifactRefs,
        taintAdded: outcome.secrecy,
      };
    }

    // action === "apply"
    const targetId = args.branchId!;
    const target = this.requireBranch(targetId);
    if (target.parentBranchId !== parent.id || target.surfaceId !== parent.surfaceId ||
        !this.policy.canFlow(branchSecrecy(target), clearance, identity.revokedScopes)) {
      return { text: `Branch ${targetId} is unavailable.`, isError: true };
    }
    if (this.isV2ChildRunning(target)) {
      return {
        text: `Branch ${targetId} is still running; wait for completion or revoke it before applying staged files.`,
        isError: true,
      };
    }
    await this.ensureV2ChildOutcome(target);
    const proposals = this.store.listProposals(this.identityId, { branchId: targetId });
    const proposal = proposals.at(-1) ?? null;
    const patchItems = proposal?.items.filter(item => item.kind === "patch" && item.patchDraft) ?? [];
    if (!proposal || patchItems.length === 0) {
      return { text: `Branch ${targetId} has no staged file changes to apply.`, isError: false, taintAdded: branchSecrecy(target) };
    }
    if (this.proposalJoinMode === "review" && parent.workspaceMode === "direct") {
      return {
        text: `Workspace requires user review before writing to disk (proposal ${proposal.id} remains queued for approval).`,
        isError: true,
      };
    }

    const byPath = new Map(patchItems.map(item => [item.patchDraft!.relativePath, item]));
    if (args.paths) {
      const unknown = args.paths.filter(p => !byPath.has(p));
      if (unknown.length > 0) {
        return {
          text: `Unknown path(s) not staged by ${targetId}: ${unknown.join(", ")}. Staged files: ${[...byPath.keys()].join(", ")}`,
          isError: true,
        };
      }
    }
    const candidateItems = args.paths
      ? args.paths.map(p => byPath.get(p)!)
      : patchItems.filter(item => item.decision === "pending");
    const pendingItems = candidateItems.filter(item => item.decision === "pending");
    if (pendingItems.length === 0) {
      const already = candidateItems.map(item => item.patchDraft!.relativePath);
      return {
        text: `All selected file(s) from ${targetId} were already applied: ${already.join(", ")}.`,
        isError: false,
        taintAdded: proposal.secrecy,
      };
    }

    const latestIdentity = this.requireIdentity();
    const nonPathRevocations = latestIdentity.revokedScopes.filter(tag => !tag.startsWith("path:"));
    const commitRoots = this.policy.attenuateCapabilities(latestIdentity.defaultCapabilities, parent.capabilities, {
      role: parent.role, workspaceMode: "direct", revokedScopes: nonPathRevocations,
    }).flatMap(cap => cap.kind === "commit.workspace" ? cap.roots : []);
    const deny = workspaceDeny(latestIdentity, parent.capabilities);
    for (const item of pendingItems) {
      const rel = item.patchDraft!.relativePath;
      if (!allowsPath(rel, commitRoots, deny) || isPathRevoked(rel, latestIdentity.revokedScopes)) {
        return { text: `Workspace commit denied for path: ${rel}`, isError: true };
      }
    }

    // Apply directly into parent's owning workspace view (virtual_overlay, isolated worktree, or direct root).
    const parentRoot = this.workspaceRootFor(parent);
    const parentOverlayView = parent.workspaceMode === "virtual_overlay" ? this.makeWorkspace(parent) : null;
    const directTargetView = !parentOverlayView
      ? createWorkspaceView({
          mode: "direct",
          rootDir: parentRoot,
          artifactStore: this.store,
          identityId: this.identityId,
          branchId: parent.id,
          secrecy: this.policy.unionScopes(parent.taint, proposal.secrecy),
        })
      : null;

    const joined = this.store.joinProposal(
      {
        proposalId: proposal.id,
        targetBranchId: parent.id,
        requestId: `branch-apply:${invocationId}`,
        selections: pendingItems.map(item => ({ itemId: item.itemId, action: "accept" as const })),
      },
      {
        keepConflictsPending: true,
        workspaceKey: resolve(parentRoot),
        patchApplicator: {
          applyPatch: (patch) => {
            if (parentOverlayView?.applyPatchToOverlay) {
              return parentOverlayView.applyPatchToOverlay(patch);
            }
            return directTargetView!.applyPatchToDisk(patch);
          },
        },
      },
    );

    let updatedOverlay: WorkspaceOverlayMap | undefined;
    if (parentOverlayView) {
      updatedOverlay = parentOverlayView.getOverlay();
    } else if (isIsolatedWorktree(parent.workspaceMode)) {
      // Update parent's stats/largeFiles cache for fast-skip accuracy WITHOUT overwriting parent's publication baseline hashes!
      const parentManifest = this.store.getWorktreeManifest(parent.id) as WorktreeBackendManifest | null;
      if (parentManifest && parent.workspaceRef && existsSync(parent.workspaceRef)) {
        const nextStats = Object.assign(Object.create(null), parentManifest.stats ?? {});
        for (const item of pendingItems) {
          const rel = item.patchDraft!.relativePath;
          delete nextStats[rel];
        }
        this.store.saveWorktreeManifest(parent.id, { ...parentManifest, stats: nextStats });
      }
    }

    const decisionByItem = new Map(joined.receipt.decisions.map(d => [d.itemId, d]));
    const appliedPaths: string[] = [];
    const conflictNotes: string[] = [];
    const errorNotes: string[] = [];
    for (const item of pendingItems) {
      const rel = item.patchDraft!.relativePath;
      const d = decisionByItem.get(item.itemId);
      if (!d) continue;
      if (d.outcome === "accepted" || d.outcome === "already_satisfied") appliedPaths.push(rel);
      else if (d.outcome === "conflict") conflictNotes.push(`${rel} (${d.errorText ?? "concurrent modification conflict; remained staged for retry"})`);
      else errorNotes.push(`${rel} (${d.outcome}: ${d.errorText ?? "failed"})`);
    }

    if (!joined.replay && appliedPaths.length > 0) {
      const trace = this.forkTraces.get(targetId);
      if (trace) {
        trace.publication.acceptedPatchCount = joined.proposal.items.filter(it =>
          it.kind === "patch" && (it.decision === "accepted" || it.decision === "already_satisfied"),
        ).length;
        trace.publication.joinStatus = joined.proposal.status;
      }
      this.emit({
        type: "receipt_applied",
        surfaceId: surface.id,
        automatic: false,
        receiptId: joined.receipt.id,
        proposalId: joined.proposal.id,
        acceptedCount: appliedPaths.length,
        rejectedCount: 0,
      });
    }

    const remainingPending = joined.proposal.items
      .filter(it => it.kind === "patch" && it.patchDraft && it.decision === "pending")
      .map(it => it.patchDraft!.relativePath);
    const summaryParts: string[] = [];
    if (appliedPaths.length > 0) {
      summaryParts.push(`Applied ${appliedPaths.length} file(s) from ${targetId}: ${appliedPaths.join(", ")}.`);
    }
    if (conflictNotes.length > 0) {
      summaryParts.push(`Conflict on ${conflictNotes.length} file(s): ${conflictNotes.join("; ")}.`);
    }
    if (errorNotes.length > 0) {
      summaryParts.push(`Failed on ${errorNotes.length} file(s): ${errorNotes.join("; ")}.`);
    }
    if (remainingPending.length > 0) {
      summaryParts.push(`Remaining staged in ${targetId}: ${remainingPending.join(", ")}.`);
    }
    return {
      text: summaryParts.join(" "),
      isError: appliedPaths.length === 0 && (conflictNotes.length > 0 || errorNotes.length > 0),
      ...(updatedOverlay ? { updatedOverlay } : {}),
      taintAdded: proposal.secrecy,
    };
  }

  private shellWrap(_branch: BranchRecord, _command: string, workspaceRoot: string) {
    if (this.bwrapMode !== "auto" || !this.workspaceRoot || !probeBwrapSupport()) return undefined;
    const targetDir = resolve(workspaceRoot);
    const realRoot = resolve(this.requireWorkspaceRoot());
    if (targetDir === realRoot) return undefined;
    return buildBwrapWrap(targetDir, realRoot, "bwrap", { isolatePid: true });
  }

  private workPatches(branch: BranchRecord) {
    if (!this.workspaceRoot || branch.workspaceMode === "direct" || !branch.capabilities.some(cap => cap.kind === "fs.write")) return [];
    if (!isIsolatedWorktree(branch.workspaceMode)) return this.makeWorkspace(branch).buildPendingPatchDrafts();
    const manifest = this.store.getWorktreeManifest(branch.id);
    if (!manifest || !branch.workspaceRef || !existsSync(branch.workspaceRef)) return [];
    const startedAt = Date.now();
    const patches = harvestIsolatedWorktree(this.worktreeOptions(branch), manifest as WorktreeBackendManifest);
    const telemetry = this.workspaceTelemetry.get(branch.id);
    if (telemetry) telemetry.harvestDurationMs += Date.now() - startedAt;
    return patches;
  }

  private proposeForegroundPatches(branch: BranchRecord, summary: string): void {
    const patches = this.workPatches(branch);
    if (!patches.length || !branch.headEventId) return;
    const items: ProposalItem[] = patches.map(patchDraft => ({
      itemId: newId("pi"),
      kind: "patch",
      evidenceKind: "tool_observation",
      summary: `${patchDraft.operation} ${patchDraft.relativePath}`,
      evidenceRefs: [branch.headEventId!],
      scopeTags: branch.taint,
      patchDraft,
      decision: "pending",
      adoptedReceiptId: null,
    }));
    this.propose(branch.id, { summary, items });
  }

  private salvageForegroundWork(branch: BranchRecord): void {
    if (branch.role !== "main" || !isIsolatedWorktree(branch.workspaceMode) ||
        !branch.workspaceRef || branch.workspaceRef === this.workspaceRoot) return;
    try {
      if (this.requireSurface(branch.surfaceId).foregroundBranchId !== branch.id) return;
      reapIsolatedWorktreeProcesses(branch.workspaceRef);
      this.autoJoinHeldBranches.add(branch.id);
      this.proposeForegroundPatches(branch, "Partial work saved for review after budget or deadline expiry");
    } catch (error) {
      this.preserveFailedSalvage(branch, error);
    } finally {
      this.autoJoinHeldBranches.delete(branch.id);
    }
  }

  private recordWorkspaceEscape(branchId: string): void {
    const baseline = this.workspaceEscapeBaselines.get(branchId);
    if (!baseline) return;
    this.workspaceEscapeBaselines.delete(branchId);
    const escape = detectWorkspaceEscape(baseline.before, captureWorkspaceFingerprint(this.requireWorkspaceRoot(), baseline.deny));
    const telemetry = this.workspaceTelemetry.get(branchId);
    if (telemetry) {
      telemetry.escapeDetected = escape.escaped;
      telemetry.escapedPaths = escape.touchedPaths;
    }
  }

  private previousWorktreeProposal(branch: BranchRecord) {
    if (!isIsolatedWorktree(branch.workspaceMode)) return;
    return this.store.listProposals(this.identityId, { branchId: branch.id })
      .findLast(proposal => proposal.sourceHeadEventId === branch.headEventId);
  }

  /**
   * Package a completed work branch's final assistant reply and staged CoW patches
   * directly into a Proposal without burning an extra LLM distill turn.
   */
  finalizeWorkProposal(branchId: string): ProposalRecord | null {
    return this.packageWorkProposal(this.requireBranch(branchId));
  }

  private packageWorkProposal(branch: BranchRecord, patches?: ProposalPatchDraft[]): ProposalRecord | null {
    const branchId = branch.id;
    if (branch.lifecycleStatus !== "active" || !branch.headEventId) return null;

    const previous = this.previousWorktreeProposal(branch);
    if (previous) return previous;
    const ancestry = this.store.getAncestry(branch.headEventId);
    const originAnchor = branch.originAnchorId ? this.store.getAnchor(branch.originAnchorId) : null;
    const originIdx = originAnchor ? ancestry.findIndex((e) => e.id === originAnchor.eventId) : -1;
    const branchEvents = originIdx >= 0 ? ancestry.slice(originIdx + 1) : ancestry;

    let lastAssistant: EventRecord | null = null;
    let lastAssistantText = "";
    for (let i = branchEvents.length - 1; i >= 0; i--) {
      const ev = branchEvents[i]!;
      if (ev.kind === "assistant") {
        const text = extractAssistantText((ev.payload as { message: AssistantMessage }).message);
        if (text) {
          lastAssistant = ev;
          lastAssistantText = text;
          break;
        }
      }
    }

    const defaultSecrecy = branchSecrecy(branch);
    const items: ProposalItem[] = [];
    if (lastAssistant && lastAssistantText) {
      const artifactRef = lastAssistantText.length > 160
        ? this.store.createArtifact({
            identityId: this.identityId,
            branchId,
            eventId: lastAssistant.id,
            kind: "diagnostic",
            content: lastAssistantText,
            secrecy: defaultSecrecy,
            evidenceKind: "model_inference",
          }).id
        : undefined;
      items.push({
        itemId: newId("pi"),
        kind: "conclusion",
        evidenceKind: "model_inference",
        summary: conciseSummary(lastAssistantText),
        evidenceRefs: artifactRef ? [lastAssistant.id, artifactRef] : [lastAssistant.id],
        ...(artifactRef ? { artifactRef } : {}),
        scopeTags: defaultSecrecy,
        decision: "pending",
        adoptedReceiptId: null,
      });
    }

    for (const patchDraft of patches ?? this.workPatches(branch)) {
      items.push({
        itemId: newId("pi"),
        kind: "patch",
        evidenceKind: "tool_observation",
        summary: `${patchDraft.operation} ${patchDraft.relativePath}`,
        evidenceRefs: [branch.headEventId],
        scopeTags: defaultSecrecy,
        patchDraft,
        decision: "pending",
        adoptedReceiptId: null,
      });
    }

    if (!items.length) {
      removeWorktree(branch, this.store);
      return null;
    }
    const summary = conciseSummary(lastAssistantText || branch.goal || `Completed work ${branch.id}`);
    return this.propose(branchId, { summary, items });
  }

  private forkReport(answer: EventRecord, proposal?: ProposalRecord | null) {
    const text = extractAssistantText((answer.payload as { message: AssistantMessage }).message) || proposal?.summary || "";
    if (text.length <= 18_000) return { summary: text };
    const existing = proposal?.items.find(item => item.kind === "conclusion")?.artifactRef;
    const artifactId = existing && this.store.getArtifact(existing)?.eventId === answer.id
      ? existing
      : this.store.createArtifact({
          identityId: this.identityId, branchId: answer.branchId, eventId: answer.id, kind: "diagnostic",
          content: text, secrecy: answer.secrecy, evidenceKind: "model_inference",
        }).id;
    const head = text.slice(0, 12_000).replace(/[\uD800-\uDBFF]$/, "");
    const tail = text.slice(-6_000).replace(/^[\uDC00-\uDFFF]/, "");
    return { summary: `${head}\n…\n${tail}\n[full report: artifact:${artifactId}]`, artifactId };
  }

  launchBackgroundWork(
    branchId: string,
    opts?: { autoPropose?: boolean; autoDistill?: boolean },
  ): Promise<void> {
    const existing = this.activeBackgroundTasks.get(branchId);
    if (existing) return existing;
    const task = (async () => {
      try {
        const answer = await this.runBranch(branchId);
        this.recordWorkspaceEscape(branchId);
        this.cancelBranchCompaction(branchId, "work_completed");
        if (!answer || (answer.payload as { message: AssistantMessage }).message.stopReason === "toolUse") return;
        const finished = this.store.getBranch(branchId);
        const parent = finished?.parentBranchId ? this.store.getBranch(finished.parentBranchId) : null;
        if (finished && finished.lifecycleStatus === "active" && finished.headEventId) {
          let proposal: ProposalRecord | null = null;
          if (opts?.autoDistill ?? this.autoDistillBackground) {
            proposal = await this.distill(branchId);
          } else if (opts?.autoPropose ?? this.autoProposeBackground) {
            proposal = this.finalizeWorkProposal(branchId);
          }
          const currentIdentity = this.requireIdentity();
          if (parent?.lifecycleStatus === "active" &&
              this.policy.canFlow(answer.secrecy, parent.secrecyCeiling, currentIdentity.revokedScopes)) {
            const report = this.forkReport(answer, proposal).summary;
            const trace = this.forkTraces.get(branchId);
            if (trace) {
              trace.publication.reportChars = report.length;
              trace.publication.proposalId = proposal?.id ?? null;
              trace.publication.patchDraftCount = proposal?.items.filter(item => item.kind === "patch").length ?? 0;
              trace.publication.acceptedPatchCount = proposal?.items.filter(item => item.kind === "patch" &&
                (item.decision === "accepted" || item.decision === "already_satisfied")).length ?? 0;
              trace.publication.joinStatus = proposal?.status ?? null;
            }
            this.store.enqueueInbox({
              identityId: this.identityId, targetBranchId: parent.id, deliveryKind: "fault_result",
              sourceEventId: answer.id, secrecy: answer.secrecy,
              payload: { status: "background_completed", detail: `Background branch ${branchId} completed. Goal: ${finished.goal ?? "unspecified"}. Report: ${report}` },
              idempotencyKey: `background:${branchId}:${answer.id}`,
            });
          }
        }
      } catch (error) {
        if (this.store.getBranch(branchId)?.lifecycleStatus === "cancelled") return;
        const failedBranch = this.store.getBranch(branchId);
        if (failedBranch && isIsolatedWorktree(failedBranch.workspaceMode)) {
          await this.reapBranchSessions(branchId);
          if (failedBranch.lifecycleStatus !== "active") removeWorktree(failedBranch, this.store);
        }
        this.emit({
          type: "branch_error",
          branchId,
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.recordWorkspaceEscape(branchId);
        this.activeBackgroundTasks.delete(branchId);
      }
    })();
    this.activeBackgroundTasks.set(branchId, task);
    return task;
  }

  isDistilling(branchId: string): boolean {
    return this.suffixControllers.get(branchId)?.kind === "distill";
  }

  isCompacting(branchId: string): boolean {
    return this.activeCompactions.has(branchId) || this.pendingCompactions.has(branchId) ||
      this.suffixControllers.get(branchId)?.kind === "compact";
  }

  private requireIdentity() {
    const identity = this.store.getIdentity(this.identityId);
    if (!identity) throw new IthacaError("NOT_FOUND", `Missing identity ${this.identityId}`);
    return this.effectiveIdentity(identity);
  }

  effectiveIdentity(identity: IdentityRecord, root = this.workspaceRoot) {
    const config = root === this.workspaceRoot ? { ...identity.config, ...this.deskConfig } : identity.config;
    const limits = root === this.workspaceRoot ? this.deskCapabilities : root && this.capabilitiesForWorkspace?.(root);
    let defaultCapabilities = identity.defaultCapabilities;
    if (!root) {
      defaultCapabilities = defaultCapabilities.filter(cap => cap.kind === "commit.memory");
    } else if (limits) {
      defaultCapabilities = defaultCapabilities.flatMap(grant => limits.flatMap(limit => {
        const cap = intersectCapability(grant, limit, "direct", [], false);
        return cap ? [cap] : [];
      }));
    }
    return { ...identity, config, defaultCapabilities };
  }

  /**
   * Switch model settings for every later call. A `reasoningEffort` key that is present but
   * `undefined` clears the override back to the provider default.
   */
  updateModelConfig(change: Partial<Pick<IdentityConfig, "defaultModel" | "forkMode" | "reasoningEffort">>) {
    const global = this.store.getIdentity(this.identityId)!;
    const config = { ...global.config, ...change };
    if ("reasoningEffort" in change && change.reasoningEffort === undefined) delete config.reasoningEffort;
    this.store.updateIdentityConfig(global.id, config);
    if (this.deskConfig) {
      Object.assign(this.deskConfig, change);
      if ("reasoningEffort" in change && change.reasoningEffort === undefined) delete this.deskConfig.reasoningEffort;
    }
  }

  private requireWorkspaceRoot() {
    if (!this.workspaceRoot) throw new PolicyDeniedError("This desk has no workspace");
    return this.workspaceRoot;
  }

  private requireSurface(surfaceId: string) {
    const surface = this.store.getSurface(surfaceId);
    if (!surface || surface.identityId !== this.identityId) {
      throw new IthacaError("NOT_FOUND", `Missing surface ${surfaceId}`);
    }
    return surface;
  }

  private requireBranch(branchId: string) {
    const branch = this.store.getBranch(branchId);
    if (!branch || branch.identityId !== this.identityId) {
      throw new IthacaError("NOT_FOUND", `Missing branch ${branchId}`);
    }
    return branch;
  }

  private resolveModelRef(role: BranchRole): ModelRef {
    const identity = this.requireIdentity();
    return identity.config.roleModels?.[role] ?? identity.config.defaultModel;
  }

  private workspaceRootFor(branch: BranchRecord): string {
    if (isIsolatedWorktree(branch.workspaceMode)) {
      let current = this.store.getBranch(branch.id) ?? branch;
      let manifest = this.store.getWorktreeManifest(current.id) as WorktreeBackendManifest | null;
      if (current.role === "main" && (!manifest || !current.workspaceRef || current.workspaceRef === this.workspaceRoot || !existsSync(current.workspaceRef))) {
        const root = this.requireWorkspaceRoot();
        const workspaceRef = allocateWorktree(root, current.id, { ithacaHome: this.homeDir });
        try {
          current = this.store.setBranchWorkspaceRef(current.id, workspaceRef);
          const options = this.worktreeOptions(current);
          manifest = materializeIsolatedWorktree({
            ...options,
            sourceRoot: root,
            overlay: current.overlay,
            requestedMode: current.workspaceMode as "worktree_copy" | "git_worktree",
            deliverPaths: undefined,
            materializeNodeModules: false,
          });
          this.store.saveWorktreeManifest(current.id, manifest);
        } catch (error) {
          removeWorktreeDirectory(workspaceRef, current.id);
          try {
            this.store.setBranchWorkspaceRef(current.id, root);
            this.store.clearWorktree(current.id);
          } catch {
            // Best-effort rollback of workspace metadata after failed materialization.
          }
          throw error;
        }
      }
      const dir = current.workspaceRef;
      if (!dir || !existsSync(dir) || realpathSync(dir) !== dir ||
          manifest?.workspaceKey !== this.workspaceRoot) {
        throw new RequestConflictError("Worktree is unavailable for this project");
      }
      return dir;
    }
    if (branch.role === "main" || this.sessionOverlays.has(branch.id)) {
      return this.requireWorkspaceRoot();
    }
    return branch.workspaceRef && existsSync(branch.workspaceRef) ? branch.workspaceRef : this.requireWorkspaceRoot();
  }

  private logicalWorkspaceRoots(): string[] {
    if (!this.workspaceRoot) return [];
    const lexical = resolve(this.workspaceRoot);
    try {
      const canonical = realpathSync(lexical);
      return canonical !== lexical ? [lexical, canonical] : [lexical];
    } catch {
      return [lexical];
    }
  }

  private usesSessionOverlay(branch: BranchRecord): boolean {
    return this.sessionOverlays.has(branch.id) ||
      (branch.role === "main" && !isIsolatedWorktree(branch.workspaceMode) &&
        branch.workspaceRef != null && branch.workspaceRef !== this.workspaceRoot);
  }

  private makeWorkspace(branch: BranchRecord, externalFile?: string): WorkspaceView {
    const rootDir = this.workspaceRootFor(branch);
    return createWorkspaceView({
      mode: externalFile ? "direct" : branch.workspaceMode,
      externalFile,
      rootDir,
      overlay: this.usesSessionOverlay(branch) ? this.sessionOverlays.get(branch.id) : branch.overlay,
      artifactStore: this.store,
      identityId: branch.identityId,
      branchId: branch.id,
      secrecy: branchSecrecy(branch),
    });
  }

  private effectiveToolsForBranch(branch: BranchRecord) {
    const identity = this.requireIdentity();
    const effectiveCaps = this.policy.attenuateCapabilities(identity.defaultCapabilities, branch.capabilities, {
      role: branch.role,
      workspaceMode: branch.workspaceMode,
      revokedScopes: identity.revokedScopes,
    });
    // Preserve branch's own fork depth when evaluating its own tools (not spawning a deeper child).
    const forkCap = branch.capabilities.find((c) => c.kind === "branch.fork");
    const rootForkCap = identity.defaultCapabilities.find((c) => c.kind === "branch.fork");
    const staleShell = hasStaleShellAccess(branch, identity.revokedScopes);
    const toolsCaps = effectiveCaps.filter(cap => cap.kind !== "branch.fork" && !(staleShell && cap.kind === "exec.bash"));
    if (
      (branch.role === "main" || branch.role === "work") &&
      (!this.runBudgetLimit || branch.depth < this.runBudgetLimit.maxDepth) &&
      forkCap &&
      rootForkCap &&
      Math.min(forkCap.maxDepth, rootForkCap.maxDepth) > 0
    ) {
      toolsCaps.push({
        kind: "branch.fork",
        allowedRoles: ["work"],
        maxDepth: Math.min(forkCap.maxDepth, rootForkCap.maxDepth),
      });
    }
    return this.tools.getToolsForBranch({
      role: branch.role,
      capabilities: toolsCaps,
      workspaceMode: branch.workspaceMode,
      reviewOnly: this.proposalJoinMode === "review" && branch.workspaceMode === "direct",
      forkMode: identity.config.forkMode,
      depth: branch.depth,
    });
  }

  getPreWorkAnchor(branchId: string): string | undefined {
    return this.splitAnchors.get(branchId);
  }

  private clearTurnAnchors(branchId: string): void {
    this.splitAnchors.delete(branchId);
    this.preCallAnchors.delete(branchId);
  }

  userEventsSinceAnchor(branch: BranchRecord, anchorId: string): string[] {
    const anchor = this.store.getAnchor(anchorId);
    if (!anchor || anchor.identityId !== this.identityId || branch.identityId !== this.identityId || !branch.headEventId) return [];
    const path = this.store.getAncestry(branch.headEventId);
    const cut = path.findIndex((event) => event.id === anchor.eventId);
    return path.slice(cut + 1).filter((event) => event.kind === "user").map((event) => event.id);
  }

  private cleanStaleScratchDirectories(): void {
    if (!this.workspaceRoot) return;
    let baseDir: string;
    try {
      baseDir = selectWorktreeBaseDir(this.workspaceRoot, { ithacaHome: this.homeDir });
    } catch {
      return;
    }
    let entries;
    try {
      entries = readdirSync(baseDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("ithaca-wt-scratch-")) continue;
      const dir = join(baseDir, entry.name);
      if (activeScratchDirs.has(dir)) continue;
      const pidMatch = /^ithaca-wt-scratch-(\d+)-/.exec(entry.name);
      if (pidMatch) {
        const pid = Number(pidMatch[1]);
        if (pid > 0 && pid !== process.pid && isPidAlive(pid)) continue;
      }
      try {
        removeWorktreeDirectory(dir, "scratch");
      } catch {
        // Best-effort cleanup of stale scratch directories.
      }
    }
  }

  recover() {
    const result = this.store.recoverInterruptedRuns(this.identityId);
    for (const branch of this.store.listAbandonedWorktrees(this.identityId)) removeWorktree(branch, this.store);
    if (this.workspaceRoot) this.cleanStaleScratchDirectories();
    return result;
  }

  async waitForBackgroundWork(): Promise<void> {
    while (this.activeBackgroundTasks.size || this.activeCompactions.size) {
      await Promise.allSettled([...this.activeBackgroundTasks.values(), ...this.activeCompactions.values()]);
    }
  }

  private drainBranchInbox(branchId: string, kinds?: InboxDeliveryKind[]) {
    const drained = this.store.drainInboxAtBoundary(branchId, kinds);
    if (!drained.deliveredItems.length) return drained;
    const pendingTraceIds = this.pendingForkConsumption.get(branchId) ?? [];
    const deliveredAt = Date.now();
    for (const item of drained.deliveredItems) {
      if (item.deliveryKind !== "fault_result" || !item.sourceEventId) continue;
      const source = this.store.getEvent(item.sourceEventId);
      const trace = source ? this.forkTraces.get(source.branchId) : undefined;
      if (!trace) continue;
      if (trace.parentWait.deliveredAt === null) trace.parentWait.deliveredAt = deliveredAt;
      if (!pendingTraceIds.includes(trace.branchId)) pendingTraceIds.push(trace.branchId);
    }
    if (pendingTraceIds.length) this.pendingForkConsumption.set(branchId, pendingTraceIds);
    return drained;
  }

  private async drainTaskForkDeliveries(branch: BranchRecord, signal: AbortSignal): Promise<boolean> {
    const ancestry = branch.headEventId ? this.store.getAncestry(branch.headEventId) : [];
    const lastUser = ancestry.findLast(event => event.kind === "user");
    if (!lastUser || (lastUser.payload as { channel?: string }).channel !== "task") return false;

    if (this.forkSurface === "v2") {
      await this.waitForNextV2ChildEvent(branch, { signal, wakeOnAnomaly: false });
      signal.throwIfAborted();
      const current = this.requireBranch(branch.id);
      if (current.lifecycleStatus !== "active") return false;
      const undelivered = this.directV2Children(current)
        .map(c => this.v2ChildOutcomes.get(c.id))
        .filter((o): o is V2ChildOutcome => Boolean(o) && !this.isV2TerminalDelivered(current, o!.branchId));
      if (undelivered.length > 0) {
        const first = undelivered[0]!;
        this.markV2TerminalDelivered(current, first.branchId);
        const siblings = this.v2RunningSiblings(current, first.branchId);
        const surface = this.requireSurface(current.surfaceId);
        this.store.appendEvent({
          identityId: this.identityId,
          surfaceId: surface.id,
          branchId: current.id,
          kind: "status",
          payload: {
            status: "background_completed",
            detail: [this.formatV2TerminalCard(current, first, true), ...siblings.lines].join("\n"),
          },
          secrecy: this.policy.unionScopes(first.secrecy, siblings.secrecy),
          audience: surface.allowedScopes,
          evidenceKind: "execution_receipt",
        });
        return true;
      }
      const delivered = this.drainBranchInbox(branch.id).deliveredItems;
      return delivered.length > 0;
    }

    const childTasks = new Set<Promise<void>>();
    for (const child of this.store.listBranches(this.identityId, { role: "work" })) {
      if (child.parentBranchId !== branch.id || child.lifecycleStatus !== "active") continue;
      if (child.runStatus === "queued" || child.runStatus === "running" || child.runStatus === "suspended" ||
          this.activeBackgroundTasks.has(child.id)) {
        const task = this.activeBackgroundTasks.get(child.id);
        if (task) childTasks.add(task);
      }
    }
    for (const [childId, task] of this.activeBackgroundTasks) {
      if (this.store.getBranch(childId)?.parentBranchId === branch.id) childTasks.add(task);
    }
    if (childTasks.size) {
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
        void Promise.allSettled(childTasks).then(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    }
    signal.throwIfAborted();
    const current = this.requireBranch(branch.id);
    if (current.lifecycleStatus !== "active") return false;
    const delivered = this.drainBranchInbox(branch.id).deliveredItems;
    return delivered.length > 0;
  }

  private isUnattendedTask(branch: BranchRecord): boolean {
    const lastUser = branch.headEventId
      ? this.store.getAncestry(branch.headEventId).findLast(event => event.kind === "user")
      : undefined;
    return !!lastUser && (lastUser.payload as { channel?: string }).channel === "task";
  }

  private async runUnattendedAudit(branch: BranchRecord, signal: AbortSignal): Promise<boolean> {
    const auditBranch = this.fork(this.anchor(branch.id).id, {
      role: "work", goal: "Independently verify the current task result. Inspect the changed workspace and run relevant checks. Do not edit files. Report any command that exits with a non-zero status.",
      workspaceMode: "worktree_copy", deliverPaths: [], contextMode: "fresh", worldSource: "parent_live",
    });
    try {
      const answer = await this.runBranch(auditBranch.id, { modelRef: this.resolveModelRef("audit") });
      const ancestry = auditBranch.headEventId ? this.store.getAncestry(this.requireBranch(auditBranch.id).headEventId!) : [];
      const failedCommand = ancestry.some(event => {
        if (event.kind !== "tool_result") return false;
        const message = (event.payload as { message: { isError?: boolean; content?: Array<{ type: string; text?: string }> } }).message;
        if (!message.isError) return false;
        const text = message.content?.filter(block => block.type === "text").map(block => block.text ?? "").join("\n") ?? "";
        return /\[exit code: [1-9][0-9]*\]/.test(text);
      });
      if (failedCommand && answer) {
        const identity = this.requireIdentity();
        if (this.policy.canFlow(answer.secrecy, branch.secrecyCeiling, identity.revokedScopes)) {
          const report = extractAssistantText((answer.payload as { message: AssistantMessage }).message);
          this.store.enqueueInbox({
            identityId: this.identityId, targetBranchId: branch.id, deliveryKind: "fault_result",
            sourceEventId: answer.id, secrecy: answer.secrecy,
            payload: { status: "audit_failed", detail: `Independent verification found a non-zero command exit. ${report}` },
            idempotencyKey: `audit:${auditBranch.id}:${answer.id}`,
          });
          this.drainBranchInbox(branch.id);
        }
      }
      return failedCommand;
    } finally {
      const latest = this.requireBranch(auditBranch.id);
      await this.reapBranchSessions(auditBranch.id);
      removeWorktree(latest, this.store);
      signal.throwIfAborted();
    }
  }

  async reapAllShellSessions(): Promise<string[]> {
    const reaped = await this.processManager.reapAll();
    this.shellStats.reapedSessions += reaped.length;
    for (const branchId of [...this.scratchLeases.keys()]) this.releaseScratch(branchId);
    return reaped;
  }

  private releaseScratch(branchId: string): void {
    const scratch = this.scratchLeases.get(branchId);
    if (!scratch) return;
    const dir = scratch.branch.workspaceRef!;
    activeScratchDirs.delete(dir);
    removeWorktreeDirectory(dir, scratch.leaseId);
    this.scratchLeases.delete(branchId);
  }

  private consumeShellExitNotices(branch: BranchRecord) {
    const artifactRefs: string[] = [];
    const notices = this.processManager.consumeExitNotices(branch.id, branch.executionGeneration, (_sessionId, unreadText) => {
      if (!unreadText) return null;
      const artifact = this.store.createArtifact({
        identityId: branch.identityId, branchId: branch.id, kind: "tool_output", content: unreadText,
        secrecy: branchSecrecy(branch), evidenceKind: "tool_observation",
      });
      artifactRefs.push(artifact.id);
      return { artifactId: artifact.id };
    });
    return { notices, artifactRefs };
  }

  private async reapBranchSessions(branchId: string, opts?: { releaseScratch?: boolean }): Promise<string[]> {
    const reaped = await this.processManager.reapBranch(branchId, { policy: "reap" });
    this.shellStats.reapedSessions += reaped.length;
    if (opts?.releaseScratch !== false) this.releaseScratch(branchId);
    return reaped;
  }

  private removeBranchWorktreeAfterReaping(branch: BranchRecord): void {
    if (this.processManager.hasRunningSessionForBranch(branch.id)) {
      void this.reapBranchSessions(branch.id)
        .then(() => removeWorktree(branch, this.store))
        .catch(error => this.emit({
          type: "branch_error", branchId: branch.id,
          message: error instanceof Error ? error.message : String(error),
        }));
      return;
    }
    this.releaseScratch(branch.id);
    removeWorktree(branch, this.store);
  }

  enforceRevokedScopes(rawIdentity: IdentityRecord): string[] {
    const identity = this.effectiveIdentity(rawIdentity);
    const bashRevoked = identity.revokedScopes.includes("cap:bash");
    const hasPathRevocation = identity.revokedScopes.some(scope => scope.startsWith("path:"));
    const revokedSessionIds = this.processManager.revokeSessions(snapshot => {
      if (snapshot.identityId !== identity.id) return false;
      if (bashRevoked) return true;
      const branch = this.store.getBranch(snapshot.branchId);
      if (!branch || branch.lifecycleStatus !== "active" || hasStaleShellAccess(branch, identity.revokedScopes)) return true;
      const surface = this.store.getSurface(branch.surfaceId);
      if (!surface || !this.policy.canFlow(branchSecrecy(branch), surface.allowedScopes, identity.revokedScopes)) return true;
      if (hasPathRevocation && this.scratchLeases.has(branch.id)) return true;
      const caps = this.policy.attenuateCapabilities(identity.defaultCapabilities, branch.capabilities, {
        role: branch.role, workspaceMode: branch.workspaceMode, revokedScopes: identity.revokedScopes,
      });
      return !caps.some(cap => cap.kind === "exec.bash" && cap.network && allowsCommand(snapshot.command, cap));
    });
    for (const [branchId, scratch] of [...this.scratchLeases]) {
      const branch = this.store.getBranch(branchId);
      const surface = branch ? this.store.getSurface(branch.surfaceId) : null;
      const ifcRevoked = !branch || branch.lifecycleStatus !== "active" || !surface ||
        !this.policy.canFlow(branchSecrecy(branch), surface.allowedScopes, identity.revokedScopes);
      if (bashRevoked || hasPathRevocation || ifcRevoked || hasStaleShellAccess(scratch.branch, identity.revokedScopes)) {
        this.releaseScratch(branchId);
      }
    }
    this.shellStats.revokedSessions += revokedSessionIds.length;
    return revokedSessionIds;
  }

  revokeScopes(scopes: string[], reason = "Revoked by user") {
    const result = this.store.revokeScopes(this.identityId, scopes, reason);
    const revokedSessionIds = this.enforceRevokedScopes(result.identity);
    return {
      identity: this.effectiveIdentity(result.identity),
      policyVersion: result.identity.policyVersion,
      revokedCardIds: result.revokedCardIds,
      revokedSessionIds,
    };
  }

  abortAllTurns(reason: string) {
    const error = new Error(reason);
    for (const controller of this.abortControllers.values()) controller.abort(error);
    for (const { controller } of this.suffixControllers.values()) controller.abort(error);
    for (const controller of this.compactionAbortControllers.values()) controller.abort(error);
  }

  anchor(branchId: string): AnchorRecord {
    const branch = this.requireBranch(branchId);
    const anchor = this.store.createAnchor(branchId, "files");
    if (this.usesSessionOverlay(branch)) {
      const overlaySnapshot = structuredClone(this.sessionOverlays.get(branchId) ?? {});
      this.sessionOverlays.set(anchor.id, overlaySnapshot);
      return { ...anchor, overlaySnapshot };
    }
    return anchor;
  }

  fork(
    anchorId: string,
    opts: {
      role?: BranchRole;
      goal: string;
      requestedCapabilities?: Capability[];
      workspaceMode?: WorkspaceMode;
      targetSurfaceId?: string;
      worldSource?: "anchor" | "parent_live";
      budgetLimit?: Partial<BudgetLimits>;
      scopeTags?: ScopeTag[];
      workspaceBaseline?: Record<string, string>;
      deliverPaths?: string[];
      contextMode?: "inherit" | "fresh";
      initialRunStatus?: "idle" | "queued";
      stagedMode?: boolean;
    },
  ): BranchRecord {
    const identity = this.requireIdentity();
    const anchor = this.store.getAnchor(anchorId);
    if (!anchor || anchor.identityId !== this.identityId) {
      throw new IthacaError("NOT_FOUND", `Missing anchor ${anchorId}`);
    }
    const role: BranchRole = opts.role ?? "work";
    if (this.hooks.beforeFork) {
      const check = this.hooks.beforeFork({ anchor, role, goal: opts.goal });
      if (!check.allow) throw new PolicyDeniedError(check.reason);
    }

    const root = this.requireWorkspaceRoot();
    const parent = this.requireBranch(anchor.branchId);
    const targetSurface = this.requireSurface(opts.targetSurfaceId ?? anchor.surfaceId);
    const workspaceMode: WorkspaceMode = opts.workspaceMode ?? parent.workspaceMode;
    const parentOptions = this.worktreeOptions(parent);
    const deliverPaths = normalizeDeliverPaths(opts.deliverPaths, parentOptions.capabilities, parentOptions.deny, {
      branchRoot: this.workspaceRootFor(parent),
      logicalWorkspaceRoot: this.logicalWorkspaceRoots(),
    });

    if (role === "work") {
      if (this.runBudgetLimit && parent.depth >= this.runBudgetLimit.maxDepth) {
        throw new BudgetExceededError("Workspace fork depth limit reached");
      }
      const activeWork = this.store
        .listBranches(this.identityId, { surfaceId: targetSurface.id, lifecycleStatus: "active", role: "work" })
        .filter((b) => b.runStatus === "running" || b.runStatus === "suspended" || b.runStatus === "queued");
      if (activeWork.length >= identity.config.maxConcurrentWork) {
        throw new RequestConflictError(`Concurrent work limit (${identity.config.maxConcurrentWork}) reached`);
      }
    }

    const childClearance =
      targetSurface.id === parent.surfaceId
        ? parent.secrecyCeiling.filter((tag) => targetSurface.allowedScopes.includes(tag))
        : targetSurface.allowedScopes;

    // IFC zero-copy prefix check: separate IFC clearance inheritance from conversation prefix inheritance
    // so `contextMode: "fresh"` severs conversation history without dropping capabilities, workspace state, or taint.
    const canInheritIfc = targetSurface.id === parent.surfaceId && this.policy.canZeroCopyInheritPrefix(
      parent.taint,
      childClearance,
      identity.revokedScopes,
    );
    const canSharePrefix = canInheritIfc && opts.contextMode !== "fresh";

    // Declassified handoffs cannot trust a shared project after direct or joined writes.
    const isolateWorkspace = !canInheritIfc && (
      targetSurface.id !== parent.surfaceId || parent.workspaceMode === "direct" ||
      this.store.listProposals(this.identityId).some(proposal =>
        proposal.items.some(item => item.kind === "patch" && item.decision === "accepted"))
    );
    const grants = this.policy.attenuateCapabilities(
      opts.worldSource === "parent_live" ? parent.capabilities : anchor.capabilitiesSnapshot,
      opts.requestedCapabilities,
      { role, workspaceMode, revokedScopes: identity.revokedScopes },
    );
    const attenuated = isolateWorkspace ? [] : grants;
    const coherence = this.policy.validateWorkspaceCapabilityCoherence(attenuated, workspaceMode);
    if (!coherence.ok) throw new PolicyDeniedError(coherence.reason);

    const cards = this.store.listMemoryCards(this.identityId, { status: ["active", "stale"] });
    const hasBash = attenuated.some((c) => c.kind === "exec.bash");
    const selection = this.policy.selectCardsForFork({
      cards: cards.filter(card => matchesWorkspace(card, root)),
      surface: targetSurface,
      branchSecrecyCeiling: childClearance,
      revokedScopes: identity.revokedScopes,
      goal: opts.goal,
      scopeTags: opts.scopeTags,
      workspaceBaseline: opts.workspaceBaseline,
      budgetTokens: identity.config.forkContextBudgetTokens,
      unsandboxedExec: hasBash,
    });

    const history = this.store.getAncestry(anchor.eventId);
    const checkpoint = anchor.checkpointEventId ? this.store.getEvent(anchor.checkpointEventId) : null;
    const boundary = (checkpoint?.payload as CheckpointEventPayload | undefined)?.coveredThroughEventId;
    const authorized = history.filter(event => this.policy.canFlow(event.secrecy, childClearance, identity.revokedScopes));
    const handoffView = { ...this.memoryView(parent), surface: targetSurface, clearance: childClearance };
    const handoff = canSharePrefix ? { quotes: [], picked: [] } : scanUncompactedUserConstraints(
      history.slice(history.findIndex(event => event.id === boundary) + 1)
        .filter(event => event.branchId === parent.id && parent.role === "main"), opts.goal, handoffView,
    );
    const recent = recentMemoryWindow(authorized);
    const initialTaint = this.policy.unionScopes(
      canInheritIfc ? parent.taint : [],
      selection.taintAdded,
      ...handoff.picked.map(event => event.secrecy),
      recent.secrecy,
    );

    const workMode = workspaceMode === "direct" ? "direct" : "isolated";
    const bwrapRemapped = this.bwrapMode === "auto" && isIsolatedWorktree(workspaceMode) && probeBwrapSupport();
    const forkContext: ForkContextPayload = {
      contextMode: opts.contextMode ?? "inherit",
      ...(opts.stagedMode ? { stagedMode: true } : {}),
      ...(deliverPaths !== undefined ? { deliverPaths: [...deliverPaths] } : {}),
      ...(isIsolatedWorktree(workspaceMode) ? { worktreeIsolated: true } : {}),
      ...(bwrapRemapped ? { bwrapRemapped: true } : {}),
      recentUntrustedTokens: recent.tokens,
      workspaceBaseline: opts.workspaceBaseline,
      ...(handoff.quotes.length ? { userConstraints: handoff.quotes } : {}),
      goal: opts.goal,
      workMode: role === "work" ? workMode : undefined,
      injectedCardIds: selection.selectedCards.map((c) => c.id),
      injectedCardSnippets: selection.selectedCards.map((c) => ({
        cardId: c.id,
        scope: c.scope,
        title: c.title,
        body: c.body,
        evidenceKind: c.evidenceKind,
        evidenceRefs: c.evidenceRefs,
      })),
      staleWarnings: selection.staleWarnings,
    };

    const sourceRoot = canInheritIfc ? this.workspaceRootFor(parent) : root;
    const copyToOverlay = canInheritIfc && isIsolatedWorktree(parent.workspaceMode) && workspaceMode === "virtual_overlay";
    if (isIsolatedWorktree(workspaceMode) && !isIsolatedWorktree(parent.workspaceMode) &&
        resolve(sourceRoot) !== root) {
      throw new RequestConflictError("Parent branch belongs to another workspace");
    }
    const id = newId("br");
    const live = opts.worldSource === "parent_live";
    const sessionOverlay = canInheritIfc && this.usesSessionOverlay(parent)
      ? this.sessionOverlays.get(live ? parent.id : anchorId) ?? {} : undefined;
    const worktree = isIsolatedWorktree(workspaceMode)
      ? allocateWorktree(root, id, { ithacaHome: this.homeDir }) : null;
    let created: BranchRecord;
    try {
      created = this.store.forkFromAnchor({
        id,
        identityId: this.identityId,
        surfaceId: targetSurface.id,
        anchorId: anchor.id,
        role,
        goal: opts.goal,
        capabilities: attenuated,
        workspaceMode,
        workspaceRef: worktree ?? (copyToOverlay ? this.workspaceRoot : sourceRoot),
        secrecyCeiling: childClearance,
        taint: initialTaint,
        budgetLimit: defaultBudgetForChild(parent.budgetLimit, opts.budgetLimit),
        declassifiedStart: !canInheritIfc,
        worldSource: opts.worldSource,
        forkContext,
        contextMode: opts.contextMode,
        initialRunStatus: opts.initialRunStatus,
      });
      if (worktree) {
        const materializeStartedAt = Date.now();
        const manifest = materializeIsolatedWorktree({
          ...this.worktreeOptions(created), sourceRoot, overlay: sessionOverlay ?? created.overlay,
          requestedMode: workspaceMode as "worktree_copy" | "git_worktree",
          parentManifest: canInheritIfc ? this.store.getWorktreeManifest(parent.id) as WorktreeBackendManifest | null ?? undefined : undefined,
          deliverPaths,
          netChangesOnly: opts.stagedMode,
          materializeNodeModules: false,
        });
        this.store.saveWorktreeManifest(id, manifest);
        const stats = Object.values(manifest.stats ?? {});
        this.workspaceTelemetry.set(id, {
          materializeDurationMs: Date.now() - materializeStartedAt,
          copiedFiles: stats.length, copiedBytes: stats.reduce((total, entry) => total + entry.size, 0),
          harvestDurationMs: 0, escapeDetected: false, escapedPaths: [],
        });
        created = this.requireBranch(id);
      } else if (copyToOverlay) {
        const { capabilities, deny } = this.worktreeOptions(created);
        const readRoots = capabilities.flatMap(cap => cap.kind === "fs.read" ? cap.roots : []);
        const overlay: WorkspaceOverlayMap = Object.create(null);
        for (const patch of this.workPatches(parent)) {
          if (!allowsPath(patch.relativePath, readRoots, deny)) continue;
          overlay[patch.relativePath] = {
            baseSha256: patch.baseSha256, baseArtifactId: null,
            stagedSha256: patch.targetSha256, stagedArtifactId: patch.stagedArtifactId,
            deleted: patch.operation === "delete",
            binary: patch.binary, baseExecutable: patch.baseExecutable, executable: patch.executable,
          };
        }
        created = this.store.updateBranchOverlay(id, overlay);
      } else if (sessionOverlay) {
        created = this.store.updateBranchOverlay(id, sessionOverlay);
      }
      if (opts.stagedMode && workspaceMode === "virtual_overlay") {
        this.v2InitialOverlays.set(id, structuredClone(created.overlay));
      }
    } catch (error) {
      if (this.store.getBranch(id)) this.cancel(id, "Workspace provisioning failed");
      else if (worktree) removeWorktreeDirectory(worktree, id);
      throw error;
    }
    this.emit({
      type: "branch_forked",
      branchId: created.id,
      parentBranchId: created.parentBranchId,
      role: created.role,
      goal: created.goal,
    });
    const workspaceStats = this.workspaceTelemetry.get(created.id);
    const manifest = this.store.getWorktreeManifest(created.id) as WorktreeBackendManifest | null;
    this.forkTraces.set(created.id, {
      branchId: created.id, role: created.role, goal: created.goal,
      contextInheritance: {
        contextMode: opts.contextMode ?? "inherit", canSharePrefix, firstCallInputTokens: 0,
        firstCallCacheReadTokens: 0, firstCallCacheWriteTokens: 0, firstCallUncachedInputTokens: 0,
      },
      workspacePrep: {
        workspaceMode: created.workspaceMode, backend: manifest?.backend ?? created.workspaceMode,
        bwrapRemapped, materializeDurationMs: workspaceStats?.materializeDurationMs ?? 0,
        copiedFiles: workspaceStats?.copiedFiles ?? 0, copiedBytes: workspaceStats?.copiedBytes ?? 0,
        harvestDurationMs: workspaceStats?.harvestDurationMs ?? 0,
        escapeDetected: workspaceStats?.escapeDetected ?? false, escapedPaths: workspaceStats?.escapedPaths ?? [],
      },
      childInference: {
        modelCalls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0,
        lifecycleStatus: created.lifecycleStatus, runStatus: created.runStatus,
      },
      parentWait: {
        origin: "harness_triggered", requestedMode: "foreground", effectiveMode: "foreground",
        requestedAt: null, queuedAt: created.createdAt, startedAt: null, completedAt: null, deliveredAt: null, consumedAt: null,
        parentBlockedMs: 0, parentChildOverlapMs: 0, preForkParentCalls: 0, preForkParentReasoningTokens: 0,
        goalChars: opts.goal.length,
      },
      publication: {
        deliverPaths: deliverPaths ? [...deliverPaths] : null, reportChars: 0, proposalId: null,
        patchDraftCount: 0, acceptedPatchCount: 0, joinStatus: null,
      },
    });
    return created;
  }

  split(input: SplitForegroundInput): SplitForegroundResult {
    this.cancelBranchCompaction(input.oldBranchId, "stale_after_split");
    const suffix = this.suffixControllers.get(input.oldBranchId);
    if (suffix?.kind === "compact") suffix.controller.abort(new RequestConflictError("Compaction superseded by split"));
    const result = this.store.splitForeground(input);
    this.store.enqueueInbox({
      identityId: this.identityId,
      targetBranchId: result.workerBranch.id,
      deliveryKind: "fault_result",
      sourceEventId: result.workerBranch.headEventId,
      secrecy: [],
      payload: {
        status: "background_split",
        detail: "Moved to background work: the user continued on a separate foreground branch. No one answers questions here; finish and return your final report.",
      },
    });
    if (this.usesSessionOverlay(result.newForegroundBranch)) {
      this.sessionOverlays.set(input.oldBranchId, this.sessionOverlays.get(input.oldBranchId) ?? {});
      this.sessionOverlays.set(result.newForegroundBranch.id, this.sessionOverlays.get(input.anchorId) ?? {});
    }
    this.splitAnchors.delete(input.oldBranchId);
    this.emit({
      type: "foreground_split",
      surfaceId: input.surfaceId,
      workerBranchId: result.workerBranch.id,
      newForegroundBranchId: result.newForegroundBranch.id,
    });
    return result;
  }

  steer(branchId: string, sourceEventId: string, text: string): InboxItemRecord {
    const branch = this.requireBranch(branchId);
    const sourceEvent = this.store.getEvent(sourceEventId);
    if (!sourceEvent || sourceEvent.identityId !== this.identityId) {
      throw new IthacaError("NOT_FOUND", `Missing source event ${sourceEventId}`);
    }
    const surface = this.requireSurface(branch.surfaceId);
    const identity = this.requireIdentity();
    if (!this.policy.canFlow(sourceEvent.secrecy, surface.allowedScopes, identity.revokedScopes)) {
      throw new PolicyDeniedError(`Source event ${sourceEventId} cannot flow into branch ${branchId}`);
    }
    return this.store.enqueueInbox({
      identityId: this.identityId,
      targetBranchId: branchId,
      deliveryKind: "steer",
      sourceEventId,
      payload: { text, sourceBranchId: sourceEvent.branchId },
      secrecy: sourceEvent.secrecy,
    });
  }

  propose(branchId: string, input: { summary: string; items: ProposalItem[] }): ProposalRecord {
    const branch = this.requireBranch(branchId);
    const identity = this.requireIdentity();
    if (!branch.headEventId) {
      throw new RequestConflictError(`Branch ${branchId} has no events to propose from`);
    }
    const created = this.store.createProposal({
      identityId: this.identityId,
      surfaceId: branch.surfaceId,
      branchId: branch.id,
      sourceHeadEventId: branch.headEventId,
      policyVersion: identity.policyVersion,
      summary: input.summary,
      items: input.items,
      secrecy: branchSecrecy(branch),
    });
    const parent = branch.parentBranchId ? this.requireBranch(branch.parentBranchId) : null;
    const isIsolatedMain = branch.role === "main" && isIsolatedWorktree(branch.workspaceMode) &&
      this.requireSurface(branch.surfaceId).foregroundBranchId === branch.id;
    const autoJoin = this.proposalJoinMode === "auto_clean" &&
      ((branch.role === "work" && (!parent || parent.role === "main")) || isIsolatedMain) &&
      branch.lifecycleStatus === "active" && branch.runStatus !== "interrupted" &&
      !this.autoJoinHeldBranches.has(branch.id);
    this.emit({
      type: "proposal_created", surfaceId: created.surfaceId,
      autoJoin,
      proposalId: created.id,
      branchId: created.branchId,
      summary: created.summary,
      itemCount: created.items.length,
    });
    if (autoJoin) {
      try {
        const targetBranchId = this.requireSurface(created.surfaceId).foregroundBranchId;
        if (!targetBranchId) throw new RequestConflictError("Missing foreground branch");
        return this.join({
          proposalId: created.id, targetBranchId, requestId: "auto-join:" + created.id,
          selections: created.items.map(item => ({ itemId: item.itemId, action: "accept" })),
        }, true).proposal;
      } catch (error) {
        const current = this.store.getProposal(created.id);
        if (current && current.status !== "open") return current;
        this.emit({
          type: "proposal_held", surfaceId: created.surfaceId, proposalId: created.id,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return created;
  }

  join(request: JoinRequest, automatic = false): { receipt: ReceiptRecord; proposal: ProposalRecord; replay: boolean } {
    const proposal = this.store.getProposal(request.proposalId);
    if (!proposal || proposal.identityId !== this.identityId) {
      throw new IthacaError("NOT_FOUND", `Missing proposal ${request.proposalId}`);
    }
    const targetBranchId = request.targetBranchId ?? this.requireSurface(proposal.surfaceId).foregroundBranchId;
    if (!targetBranchId) throw new RequestConflictError("Missing foreground branch for join");
    const targetBranch = this.requireBranch(targetBranchId);
    const targetSurface = this.requireSurface(targetBranch.surfaceId);
    if (automatic && (targetBranch.lifecycleStatus !== "active" || targetSurface.foregroundBranchId !== targetBranchId)) {
      throw new RequestConflictError("Foreground changed during automatic join");
    }

    if (targetSurface.id !== proposal.surfaceId) throw new RequestConflictError("Join target belongs to a different desk");
    const sourceBranch = this.requireBranch(proposal.branchId);
    // A legacy CLI session may have forked in its current cwd using a session-local overlay.
    const legacyFork = sourceBranch.parentBranchId === targetBranchId && this.sessionOverlays.has(targetBranchId);
    const root = legacyFork ? this.workspaceRoot : targetSurface.workspaceRoot;
    const pendingWorkspaceChange = request.selections.some(selection => {
      const item = proposal.items.find(item => item.itemId === selection.itemId);
      return selection.action === "accept" && (item?.decision === "pending" || item?.decision === "applying") &&
        (item.kind === "patch" || item.cardDraft?.scope === "project" || item.cardDraft?.scope === "working");
    });
    if (pendingWorkspaceChange) {
      const sourceRoot = isIsolatedWorktree(sourceBranch.workspaceMode)
        ? this.store.getWorktreeManifest(sourceBranch.id)?.workspaceKey : sourceBranch.workspaceRef;
      if (!root || sourceRoot !== root ||
          !statSync(root, { throwIfNoEntry: false })?.isDirectory() || realpathSync(root) !== root) {
        throw new RequestConflictError("Cannot verify the proposal's original workspace");
      }
    }
    const identity = this.effectiveIdentity(this.store.getIdentity(this.identityId)!, root);
    const commitWorkspace = pendingWorkspaceChange && root && createWorkspaceView({
      mode: "direct", rootDir: root, artifactStore: this.store,
      identityId: this.identityId, branchId: targetBranch.id, secrecy: targetBranch.taint,
    });
    // Check revocations against each concrete path so a narrow exception
    // underneath a broad commit root doesn't disable unrelated commits.
    const commitRoots = this.policy.attenuateCapabilities(identity.defaultCapabilities, targetBranch.capabilities, {
      role: targetBranch.role, workspaceMode: "direct",
    }).flatMap(cap => cap.kind === "commit.workspace" ? cap.roots : []);
    const memoryGrants = this.policy.attenuateCapabilities(identity.defaultCapabilities, targetBranch.capabilities, {
      role: targetBranch.role, workspaceMode: targetBranch.workspaceMode, revokedScopes: identity.revokedScopes,
    }).filter(cap => cap.kind === "commit.memory");
    const deny = workspaceDeny(identity, targetBranch.capabilities);
    const checked = new Set<string>();

    // Pre-validate audience flow & T11 policy revocations for accepted items before entering SQLite tx.
    for (const sel of request.selections) {
      if (sel.action !== "accept") continue;
      const item = proposal.items.find((row) => row.itemId === sel.itemId);
      if (!item || (item.decision !== "pending" && item.decision !== "applying")) continue;
      const effectiveSecrecy = sel.declassifyTo ?? this.policy.unionScopes(proposal.secrecy, item.scopeTags);
      if (!this.policy.canFlow(effectiveSecrecy, targetSurface.allowedScopes, identity.revokedScopes)) {
        throw new PolicyDeniedError(
          `Proposal item ${item.itemId} secrecy cannot flow into surface ${targetSurface.id} without explicit declassification`,
        );
      }
      if (item.kind === "memory_card") {
        const scope = item.cardDraft?.scope;
        if (!scope || !memoryGrants.some(cap => cap.scopes.includes(scope) && (!automatic || cap.autoApprove))) {
          throw new PolicyDeniedError(`Memory commit requires permission for ${scope} scope`);
        }
        if (automatic && sel.endorseAsUserConfirmation) {
          throw new PolicyDeniedError("Automatic joins cannot supply user confirmation");
        }
      }
      if (item.kind !== "patch") continue;
      const patch = item.patchDraft;
      if (!commitWorkspace || !patch || !allowsPath(patch.relativePath, commitRoots, deny)) {
        throw new PolicyDeniedError(`Workspace commit capability is not granted for ${patch?.relativePath}`);
      }
      if (automatic) {
        const path = patch.relativePath;
        if (checked.has(path)) throw new RequestConflictError("Duplicate patch path");
        checked.add(path);
        commitWorkspace.checkPatchParent(path);
        if (commitWorkspace.inspectPatch(patch).conflict) {
          throw new RequestConflictError("has concurrent file changes");
        }
        if (patch.operation !== "delete") {
          const content = patch.stagedArtifactId && this.store.readArtifactBytes(patch.stagedArtifactId);
          if (content == null || sha256Hex(content) !== patch.targetSha256) {
            throw new RequestConflictError("Invalid staged artifact");
          }
        }
      }
    }

    // Load referenced events OUTSIDE joinProposal's BEGIN IMMEDIATE transaction to avoid nested transactions!
    const sourceAncestry = sourceBranch.headEventId ? this.store.getAncestry(sourceBranch.headEventId) : [];
    const targetAncestry = targetBranch.headEventId ? this.store.getAncestry(targetBranch.headEventId) : [];
    const referencedEventsMap = new Map<string, EventRecord>();
    for (const ev of [...sourceAncestry, ...targetAncestry]) referencedEventsMap.set(ev.id, ev);
    for (const item of proposal.items) {
      for (const ref of item.evidenceRefs) {
        if (!referencedEventsMap.has(ref)) {
          const ev = this.store.getEvent(ref);
          if (ev && ev.identityId === this.identityId) referencedEventsMap.set(ev.id, ev);
        }
      }
    }
    const referencedEvents = [...referencedEventsMap.values()];

    const patchApplicator: PatchApplicator = {
      applyPatch: (patch) => {
        try {
          if (!commitWorkspace) throw new PolicyDeniedError("This desk has no workspace");
          return commitWorkspace.applyPatchToDisk(patch);
        } catch (error) {
          return {
            outcome: "error",
            beforeSha256: null,
            afterSha256: null,
            errorText: error instanceof Error ? error.message : String(error),
          };
        }
      },
    };

    const endorsedItemIds = new Set(
      request.selections.filter((s) => s.action === "accept" && s.endorseAsUserConfirmation).map((s) => s.itemId),
    );

    const joined = this.store.joinProposal(request, {
      automatic,
      workspaceKey: root ?? undefined,
      validatePersonalEvidence: (effectiveItem) => {
        const draft = effectiveItem.cardDraft;
        if (!draft) return;
        if (endorsedItemIds.has(effectiveItem.itemId)) return;
        const validation = this.policy.validateEvidenceForCard({
          scope: draft.scope,
          evidenceKind: effectiveItem.evidenceKind,
          evidenceRefs: effectiveItem.evidenceRefs,
          referencedEvents,
        });
        if (!validation.ok) {
          throw new PolicyDeniedError(validation.reason);
        }
      },
      patchApplicator,
    });
    if (!joined.replay) {
      if (joined.proposal.status === "resolved" && sourceBranch.id !== targetBranch.id) {
        removeWorktree(sourceBranch, this.store);
      }
      if (isIsolatedWorktree(targetBranch.workspaceMode)) {
        this.syncAcceptedPatchesToIsolatedTarget(targetBranch, sourceBranch.id, joined.proposal, joined.receipt);
      }
      if (this.sessionOverlays.size) {
        const outcomes = new Map(joined.receipt.decisions.map(d => [d.itemId, d.outcome]));
        const resolved = [];
        const appliedPaths = [];
        for (const item of joined.proposal.items) {
          if (!item.patchDraft) continue;
          const outcome = outcomes.get(item.itemId);
          const applied = outcome === "accepted" || outcome === "already_satisfied";
          if (applied) appliedPaths.push(item.patchDraft.relativePath);
          if (applied || outcome === "rejected") resolved.push(item.patchDraft);
        }
        for (const id of new Set([sourceBranch.id, sourceBranch.parentBranchId, targetBranch.id])) {
          const overlay = id && this.sessionOverlays.get(id);
          if (!overlay) continue;
          const inherited = id === sourceBranch.id || id === sourceBranch.parentBranchId;
          removeResolvedPatches(overlay, inherited ? resolved : [], appliedPaths);
        }
      }
      if (sourceBranch.role === "work") {
        for (const card of this.visibleMemoryCards(targetSurface.id)) {
          if (card.originReceiptId === joined.receipt.id && card.memoryTier === "auto_fact") {
            this.memoryNotice(card, "remembered", targetSurface.id);
          }
        }
      }
      const needsReview = automatic && joined.receipt.decisions.some(decision =>
        decision.outcome === "conflict" || decision.outcome === "error");
      if (needsReview && joined.proposal.status === "open") {
        this.emit({
          type: "proposal_held", surfaceId: proposal.surfaceId, proposalId: proposal.id,
          reason: "encountered changes during application",
        });
      }
      this.emit({
        type: "receipt_applied", surfaceId: targetSurface.id, automatic: automatic && !needsReview,
        receiptId: joined.receipt.id,
        proposalId: joined.proposal.id,
        acceptedCount: joined.receipt.decisions.filter((d) => d.outcome === "accepted" || d.outcome === "already_satisfied").length,
        rejectedCount: joined.receipt.decisions.filter((d) => d.outcome === "rejected").length,
      });
    }
    return joined;
  }

  private syncAcceptedPatchesToIsolatedTarget(
    targetBranch: BranchRecord,
    sourceBranchId: string,
    proposal: ProposalRecord,
    receipt: ReceiptRecord,
  ): void {
    const manifest = this.store.getWorktreeManifest(targetBranch.id) as WorktreeBackendManifest | null;
    const targetDir = targetBranch.workspaceRef;
    if (!manifest || !targetDir || targetDir === this.workspaceRoot || !existsSync(targetDir)) return;

    const outcomes = new Map(receipt.decisions.map(decision => [decision.itemId, decision.outcome]));
    const acceptedPatches = proposal.items.flatMap(item => {
      if (item.kind !== "patch" || !item.patchDraft) return [];
      const outcome = outcomes.get(item.itemId);
      return outcome === "accepted" || outcome === "already_satisfied" ? [item.patchDraft] : [];
    });
    if (!acceptedPatches.length) return;

    const hashes: Record<string, string> = Object.assign(Object.create(null), manifest.hashes);
    const stats: Record<string, { size: number; mtimeMs: number; mode: number }> =
      Object.assign(Object.create(null), manifest.stats ?? {});
    const binary = new Set(manifest.binary);
    const executable = manifest.executable ? new Set(manifest.executable) : undefined;
    const largeFiles = new Set(manifest.largeFiles ?? []);
    const inheritedArtifacts: Record<string, string> = Object.assign(Object.create(null), manifest.inheritedArtifacts);
    const targetView = sourceBranchId === targetBranch.id ? null : createWorkspaceView({
      mode: "direct",
      rootDir: targetDir,
      artifactStore: this.store,
      identityId: this.identityId,
      branchId: targetBranch.id,
      secrecy: targetBranch.taint,
    });

    let updated = false;
    for (const patch of acceptedPatches) {
      if (targetView) {
        try {
          const applied = targetView.applyPatchToDisk(patch);
          if (applied.outcome !== "accepted" && applied.outcome !== "already_satisfied") continue;
        } catch {
          continue;
        }
      }
      const rel = patch.relativePath;
      delete inheritedArtifacts[rel];
      updated = true;
      if (patch.operation === "delete") {
        delete hashes[rel];
        delete stats[rel];
        binary.delete(rel);
        executable?.delete(rel);
        largeFiles.delete(rel);
        continue;
      }
      const fullPath = join(targetDir, rel);
      const st = statSync(fullPath, { throwIfNoEntry: false });
      if (st?.isFile()) {
        stats[rel] = { size: st.size, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 };
        if (st.size > LARGE_FILE_THRESHOLD_BYTES) {
          delete hashes[rel];
          largeFiles.add(rel);
        } else {
          largeFiles.delete(rel);
          if (patch.targetSha256) hashes[rel] = patch.targetSha256;
        }
        if (patch.binary) binary.add(rel);
        else binary.delete(rel);
        if (executable) {
          const isExec = patch.executable ?? ((st.mode & 0o111) !== 0);
          if (isExec) executable.add(rel);
          else executable.delete(rel);
        }
      } else {
        delete stats[rel];
        if (patch.targetSha256) hashes[rel] = patch.targetSha256;
      }
    }

    if (!updated) return;
    const nextManifest: WorktreeBackendManifest = {
      ...manifest,
      hashes,
      inheritedArtifacts,
      binary: [...binary],
      ...(executable ? { executable: [...executable] } : {}),
      stats,
      largeFiles: [...largeFiles].sort(),
    };
    this.store.saveWorktreeManifest(targetBranch.id, nextManifest);
  }

  cancel(branchId: string, reason?: string): void {
    this.requireBranch(branchId);
    this.cancelBranchCompaction(branchId, reason ?? "branch_cancelled");
    this.suffixControllers.get(branchId)?.controller.abort(new Error(reason ?? "Branch cancelled"));
    this.abortControllers.get(branchId)?.abort(new Error(reason ?? "Branch cancelled"));
    this.clearTurnAnchors(branchId);
    const cancelled = this.store.cancelBranch(branchId, reason).branch;
    this.removeBranchWorktreeAfterReaping(cancelled);
  }

  /**
   * Interrupt an in-flight generation turn (e.g. Esc key in TUI) without permanently
   * cancelling the branch, returning an active foreground branch cleanly to `idle`.
   */
  abortActiveTurn(branchId: string, reason: string | Error = "Interrupted by user"): boolean {
    const controller = this.abortControllers.get(branchId) ?? this.suffixControllers.get(branchId)?.controller;
    if (!controller || controller.signal.aborted) return false;
    controller.abort(reason instanceof Error ? reason : new Error(reason));
    return true;
  }

  archive(branchId: string): void {
    this.requireBranch(branchId);
    this.cancelBranchCompaction(branchId, "branch_archived");
    this.clearTurnAnchors(branchId);
    const archived = this.store.archiveBranch(branchId);
    this.removeBranchWorktreeAfterReaping(archived);
  }

  inspect(ref: string, surfaceId: string): InspectResult {
    const identity = this.requireIdentity();
    const surface = this.requireSurface(surfaceId);
    const allowed = (secrecy: ScopeTag[]) =>
      this.policy.canInspect(secrecy, surface.allowedScopes, identity.revokedScopes);
    const sameDeskOrPrivate = (id: string) => sharesInbox(surface, this.requireSurface(id));
    const revokedPath = (path: string | null) => isPathRevoked(path, identity.revokedScopes);
    const visibleCard = (card: MemoryCardRecord) => card.identityId === identity.id && card.status !== "revoked" &&
      matchesAudience(card.audienceId, surface) && matchesWorkspace(card, surface.workspaceRoot ?? undefined) &&
      allowed(card.secrecy) && !hasRevokedCardPath(card, identity.revokedScopes);

    const artifact = this.store.getArtifact(ref);
    if (artifact && artifact.identityId === this.identityId) {
      if (!sameDeskOrPrivate(this.requireBranch(artifact.branchId).surfaceId) || !allowed(artifact.secrecy) ||
          revokedPath(artifact.path)) {
        return { allowed: false, kind: "artifact", reason: "Policy denied" };
      }
      const bytes = this.store.readArtifactBytes(ref);
      const content = bytes === null
        ? null
        : bytes.includes(0) || !isUtf8(bytes)
          ? `[binary artifact: ${bytes.length} bytes, sha256 ${artifact.sha256}]`
          : bytes.toString("utf8");
      return {
        allowed: true,
        kind: "artifact",
        data: { ...artifact, content },
      };
    }

    const event = this.store.getEvent(ref);
    if (event && event.identityId === this.identityId) {
      if (!sameDeskOrPrivate(event.surfaceId) || !allowed(event.secrecy) ||
          event.artifactRefs.some(id => revokedPath(this.store.getArtifact(id)?.path ?? null))) {
        return { allowed: false, kind: "event", reason: "Policy denied" };
      }
      if (event.kind === "fork_context" && !allowed(branchSecrecy(this.requireBranch(event.branchId)))) {
        return { allowed: false, kind: "event", reason: "Policy denied" };
      }
      if (event.kind === "checkpoint") {
        const payload = event.payload as CheckpointEventPayload;
        const cardsVisible = payload.derivedFromCardIds.every(id => {
          const card = this.store.getMemoryCard(id);
          return card?.status === "active" && visibleCard(card);
        });
        if (payload.policyVersion !== identity.policyVersion || !allowed(payload.taintCeiling) || !cardsVisible) {
          return { allowed: false, kind: "event", reason: "Policy denied" };
        }
      }
      return { allowed: true, kind: "event", data: eventForSurface(surface, event) };
    }

    const card = this.store.getMemoryCard(ref);
    if (card && card.identityId === this.identityId) {
      if (!visibleCard(card)) {
        return { allowed: false, kind: "card", reason: "Policy denied" };
      }
      return { allowed: true, kind: "card", data: card };
    }

    const proposal = this.store.getProposal(ref);
    if (proposal && proposal.identityId === this.identityId) {
      if (!sameDeskOrPrivate(proposal.surfaceId) || !allowed(proposal.secrecy) ||
          proposal.items.some(item => !allowed(item.scopeTags) || revokedPath(item.patchDraft?.relativePath ?? null))) {
        return { allowed: false, kind: "proposal", reason: "Policy denied" };
      }
      return { allowed: true, kind: "proposal", data: proposal };
    }

    const branch = this.store.getBranch(ref);
    if (branch && branch.identityId === this.identityId) {
      if (!sameDeskOrPrivate(branch.surfaceId) || !allowed(branchSecrecy(branch)) || Object.keys(branch.overlay).some(revokedPath)) {
        return { allowed: false, kind: "branch", reason: "Policy denied" };
      }
      return { allowed: true, kind: "branch", data: branch };
    }

    return { allowed: false, reason: `Unknown reference ${ref}` };
  }

  private memoryView(branch: BranchRecord): RecallView {
    const identity = this.requireIdentity();
    const surface = this.requireSurface(branch.surfaceId);
    return {
      policy: this.policy, identityId: identity.id, surface, revokedScopes: identity.revokedScopes,
      clearance: surface.allowedScopes.filter(scope => branch.secrecyCeiling.includes(scope)),
      workspaceKey: surface.workspaceRoot ?? undefined, nowMs: Date.now(),
      unsandboxedExec: branch.role === "work" && branch.capabilities.some(cap => cap.kind === "exec.bash"),
    };
  }

  visibleMemoryCards(surfaceId: string, includeHistory = false) {
    const surface = this.requireSurface(surfaceId);
    if (!surface.foregroundBranchId) return [];
    const view = this.memoryView(this.requireBranch(surface.foregroundBranchId));
    return this.store.listMemoryCards(this.identityId).filter(card => {
      if (!includeHistory) return eligibleCard(card, view);
      return matchesAudience(card.audienceId, surface) &&
        !hasRevokedCardPath(card, view.revokedScopes) &&
        matchesWorkspace(card, view.workspaceKey) &&
        this.policy.canFlow(card.secrecy, view.clearance, view.revokedScopes);
    });
  }

  private memoryNotice(card: MemoryCardRecord, action: "remembered" | "updated" | "forgotten", surfaceId: string) {
    this.emit({ type: "memory_updated", surfaceId, cardId: card.id, title: card.title, action });
  }

  forgetMemoryCard(surfaceId: string, cardId: string) {
    const card = this.visibleMemoryCards(surfaceId).find(row => row.id === cardId);
    if (!card || !this.store.retractMemoryCard(this.identityId, cardId)) return false;
    this.memoryNotice(card, "forgotten", surfaceId);
    return true;
  }

  private skillsFor({ branch, identity, surface }: Pick<BranchProjectionInput, "branch" | "identity" | "surface">) {
    const root = isIsolatedWorktree(branch.workspaceMode) ? branch.workspaceRef : this.workspaceRoot;
    if (!root) return;
    const home = surface.audienceKind === "private" ? this.homeDir : null;
    return discoverSkills(root, home, identity.systemPrompt, path => (
      this.policy.authorizeToolCall({ branch, identity, surface, toolName: "read", arguments: { path } }).kind === "allow"
    ));
  }

  private projectionInput(branch: BranchRecord, suffixInstruction?: BranchProjectionInput["suffixInstruction"]) {
    const modelTools = this.effectiveToolsForBranch(branch);
    const input = this.store.getBranchProjectionInput(branch.id, { modelTools, suffixInstruction });
    input.identity = this.effectiveIdentity(input.identity);
    input.workspaceKey = this.workspaceRoot ?? undefined;
    if (this.forkPromptLocation === "system" && modelTools.some(tool => tool.name === "fork")) {
      const guidance = forkPromptGuidance(this.forkPromptVariant, this.workWorkspaceMode, this.forkSurface);
      if (guidance) {
        if (estimateTokens(input.identity.systemPrompt + " " + guidance) >= 500) {
          throw new PolicyDeniedError("System prompt plus fork guidance must stay below 500 tokens");
        }
        input.systemGuidance = guidance;
      }
    }
    if (modelTools.some(tool => tool.name === "read")) {
      const listing = this.skillsFor(input)?.listing;
      if (listing) input.identity = { ...input.identity, systemPrompt: input.identity.systemPrompt + listing };
    }
    return input;
  }

  project(branchId: string, suffixInstruction?: { kind: "compact" | "distill"; instruction: string }): ProjectedModelRequest {
    const branch = this.requireBranch(branchId);
    return this.projector.projectTurn(this.projectionInput(branch, suffixInstruction));
  }

  /**
   * Core Foreground Entry:
   * - If the current foreground branch is suspended or running (has an open tool group / active work),
   *   IMMEDIATELY split foreground from the pre-work Anchor so the user is NEVER blocked ("Main直接挂起，用户有请求再fork/split一轮").
   * - Otherwise, append user message and drive the branch turn loop.
   */
  async submitUserMessage(input: UserMessageInput): Submission {
    return this.startUserMessage(input);
  }

  /** Admission is synchronous so a transport can acknowledge a durable user event before generation finishes. */
  startUserMessage(input: UserMessageInput): Submission {
    const key = input.idempotencyKey;
    if (key == null) return this.acceptUserMessage(input);
    const prior = this.store.eventByKey(this.identityId, key);
    if (prior) {
      const requester = this.requireSurface(input.surfaceId);
      if (prior.kind !== "user" || !sharesInbox(requester, this.requireSurface(prior.surfaceId)) ||
          !this.policy.canFlow(prior.secrecy, requester.allowedScopes, this.requireIdentity().revokedScopes)) {
        throw new RequestConflictError("Message ID already in use");
      }
      const running = this.submissions.get(key);
      if (running) return running;
      const branch = this.requireBranch(prior.branchId);
      const history = this.store.getAncestry(branch.headEventId!);
      const index = history.findIndex(event => event.id === prior.id);
      const next = history.slice(index + 1).find(event => event.kind === "user" ||
        (event.kind === "assistant" && "message" in event.payload && event.payload.message.role === "assistant" &&
          event.payload.message.stopReason !== "toolUse"));
      const firstUser = history.find(event => event.branchId === branch.id && event.kind === "user");
      const anchor = firstUser?.id === prior.id && branch.originAnchorId ? this.store.getAnchor(branch.originAnchorId) : null;
      const reply = next?.kind === "assistant" && this.inspect(next.id, input.surfaceId).allowed ? next : null;
      return Promise.resolve({
        branchId: branch.id, didSplit: !!anchor, workerBranchId: anchor?.branchId,
        assistantEvent: reply,
      });
    }
    const submission = this.acceptUserMessage(input).finally(() => this.submissions.delete(key));
    this.submissions.set(key, submission);
    return submission;
  }

  private acceptUserMessage(input: UserMessageInput): Submission {
    const surface = this.requireSurface(input.surfaceId);
    if (!surface.foregroundBranchId) {
      throw new IthacaError("NOT_FOUND", `Surface ${surface.id} has no foreground branch`);
    }
    const current = this.requireBranch(surface.foregroundBranchId);
    if (current.runStatus === "idle" && this.isCompacting(current.id)) {
      this.cancelBranchCompaction(current.id, "user_message");
    }
    const openTools = this.store.listOpenToolInvocations(current.id);
    const isBusyForeground =
      current.runStatus === "running" || current.runStatus === "suspended" || openTools.length > 0;

    let userEvent: EventRecord;
    let targetBranchId = current.id;
    let didSplit = false;
    let workerBranchId: string | undefined;

    if (isBusyForeground) {
      let anchorId = this.getPreWorkAnchor(current.id);
      if (!anchorId && current.headEventId && openTools.length === 0) {
        anchorId = this.anchor(current.id).id;
      }
      if (!anchorId) {
        throw new RequestConflictError(`Foreground branch ${current.id} is busy without a pre-work anchor`);
      }
      const splitResult = this.split({
        surfaceId: surface.id,
        oldBranchId: current.id,
        anchorId,
        keepEventIds: this.userEventsSinceAnchor(current, anchorId),
        newUserMessage: {
          text: input.text,
          channel: input.channel,
          workspaceKey: this.workspaceRoot ?? undefined,
          actorId: input.actorId,
          idempotencyKey: input.idempotencyKey,
        },
        workerGoal: current.goal ?? "Background work split from foreground",
        workerStatusNote: `Background work ${current.id} continues running independently.`,
      });
      userEvent = splitResult.newUserEvent!;
      targetBranchId = splitResult.newForegroundBranch.id;
      didSplit = true;
      workerBranchId = splitResult.workerBranch.id;
    } else {
      // Plant a clean pre-turn anchor when prior history exists so even a slow model call can split cleanly.
      if (current.headEventId) {
        this.splitAnchors.set(current.id, this.anchor(current.id).id);
      }
      userEvent = this.store.appendEvent({
        identityId: this.identityId,
        surfaceId: surface.id,
        branchId: current.id,
        kind: "user",
        payload: { text: input.text, channel: input.channel, actorId: input.actorId, workspaceKey: this.workspaceRoot ?? undefined },
        secrecy: surface.allowedScopes,
        audience: surface.allowedScopes,
        evidenceKind: "user_statement",
        idempotencyKey: input.idempotencyKey,
      });
    }

    this.emit({
      type: "user_message", surfaceId: surface.id, branchId: targetBranchId, eventId: userEvent.id,
      text: input.text, clientMessageId: userEvent.idempotencyKey, createdAt: userEvent.createdAt,
    });
    return this.runBranch(targetBranchId).then(assistantEvent => ({
      branchId: targetBranchId, didSplit, workerBranchId, assistantEvent,
    }));
  }

  /**
   * The store charges every ancestor and the identity for life. For id_self,
   * subtract prior main runs while keeping work subtrees and deadlines bounded.
   * After lifetime totals fill the store's counter, track outstanding estimates
   * locally and still settle actual usage through the store for telemetry.
   */
  private reserveModelBudget(branch: BranchRecord, estimate: number, housekeeping: boolean): number {
    if (!Number.isSafeInteger(estimate)) throw new BudgetExceededError("Invalid model token estimate");
    if (this.identityId !== "id_self") {
      this.store.reserveBudget(branch.id, estimate, housekeeping);
      return estimate;
    }

    const identity = this.requireIdentity();
    const limits = this.runBudgetLimit ?? identity.budgetLimit;
    const now = Date.now();
    const expired = (limit: BudgetLimits) => limit.deadlineAt != null && limit.deadlineAt <= now;
    if (expired(identity.budgetLimit) || expired(limits)) throw new BudgetExceededError("Identity deadline exceeded");
    const lifetimeTokens = identity.budgetUsed.inputTokens + identity.budgetUsed.outputTokens;
    let lifetimeExceeded = (!housekeeping && identity.budgetUsed.turns >= identity.budgetLimit.maxTurns) ||
      lifetimeTokens + identity.budgetReservedTokens + estimate > identity.budgetLimit.maxTokens;
    for (let row: BranchRecord | null = branch; row; row = row.parentBranchId ? this.requireBranch(row.parentBranchId) : null) {
      const { budgetUsed: used, budgetLimit: limit } = row;
      const start = this.runBaselines.get(row.id) ?? (row.role === "main" ? used : undefined);
      const turns = used.turns - (start?.turns ?? 0);
      const tokens = used.inputTokens + used.outputTokens - (start?.inputTokens ?? 0) - (start?.outputTokens ?? 0);
      const reserved = row.budgetReservedTokens + (this.localReservations.get(row.id) ?? 0);
      if (
        (!housekeeping && turns >= Math.min(limit.maxTurns, limits.maxTurns)) ||
        tokens + reserved + estimate > Math.min(limit.maxTokens, limits.maxTokens) ||
        expired(limit)
      ) {
        throw new BudgetExceededError(`Budget exceeded for ${row.id}`);
      }
      if ((!housekeeping && used.turns >= limit.maxTurns) || used.inputTokens + used.outputTokens + reserved + estimate > limit.maxTokens) {
        lifetimeExceeded = true;
      }
    }
    if (!lifetimeExceeded) {
      this.store.reserveBudget(branch.id, estimate, housekeeping);
      return estimate;
    }
    this.adjustLocalReservations(branch, estimate);
    return 0;
  }

  private adjustLocalReservations(branch: BranchRecord, delta: number): void {
    for (let row: BranchRecord | null = branch; row; row = row.parentBranchId ? this.requireBranch(row.parentBranchId) : null) {
      const amount = (this.localReservations.get(row.id) ?? 0) + delta;
      if (amount > 0) this.localReservations.set(row.id, amount);
      else this.localReservations.delete(row.id);
    }
  }

  private tokensSinceMeasurement(
    branch: BranchRecord,
    measurement: { lastMeasuredHeadEventId: string; lastMeasuredCheckpointEventId: string | null },
  ): number | undefined {
    if (measurement.lastMeasuredCheckpointEventId !== branch.activeCheckpointEventId) return;
    let cursor = branch.headEventId;
    let delta = 0;
    while (cursor && cursor !== measurement.lastMeasuredHeadEventId) {
      const event = this.store.getEvent(cursor);
      if (!event) return;
      // The measured response already includes its own assistant output.
      if (event.kind !== "assistant" || event.parentEventId !== measurement.lastMeasuredHeadEventId) {
        delta += eventTokenCost(event);
      }
      cursor = event.parentEventId;
    }
    return cursor ? delta : undefined;
  }

  private calibratedContextTokens(branch: BranchRecord, projected: ProjectedModelRequest): number {
    const measurement = this.measurements.get(branch.id);
    if (!measurement) return projected.tokenEstimate;
    const delta = this.tokensSinceMeasurement(branch, measurement);
    if (delta === undefined) return projected.tokenEstimate;
    return Math.max(projected.tokenEstimate, measurement.lastActualInputTokens + delta);
  }

  private compactionLimits(branch: BranchRecord) {
    const { softLimitTokens, hardReserveTokens } = this.requireIdentity().config.compaction;
    const hardLimit = softLimitTokens + hardReserveTokens;
    const window = this.model.getContextWindow?.(this.resolveModelRef(branch.role));
    if (!window || window >= hardLimit + 16_000) return { softLimitTokens, hardLimit };
    return {
      softLimitTokens: Math.min(softLimitTokens, Math.floor(window * 0.55)),
      hardLimit: Math.min(hardLimit, Math.floor(window * 0.78)),
    };
  }

  private compactionCoolingDown(branchId: string, projected: ProjectedModelRequest): boolean {
    const cooldown = this.compactionCooldowns.get(branchId);
    return !!cooldown && cooldown.remainingTurns > 0 &&
      (projected.liveTailTokens ?? projected.tokenEstimate) < cooldown.retryAtTailTokens;
  }

  private backOffCompaction(branchId: string, projected: ProjectedModelRequest, committed: boolean): void {
    const failures = committed ? 0 : (this.compactionCooldowns.get(branchId)?.consecutiveFailures ?? 0) + 1;
    const keepRecent = this.requireIdentity().config.compaction.keepRecentTokens;
    this.compactionCooldowns.set(branchId, {
      consecutiveFailures: failures,
      // Even valid folds can leave an irreducible prefix above the hard limit.
      // Wait for new work, not a calibration jump or a descendant's budget usage.
      remainingTurns: committed ? 16 : Math.min(16, 2 ** failures),
      retryAtTailTokens: (projected.liveTailTokens ?? projected.tokenEstimate) + Math.max(8_000, Math.floor(keepRecent / 2)),
    });
  }

  private async completeModel(input: ModelCallInput, role: BranchRole): Promise<AssistantMessage> {
    const { branch, projected, signal } = input;
    signal?.throwIfAborted();
    const housekeeping = role === "compact" || role === "distill";
    const parentId = branch.parentBranchId;
    const borrow = !housekeeping && parentId !== null && (
      (this.foregroundForks.has(branch.id) && this.requireBranch(parentId).runStatus === "suspended") ||
      (branch.budgetUsed.turns === 0 && this.lastPrefixDigest.get(parentId) === projected.prefixDigest)
    );
    const sessionId = borrow ? parentId : branch.id;
    const samePrefix = this.lastPrefixDigest.get(branch.id) === projected.prefixDigest ||
      (borrow && parentId !== null && this.lastPrefixDigest.get(parentId) === projected.prefixDigest);
    const measured = this.measurements.get(branch.id) ??
      (borrow && parentId !== null && samePrefix ? this.measurements.get(parentId) : undefined);
    let estimate = projected.tokenEstimate;
    if (measured && samePrefix) {
      // Settlement excludes cache reads. Reserve new wire content and a response allowance.
      const delta = this.tokensSinceMeasurement(branch, measured);
      if (delta !== undefined) {
        const suffix = housekeeping ? projected.context.messages.at(-1) : undefined;
        const incremental = delta + (suffix ? estimateWireTokens(suffix) : 0);
        estimate = Math.min(estimate, incremental + Math.max(64, measured.outputTokens));
      }
    }
    estimate = Math.max(64, estimate);
    const reserved = this.reserveModelBudget(branch, estimate, housekeeping);
    let message: AssistantMessage | undefined;
    let callStartedAt: number | null = null;
    try {
      // Last synchronous checks after budget reservation, including suffix calls
      // and checkpoints whose dependencies are no longer in the live window.
      const now = Date.now();
      const cards = projected.activeCardIds.map(id => this.store.getMemoryCard(id));
      if (cards.some(card => !card || card.status !== "active" || (card.expiresAt != null && card.expiresAt <= now))) {
        throw new RequestConflictError("Memory changed before model dispatch");
      }
      for (const id of projected.checkpointCardIds ?? []) {
        const card = this.store.getMemoryCard(id);
        if (!card || card.status !== "active" || (card.expiresAt != null && card.expiresAt <= now)) {
          throw new RequestConflictError("Checkpoint memory changed before model dispatch");
        }
      }
      if (projected.policyVersion !== undefined && projected.policyVersion !== this.requireIdentity().policyVersion) {
        throw new PolicyDeniedError("Policy changed before model dispatch");
      }
      const added = cards.flatMap(card => card?.secrecy ?? []).filter(scope => !branch.taint.includes(scope));
      if (added.length) input.branch = this.store.updateBranchTaint(branch.id, added);
      const configuredEffort = input.reasoningEffort ?? this.requireIdentity().config.reasoningEffort;
      const hasCustomCompactModel = role === "compact" && !!this.requireIdentity().config.roleModels?.compact;
      const reasoningEffort: ReasoningEffort | undefined =
        role === "compact" && !hasCustomCompactModel &&
        (configuredEffort === "xhigh" || configuredEffort === "max")
          ? "low"
          : configuredEffort;
      callStartedAt = Date.now();
      message = (await this.model.complete({
        ...input, role, sessionId,
        disableContinuation: housekeeping || borrow,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      })).message;
    } finally {
      if (!reserved) this.adjustLocalReservations(branch, -estimate);
      const reasoningTokens = (message?.usage as { reasoning?: number } | undefined)?.reasoning ?? 0;
      const usage = {
        inputTokens: message?.usage?.input ?? 0,
        outputTokens: message?.usage?.output ?? 0,
        cacheReadTokens: message?.usage?.cacheRead ?? 0,
        cacheWriteTokens: message?.usage?.cacheWrite ?? 0,
      };
      if (Object.values(usage).some((value) => !Number.isSafeInteger(value) || value < 0)) {
        this.store.settleBudget(branch.id, reserved, {
          inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0,
        });
        throw new BudgetExceededError("Invalid model usage");
      }
      this.store.settleBudget(branch.id, reserved, { ...usage, turns: message && !housekeeping ? 1 : 0 });
      if (message) {
        const usageAt = Date.now();
        if (!housekeeping && message.stopReason !== "error" && message.stopReason !== "aborted") {
          const total = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens;
          this.lastPrefixDigest.set(branch.id, projected.prefixDigest);
          if (branch.headEventId && total > 0) {
            this.measurements.set(branch.id, {
              lastActualInputTokens: total,
              lastMeasuredHeadEventId: branch.headEventId,
              lastMeasuredCheckpointEventId: branch.activeCheckpointEventId,
              outputTokens: usage.outputTokens,
            });
          }
        }
        const history = this.modelUsageHistory.get(branch.id) ?? [];
        history.push({ at: usageAt, reasoningTokens });
        this.modelUsageHistory.set(branch.id, history);
        const trace = this.forkTraces.get(branch.id);
        if (trace && !housekeeping) {
          const inference = trace.childInference;
          if (!this.recordedFirstChildCall.has(branch.id) &&
              message.stopReason !== "error" && message.stopReason !== "aborted") {
            this.recordedFirstChildCall.add(branch.id);
            trace.contextInheritance.firstCallInputTokens =
              usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
            trace.contextInheritance.firstCallCacheReadTokens = usage.cacheReadTokens;
            trace.contextInheritance.firstCallCacheWriteTokens = usage.cacheWriteTokens;
            trace.contextInheritance.firstCallUncachedInputTokens = usage.inputTokens;
          }
          inference.modelCalls++;
          inference.inputTokens += usage.inputTokens;
          inference.cacheReadTokens += usage.cacheReadTokens;
          inference.cacheWriteTokens += usage.cacheWriteTokens;
          inference.outputTokens += usage.outputTokens;
          inference.reasoningTokens += reasoningTokens;
          if (message.stopReason !== "toolUse" && message.stopReason !== "length") {
            trace.parentWait.completedAt = usageAt;
          }
        }
        for (const pendingBranchId of this.pendingForkConsumption.get(branch.id) ?? []) {
          const pendingTrace = this.forkTraces.get(pendingBranchId);
          if (pendingTrace && pendingTrace.parentWait.consumedAt === null) pendingTrace.parentWait.consumedAt = usageAt;
        }
        this.pendingForkConsumption.delete(branch.id);
        if (callStartedAt !== null) {
          for (const candidate of this.forkTraces.values()) {
            const child = this.store.getBranch(candidate.branchId);
            if (child?.parentBranchId !== branch.id || candidate.parentWait.effectiveMode !== "background" ||
                candidate.parentWait.startedAt === null) continue;
            const childStart = candidate.parentWait.startedAt;
            const childEnd = candidate.parentWait.completedAt ?? usageAt;
            candidate.parentWait.parentChildOverlapMs += Math.max(0, Math.min(usageAt, childEnd) - Math.max(callStartedAt, childStart));
          }
        }
        this.emit({
          type: "model_usage", at: usageAt, startedAt: callStartedAt ?? usageAt, branchId: branch.id, role, stopReason: message.stopReason, prefixDigest: projected.prefixDigest,
          ...usage, reasoningTokens, costUsd: message.usage?.cost?.total,
        });
      }
    }
    signal?.throwIfAborted();
    if (message.stopReason === "aborted") throw new ModelAbortedError(message.errorMessage || "Interrupted");
    if (message.stopReason === "error") throw new Error(message.errorMessage || "Model completion failed");
    return message;
  }

  private nearExecutionLimit(branch: BranchRecord, maxRounds: number, round: number, startedAt: number) {
    const identity = this.requireIdentity();
    const limits = this.runBudgetLimit ?? identity.budgetLimit;
    let bindingMaxTurns = Math.min(maxRounds, limits.maxTurns);
    let remaining = Math.min(maxRounds - round, limits.maxTurns - round);
    let deadline = Math.min(limits.deadlineAt ?? Infinity, identity.budgetLimit.deadlineAt ?? Infinity);
    if (this.identityId !== "id_self") {
      bindingMaxTurns = Math.min(bindingMaxTurns, identity.budgetLimit.maxTurns);
      remaining = Math.min(remaining, identity.budgetLimit.maxTurns - identity.budgetUsed.turns);
    }
    for (let row: BranchRecord | null = branch; row; row = row.parentBranchId ? this.requireBranch(row.parentBranchId) : null) {
      const baseline = this.identityId === "id_self" ? this.runBaselines.get(row.id)?.turns ?? 0 : 0;
      const limit = Math.min(row.budgetLimit.maxTurns, limits.maxTurns);
      bindingMaxTurns = Math.min(bindingMaxTurns, limit);
      remaining = Math.min(remaining, limit - (row.budgetUsed.turns - baseline));
      deadline = Math.min(deadline, row.budgetLimit.deadlineAt ?? Infinity);
    }
    const lowTurns = bindingMaxTurns >= 10 && remaining <= Math.max(3, Math.floor(bindingMaxTurns * 0.15));
    const lowTime = Number.isFinite(deadline) && deadline - Date.now() <= (deadline - startedAt) * 0.15;
    if (remaining > 0 && (lowTurns || lowTime)) return remaining;
  }

  private closeInterruptedTools(branch: BranchRecord, runId: string): void {
    for (const inv of this.store.listOpenToolInvocations(branch.id)) {
      if (inv.runId !== runId) continue;
      const assistant = this.store.getEvent(inv.assistantEventId)!;
      this.store.completeToolInvocation({
        invocationId: inv.id,
        runId,
        executionGeneration: inv.executionGeneration,
        status: "interrupted",
        synthetic: true,
        reason: "interrupted",
        secrecy: assistant.secrecy,
        audience: assistant.audience,
        resultMessage: {
          role: "toolResult",
          toolCallId: inv.toolCallId,
          toolName: inv.toolName,
          content: [{ type: "text", text: "Tool execution interrupted" }],
          isError: true,
          timestamp: Date.now(),
        },
      });
    }
  }

  /**
   * Drive a single branch until it answers, suspends, exhausts inline rounds, or is cancelled/split.
   */
  async runBranch(branchId: string, opts?: { maxRounds?: number; suspendBeforeToolExecution?: boolean; modelRef?: ModelRef }): Promise<EventRecord | null> {
    const initial = this.requireBranch(branchId);
    if (initial.lifecycleStatus !== "active") return null;
    const forkTrace = this.forkTraces.get(branchId);
    if (forkTrace && forkTrace.parentWait.startedAt === null) forkTrace.parentWait.startedAt = Date.now();

    if (this.store.listOpenToolInvocations(branchId).length === 0) {
      this.drainBranchInbox(branchId);
      // First turns and resumed foreground runs may lack a pre-user boundary.
      if (initial.role === "main" && initial.headEventId && !this.splitAnchors.has(branchId)) {
        this.splitAnchors.set(branchId, this.anchor(branchId).id);
      }
    }

    const controller = new AbortController();
    const deadlineAt = this.effectiveDeadlineAt(initial);
    let deadlineExceeded = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let lastAssistantEvent: EventRecord | null = null;
    let toolRounds = 0;
    let lengthContinuations = 0;
    let budgetWarned = false;
    const startedAt = Date.now();
    let touchedHeavyWork = false;
    let leaveSuspended = false;
    let auditPerformed = false;
    const unattendedMain = initial.role === "main" && this.isUnattendedTask(initial);
    let completed = false;
    let budgetFailure = false;
    const auditFingerprint = this.unattendedExitPolicy !== "none" && this.isUnattendedTask(initial) && this.workspaceRoot
      ? captureWorkspaceFingerprint(this.workspaceRootFor(initial), workspaceDeny(this.requireIdentity(), initial.capabilities))
      : undefined;
    if (this.processManager.hasRunningSessionForBranch(branchId)) {
      await this.reapBranchSessions(branchId, { releaseScratch: false });
    }
    const lease = this.store.acquireRunLease(branchId);
    const fencing = { runId: lease.runId, executionGeneration: lease.executionGeneration };
    try {
      this.abortControllers.set(branchId, controller);
      if (deadlineAt !== null) {
        const MAX_TIMEOUT_MS = 2_147_483_647;
        const armDeadlineTimer = (): void => {
          const remainingMs = deadlineAt - Date.now();
          if (remainingMs <= 0) {
            deadlineExceeded = true;
            controller.abort(new BudgetExceededError("Identity deadline exceeded"));
            return;
          }
          deadlineTimer = setTimeout(() => {
            deadlineTimer = undefined;
            if (Date.now() >= deadlineAt) {
              deadlineExceeded = true;
              controller.abort(new BudgetExceededError("Identity deadline exceeded"));
            } else {
              armDeadlineTimer();
            }
          }, Math.min(remainingMs, MAX_TIMEOUT_MS));
          deadlineTimer.unref?.();
        };
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          deadlineExceeded = true;
          throw new BudgetExceededError("Identity deadline exceeded");
        }
        armDeadlineTimer();
      }
      if (initial.role === "main") this.runBaselines.set(branchId, lease.branch.budgetUsed);
      this.emit({ type: "branch_status", branchId, role: lease.branch.role, runStatus: "running", goal: lease.branch.goal });
      const identity = this.requireIdentity();
      const maxRounds = opts?.maxRounds ?? Math.max(1, initial.budgetLimit.maxTurns);
      const appendStatus = (status: string, detail: string) => this.store.appendEvent({
        identityId: this.identityId, surfaceId: initial.surfaceId, branchId,
        kind: "status", payload: { status, detail }, secrecy: [],
        audience: this.requireSurface(initial.surfaceId).allowedScopes, evidenceKind: "execution_receipt", fencing,
      });
      const inflight = this.activeCompactions.get(branchId);
      if (inflight) {
        this.cancelBranchCompaction(branchId, "turn_started");
        await inflight;
      }
      let round = 0;
      for (; round < maxRounds; round++) {
        const branch = this.requireBranch(branchId);
        controller.signal.throwIfAborted();
        if (branch.lifecycleStatus !== "active") break;
        if (branch.activeRunId !== fencing.runId || branch.executionGeneration !== fencing.executionGeneration) break;

        if (this.hooks.beforeTurn) await this.hooks.beforeTurn(branch);

        const closed = this.store.listOpenToolInvocations(branchId).length === 0;
        if (closed) {
          this.drainBranchInbox(branchId);
          this.flushPendingCompaction(branchId);
          if (!budgetWarned) {
            const remaining = this.nearExecutionLimit(branch, maxRounds, round, startedAt);
            if (remaining !== undefined) {
              appendStatus("budget_warning", `Approaching execution limit (${remaining} turns remaining). Prioritize final verification and deliver your result before execution stops.`);
              budgetWarned = true;
            }
          }
        }

        let liveBranch = this.requireBranch(branchId);
        let projected = this.project(branchId);
        const canCompact = closed && (liveBranch.role === "main" || liveBranch.role === "work");
        const fenced = () => liveBranch.lifecycleStatus !== "active" || liveBranch.activeRunId !== fencing.runId ||
          liveBranch.executionGeneration !== fencing.executionGeneration;
        // The proactive suffix and foreground dispatch share a bounded retry
        // budget. Only a real overflow can authorize destructive recovery.
        let recoveries = 0;
        const refreshProjection = () => {
          liveBranch = this.requireBranch(branchId);
          if (!fenced()) projected = this.project(branchId);
        };
        const recoverOverflow = async () => {
          liveBranch = this.requireBranch(branchId);
          if (fenced() || !canCompact || recoveries >= 2 || this.store.listOpenToolInvocations(branchId).length) return false;
          const tighter = recoveries === 1;
          recoveries++;
          const recovered = await this.recoverContextOverflow(liveBranch, tighter, controller.signal);
          refreshProjection();
          return recovered;
        };
        if (this.autoCompactBackground && canCompact && !this.compactionCoolingDown(branchId, projected)) {
          const { softLimitTokens, hardLimit } = this.compactionLimits(liveBranch);
          const calibrated = this.calibratedContextTokens(liveBranch, projected);
          if (calibrated >= hardLimit || (calibrated >= softLimitTokens && round > 0)) {
            const mode = calibrated >= hardLimit ? "sync_hard_limit" : "sync_soft_limit";
            try {
              const committed = await this.tryCompact(branchId, { mode, signal: controller.signal });
              // A soft-limit plan can intentionally defer until the tail grows.
              if (!committed && mode === "sync_hard_limit") {
                throw new RequestConflictError("No eligible safe cut to compact on branch " + branchId);
              }
              if (committed) refreshProjection();
            } catch (error) {
              controller.signal.throwIfAborted();
              if (isContextOverflow(error)) {
                this.emit({ type: "compaction_discarded", branchId, reason: "context_overflow" });
                // A suffix can overflow while the original foreground prompt still fits.
                if (!await recoverOverflow()) this.backOffCompaction(branchId, projected, false);
              } else {
                if (!(error instanceof RequestConflictError || error instanceof StaleEpochError)) throw error;
                this.backOffCompaction(branchId, projected, false);
                this.emit({ type: "compaction_discarded", branchId, reason: error.message });
                refreshProjection();
              }
            }
          }
        }

        const dispatch = () => this.completeModel({
          branch: liveBranch,
          modelRef: opts?.modelRef ?? this.resolveModelRef(liveBranch.role),
          projected,
          signal: controller.signal,
          onStreamEvent: (streamEv) => {
            if (controller.signal.aborted) return;
            if (streamEv.type === "reset") {
              this.streamTextBuffers.delete(branchId);
            } else if (streamEv.type === "text_delta" && streamEv.delta) {
              const prev = this.streamTextBuffers.get(branchId) ?? "";
              const combined = prev + streamEv.delta;
              this.streamTextBuffers.set(
                branchId,
                combined.length > STREAM_TEXT_RING_MAX_CHARS
                  ? combined.slice(combined.length - STREAM_TEXT_RING_MAX_CHARS)
                  : combined,
              );
            }
            this.emit({
              type: "assistant_stream",
              branchId,
              kind: streamEv.type,
              ...(streamEv.type === "toolcall_start" ? { toolName: streamEv.name } : {}),
              ...("delta" in streamEv ? { delta: streamEv.delta } : {}),
              isForeground: this.store.getSurface(branch.surfaceId)?.foregroundBranchId === branchId,
            });
          },
        }, liveBranch.role);
        if (fenced()) return null;
        let message: AssistantMessage;
        for (;;) {
          try {
            message = await dispatch();
            break;
          } catch (error) {
            controller.signal.throwIfAborted();
            if (!isContextOverflow(error)) throw error;
            const recovered = await recoverOverflow();
            if (fenced()) return null;
            if (!recovered) throw error;
          }
        }
        controller.signal.throwIfAborted();
        this.streamTextBuffers.delete(branchId);

        // Re-check fencing after async model call (branch might have been cancelled while waiting!).
        const afterModel = this.requireBranch(branchId);
        if (
          afterModel.lifecycleStatus !== "active" ||
          afterModel.activeRunId !== fencing.runId ||
          afterModel.executionGeneration !== fencing.executionGeneration
        ) {
          return lastAssistantEvent;
        }

        const cooldown = this.compactionCooldowns.get(branchId);
        if (cooldown && cooldown.remainingTurns > 0) cooldown.remainingTurns--;
        const surface = this.requireSurface(afterModel.surfaceId);

        if (message.stopReason === "length") {
          const textOnly = message.content.filter(b => b.type === "text" && b.text.trim().length > 0);
          if (textOnly.length > 0) {
            lastAssistantEvent = this.store.appendEvent({
              identityId: this.identityId,
              surfaceId: surface.id,
              branchId,
              kind: "assistant",
              payload: { message: { ...message, content: textOnly }, recalledCardIds: projected.recalledCardIds },
              secrecy: afterModel.taint.length ? afterModel.taint : surface.allowedScopes,
              audience: surface.allowedScopes,
              evidenceKind: "model_inference",
              fencing,
            });
          }
          if (++lengthContinuations > 3) throw new Error("Model output repeatedly truncated at maxTokens limit");
          appendStatus("output_truncated", "Previous response hit the output token limit before completing (any incomplete tool calls were discarded). Continue from where you stopped.");
          continue;
        }

        lengthContinuations = 0;
        const calls = message.content.filter((b): b is ToolCall => b.type === "toolCall");

        if (calls.length === 0) {
          lastAssistantEvent = this.store.appendEvent({
            identityId: this.identityId,
            surfaceId: surface.id,
            branchId,
            kind: "assistant",
            payload: { message, recalledCardIds: projected.recalledCardIds },
            secrecy: afterModel.taint.length ? afterModel.taint : surface.allowedScopes,
            audience: surface.allowedScopes,
            evidenceKind: "model_inference",
            fencing,
          });
          this.emit({
            type: "assistant_message",
            branchId,
            eventId: lastAssistantEvent.id,
            text: extractAssistantText(message),
            isForeground: surface.foregroundBranchId === branchId,
          });
          if (afterModel.role === "work" && this.drainBranchInbox(branchId, ["steer"]).deliveredItems.length) {
            continue;
          }
          if (afterModel.role === "main" && await this.drainTaskForkDeliveries(afterModel, controller.signal)) {
            continue;
          }
          if (!auditPerformed && afterModel.role === "main" && auditFingerprint && this.unattendedExitPolicy !== "none") {
            const changed = this.workPatches(afterModel).length > 0 || detectWorkspaceEscape(
              auditFingerprint, captureWorkspaceFingerprint(this.workspaceRootFor(afterModel), workspaceDeny(this.requireIdentity(), afterModel.capabilities)),
            ).escaped;
            if (changed) {
              auditPerformed = true;
              if (await this.runUnattendedAudit(afterModel, controller.signal)) continue;
            }
          }
          if (unattendedMain && afterModel.role === "main") {
            const { notices, artifactRefs } = this.consumeShellExitNotices(afterModel);
            if (notices.length) {
              this.store.appendEvent({
                identityId: this.identityId, surfaceId: surface.id, branchId, kind: "status",
                payload: { status: "shell_exit", detail: notices.join("\n") },
                secrecy: branchSecrecy(afterModel), audience: surface.allowedScopes,
                evidenceKind: "execution_receipt", artifactRefs, fencing,
              });
              continue;
            }
          }
          break;
        }

        const replaySafeByToolName: Record<string, boolean> = {};
        for (const call of calls) {
          replaySafeByToolName[call.name] = this.tools.getDefinition(call.name)?.replaySafe === true;
        }

        if (calls.some(call => call.name === "fork")) {
          this.preCallAnchors.set(branchId, this.store.createAnchor(branchId).id);
        }
        const opened = this.store.openToolGroup({
          identityId: this.identityId,
          surfaceId: surface.id,
          branchId,
          assistantMessage: message,
          recalledCardIds: projected.recalledCardIds,
          secrecy: afterModel.taint.length ? afterModel.taint : surface.allowedScopes,
          audience: surface.allowedScopes,
          runId: fencing.runId,
          executionGeneration: fencing.executionGeneration,
          replaySafeByToolName,
        });
        lastAssistantEvent = opened.assistantEvent;

        // Suspend foreground branch while tools are in flight ("main直接挂起，用户有请求再split")
        this.store.updateBranchRunStatus(branchId, "suspended", fencing);
        this.emit({ type: "branch_status", branchId, role: afterModel.role, runStatus: "suspended", goal: afterModel.goal });

        if (opts?.suspendBeforeToolExecution) {
          // Test hook: leave branch cleanly suspended with open tool invocations so callers can test
          // concurrent user split / reverse-order tool completion (T04)!
          leaveSuspended = true;
          return lastAssistantEvent;
        }

        toolRounds++;
        const lastGroupInvocationId = opened.invocations.at(-1)?.id;
        const isolatedForks = this.forkSurface === "v1" && isIsolatedWorktree(this.workWorkspaceMode)
          ? opened.invocations.filter(inv => inv.toolName === "fork" && inv.arguments.mode !== "background")
          : [];
        if (isolatedForks.length >= 2) {
          const group = new IsolatedForkGroup(isolatedForks.length, entry => {
            const branch = this.requireBranch(entry.branchId);
            const proposal = entry.proposal;
            if (!proposal) return undefined;
            const parts = proposal.items.flatMap(item => {
              if (item.kind !== "patch" || !item.patchDraft) return [];
              const bytes = item.patchDraft.stagedArtifactId
                ? this.store.readArtifactBytes(item.patchDraft.stagedArtifactId)
                : null;
              return [`--- ${item.patchDraft.operation} ${item.patchDraft.relativePath} ---`, bytes?.toString("utf8") ?? "(deleted or binary content)"];
            });
            if (!parts.length) return undefined;
            const patchPaths = proposal.items.flatMap(it => it.kind === "patch" && it.patchDraft ? [it.patchDraft.relativePath] : []);
            return this.store.createArtifact({
              identityId: branch.identityId, branchId: branch.id, eventId: branch.headEventId, kind: "patch_diff",
              path: patchPaths.length ? patchPaths.join("\n") : null,
              content: parts.join("\n"), secrecy: branchSecrecy(branch), evidenceKind: "tool_observation",
            }).id;
          }, controller.signal);
          await Promise.all(isolatedForks.map(async inv => {
            try {
              await this.executeInvocation(branchId, inv, fencing, controller.signal, group, inv.id === lastGroupInvocationId);
            } finally {
              await group.register(inv.id, { branchId: inv.id, proposal: null, patchPaths: [] });
            }
          }));
          const siblingTraces = group.completedEntries
            .map(entry => this.forkTraces.get(entry.branchId))
            .filter((trace): trace is ForkTraceTelemetry => !!trace);
          for (const first of siblingTraces) {
            for (const second of siblingTraces) {
              if (first === second || first.parentWait.startedAt === null || second.parentWait.startedAt === null ||
                  first.parentWait.completedAt === null || second.parentWait.completedAt === null) continue;
              const overlap = Math.max(0, Math.min(first.parentWait.completedAt, second.parentWait.completedAt) -
                Math.max(first.parentWait.startedAt, second.parentWait.startedAt));
              first.parentWait.parentChildOverlapMs = Math.max(first.parentWait.parentChildOverlapMs, overlap);
            }
          }
          const isolatedIds = new Set(isolatedForks.map(inv => inv.id));
          for (const inv of opened.invocations) {
            if (isolatedIds.has(inv.id)) continue;
            controller.signal.throwIfAborted();
            if (inv.toolName === "write" || inv.toolName === "edit" || inv.toolName === "bash" || inv.toolName === "bash_session") {
              touchedHeavyWork = true;
            }
            await this.executeInvocation(branchId, inv, fencing, controller.signal, undefined, inv.id === lastGroupInvocationId);
          }
        } else {
          for (let i = 0; i < opened.invocations.length; i++) {
            controller.signal.throwIfAborted();
            const inv = opened.invocations[i]!;
            if (this.forkSurface === "v2" && inv.toolName === "branch" && inv.arguments.action === "wait") {
              const waitBatch: ToolInvocationRecord[] = [inv];
              while (i + 1 < opened.invocations.length) {
                const next = opened.invocations[i + 1]!;
                if (next.toolName === "branch" && next.arguments.action === "wait") {
                  waitBatch.push(next);
                  i++;
                } else {
                  break;
                }
              }
              const awaitedIds = waitBatch
                .map(w => (typeof w.arguments.branchId === "string" && w.arguments.branchId.trim() ? w.arguments.branchId : null))
                .filter((id): id is string => id !== null);
              const waitGroup = new TurnBranchWaitGroup(awaitedIds, this.branchWaitYieldMs);
              await Promise.all(
                waitBatch.map(wInv =>
                  this.executeInvocation(
                    branchId,
                    wInv,
                    fencing,
                    controller.signal,
                    undefined,
                    wInv.id === lastGroupInvocationId,
                    waitGroup,
                  ),
                ),
              );
              continue;
            }
            if (inv.toolName === "write" || inv.toolName === "edit" || inv.toolName === "bash" || inv.toolName === "bash_session") {
              touchedHeavyWork = true;
            }
            await this.executeInvocation(branchId, inv, fencing, controller.signal, undefined, inv.id === lastGroupInvocationId);
          }
        }

        const v2Progress = this.v2ChildProgress.get(branchId);
        if (v2Progress) {
          v2Progress.turnsCompleted++;
          if (v2Progress.consecutiveToolErrors >= 2) {
            this.notifyV2ParentWaiters(afterModel.parentBranchId);
          }
        }

        controller.signal.throwIfAborted();
        const afterTools = this.requireBranch(branchId);
        if (
          afterTools.lifecycleStatus !== "active" ||
          afterTools.activeRunId !== fencing.runId ||
          afterTools.executionGeneration !== fencing.executionGeneration
        ) {
          return lastAssistantEvent;
        }

        this.store.updateBranchRunStatus(branchId, "running", fencing);

        // If foreground stayed unsplit, check if heavy work should remain running until completion
        // and clean up foreground on completion below.
        if (
          afterTools.role === "main" &&
          (toolRounds > identity.config.inlineReadMaxRounds || touchedHeavyWork)
        ) {
          // Mark as heavy so post-completion cleanup can archive into a work proposal if still foreground.
          touchedHeavyWork = true;
        }
      }

      if (round >= maxRounds) throw new BudgetExceededError(`Turn limit (${maxRounds}) exceeded for ${branchId}`);
      const finalBranch = this.requireBranch(branchId);
      if (
        finalBranch.lifecycleStatus === "active" &&
        finalBranch.activeRunId === fencing.runId &&
        finalBranch.executionGeneration === fencing.executionGeneration
      ) {
        await this.reapBranchSessions(branchId, {
          releaseScratch: finalBranch.role === "work" || this.isUnattendedTask(finalBranch),
        });
        controller.signal.throwIfAborted();
        this.store.updateBranchRunStatus(branchId, "idle", fencing);
        this.emit({ type: "branch_status", branchId, role: finalBranch.role, runStatus: "idle", goal: finalBranch.goal });
        // If this was a foreground branch that ended up doing heavy work with no user interruption,
        // auto-propose staged patches if any and keep the anchor clean for optional post-hoc split.
        const currentSurface = this.requireSurface(finalBranch.surfaceId);
        if (initial.role === "main" && finalBranch.role === "work" && lastAssistantEvent?.id === finalBranch.headEventId) {
          const patches = this.workPatches(finalBranch);
          if (toolRounds > 0 || patches.length) this.packageWorkProposal(finalBranch, patches);
        }
        if (
          currentSurface.foregroundBranchId === branchId &&
          this.workspaceRoot && finalBranch.workspaceMode !== "direct" && touchedHeavyWork &&
          (this.getPreWorkAnchor(branchId) || isIsolatedWorktree(finalBranch.workspaceMode))
        ) {
          const summary = lastAssistantEvent
            ? conciseSummary(extractAssistantText((lastAssistantEvent.payload as { message: AssistantMessage }).message))
            : "";
          this.proposeForegroundPatches(finalBranch, summary || "Work completed");
        }
        // Finished workers have no next turn to benefit from a new compaction.
        this.flushPendingCompaction(branchId);
        if (
          this.autoCompactBackground && this.autoCompactOnIdle &&
          finalBranch.role === "main" && currentSurface.foregroundBranchId === branchId &&
          this.store.listOpenToolInvocations(branchId).length === 0
        ) {
          this.maybeScheduleBackgroundCompaction(branchId);
        }
        completed = true;
      }
      return lastAssistantEvent;
    } catch (error) {
      budgetFailure = error instanceof BudgetExceededError ||
        deadlineExceeded ||
        controller.signal.reason instanceof BudgetExceededError;
      if (error instanceof BudgetExceededError) throw error;
      if (deadlineExceeded || controller.signal.reason instanceof BudgetExceededError) {
        throw controller.signal.reason instanceof BudgetExceededError
          ? controller.signal.reason
          : new BudgetExceededError("Identity deadline exceeded");
      }
      if (!controller.signal.aborted && !(error instanceof ModelAbortedError)) throw error;
      this.emit({
        type: "turn_interrupted",
        branchId,
        reason: error instanceof Error ? error.message : "Interrupted",
      });
      return null;
    } finally {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      if (!leaveSuspended && this.forkSurface === "v2" && (budgetFailure || (unattendedMain && !completed))) {
        // Cleanup is not a report: even children no longer visible under live IFC must be stopped.
        const activeKids = this.store.listBranches(this.identityId, { role: "work" })
          .filter(c => c.parentBranchId === branchId && this.isV2ModelChild(c) && this.isV2ChildRunning(c));
        await Promise.allSettled(activeKids.map(kid => this.finalizeV2ChildBranch(kid, "revoked")));
      }
      if (this.abortControllers.get(branchId) === controller) {
        this.abortControllers.delete(branchId);
        this.runBaselines.delete(branchId);
        if (!leaveSuspended) this.clearTurnAnchors(branchId);
      }
      const current = this.store.getBranch(branchId);
      const trace = this.forkTraces.get(branchId);
      if (trace && trace.parentWait.completedAt === null) trace.parentWait.completedAt = Date.now();
      const ownsFence = Boolean(current && current.activeRunId === lease.runId && current.executionGeneration === lease.executionGeneration);
      if (!leaveSuspended && current && (ownsFence || current.lifecycleStatus === "cancelled")) {
        try {
          await this.reapBranchSessions(branchId, {
            releaseScratch: current.role === "work" || this.isUnattendedTask(current),
          });
          if (ownsFence) {
            this.closeInterruptedTools(current, lease.runId);
            if (budgetFailure) this.salvageForegroundWork(this.requireBranch(branchId));
          }
        } finally {
          if (ownsFence) {
            this.store.updateBranchRunStatus(branchId, "idle", fencing);
            this.emit({ type: "branch_status", branchId, role: current.role, runStatus: "idle", goal: current.goal });
          }
        }
      }
    }
  }

  private allowsExternalFile(branch: BranchRecord, path: string, forWrite = false): boolean {
    const identity = this.requireIdentity();
    const { revokedScopes } = identity;
    const modeAllowed = forWrite
      ? branch.workspaceMode === "direct"
      : branch.workspaceMode === "direct" || isIsolatedWorktree(branch.workspaceMode);
    if (!modeAllowed || hasStaleShellAccess(branch, revokedScopes) ||
        revokedScopes.some(tag => tag.startsWith("path:"))) return false;
    const resolved = resolve(path);
    for (let current = resolved; current !== dirname(current); current = dirname(current)) {
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
    }
    if (branch.workspaceMode !== "direct" && this.workspaceRoot !== null) {
      const targets = [resolved];
      try {
        const canonicalTarget = realpathSync(resolved);
        if (canonicalTarget !== resolved) targets.push(canonicalTarget);
      } catch {
        // Non-existent path: lexical check suffices after rejecting ancestor symlinks above.
      }
      for (const logicalRoot of this.logicalWorkspaceRoots()) {
        for (const target of targets) {
          const relToLogical = relative(logicalRoot, target);
          if (!relToLogical || relToLogical === "." ||
              (relToLogical !== ".." && !relToLogical.startsWith(".." + sep) && !isAbsolute(relToLogical))) {
            return false;
          }
        }
      }
    }
    const { capabilities, deny } = this.worktreeOptions(branch);
    if (!capabilities.some(cap => cap.kind === "exec.bash" && cap.network && !cap.allow && !cap.deny?.length)) return false;
    const neededKind = forWrite ? "fs.write" : "fs.read";
    if (!capabilities.some(cap => cap.kind === neededKind && cap.roots.includes("."))) return false;
    // Apply deny rules across every prefix, suffix, and subpath of the external path.
    const parts = resolved.slice(1).split("/").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part === "auth.json" || part === ".private" || part === ".ithaca") return false;
      for (let j = i; j < parts.length; j++) {
        if (!allowsPath(parts.slice(i, j + 1).join("/"), ["."], deny)) return false;
      }
    }
    return true;
  }

  private readArtifact(branch: BranchRecord, id: string) {
    const artifact = this.store.getArtifact(id);
    const identity = this.requireIdentity();
    const surface = this.requireSurface(branch.surfaceId);
    if (!artifact || artifact.identityId !== this.identityId ||
        !this.policy.canFlow(artifact.secrecy, surface.allowedScopes, identity.revokedScopes) ||
        !this.policy.canFlow(artifact.secrecy, branch.secrecyCeiling, identity.revokedScopes)) {
      throw new PolicyDeniedError("Artifact unavailable");
    }
    if (artifact.path) {
      const readCaps = this.worktreeOptions(branch).capabilities;
      for (const entryPath of artifact.path.split("\n").filter(Boolean)) {
        const external = isAbsolute(entryPath);
        if (external) {
          if (!this.allowsExternalFile(branch, entryPath, false)) {
            throw new PolicyDeniedError("Artifact unavailable");
          }
        } else if (!readCaps.some(cap =>
          cap.kind === "fs.read" && allowsPath(entryPath, cap.roots, cap.deny ?? []))) {
          throw new PolicyDeniedError("Artifact unavailable");
        }
      }
    }
    const bytes = this.store.readArtifactBytes(id);
    if (!bytes || bytes.includes(0) || !isUtf8(bytes)) throw new PolicyDeniedError("Expected a UTF-8 text artifact");
    return { content: bytes.toString("utf8"), secrecy: artifact.secrecy };
  }

  private async executeInvocation(
    branchId: string,
    inv: ToolInvocationRecord,
    fencing: { runId: string; executionGeneration: number },
    signal: AbortSignal,
    forkGroup?: IsolatedForkGroup,
    emitGroupHud = true,
    branchWaitGroup?: TurnBranchWaitGroup,
  ): Promise<void> {
    const branch = this.requireBranch(branchId);
    if (
      branch.lifecycleStatus !== "active" ||
      branch.activeRunId !== fencing.runId ||
      branch.executionGeneration !== fencing.executionGeneration
    ) {
      return;
    }

    const def = this.tools.getDefinition(inv.toolName);
    const rawArgs = def ? stripNullOptionalToolArgs(def.tool.parameters, inv.arguments) : inv.arguments;
    this.emit({ type: "tool_started", branchId, toolName: inv.toolName, invocationId: inv.id });
    if (inv.toolName === "bash" || inv.toolName === "bash_session") {
      this.shellStats.totalBashCalls++;
      if (typeof rawArgs.sessionId === "string") this.shellStats.continuations++;
    }
    signal.throwIfAborted();
    const identity = this.requireIdentity();
    const surface = this.requireSurface(branch.surfaceId);
    const allowedTools = this.effectiveToolsForBranch(branch).map((t) => t.name);

    let resultText = "";
    let images: ImageContent[] = [];
    let isError = false;
    let artifactRefs: string[] = [];

    if (!def || !allowedTools.includes(inv.toolName)) {
      resultText = `Tool ${inv.toolName} is not available for role ${branch.role}`;
      isError = true;
    } else {
      const branchRoot = resolve(this.workspaceRootFor(branch));
      const logicalRoots = this.logicalWorkspaceRoots();
      const normalized = normalizeFileToolArgs(inv.toolName, rawArgs, branchRoot, logicalRoots);
      const { externalAbsolutePath } = normalized;
      const skill = inv.toolName === "read" && externalAbsolutePath
        ? this.skillsFor({ branch, identity, surface })?.external.get(externalAbsolutePath) : undefined;
      const forWrite = inv.toolName === "write" || inv.toolName === "edit";
      const externalFile = !skill && externalAbsolutePath && ["read", "write", "edit"].includes(inv.toolName)
        ? resolve(externalAbsolutePath) : undefined;
      const useExternal = externalFile && allowedTools.includes("bash") &&
        this.allowsExternalFile(branch, externalFile, forWrite);
      const filePath = skill?.path ?? (useExternal ? externalFile : undefined);
      const effectiveArgs = filePath ? { ...rawArgs, path: filePath } : normalized.effectiveArgs;
      const shellSessionId = typeof effectiveArgs.sessionId === "string" ? effectiveArgs.sessionId : undefined;
      const targetBranchId = inv.toolName === "branch" && typeof effectiveArgs.branchId === "string"
        ? effectiveArgs.branchId
        : undefined;
      const targetBranchRecord = targetBranchId ? this.store.getBranch(targetBranchId) : null;
      const targetBranchSnapshot: BranchControlAuthSnapshot | undefined = targetBranchRecord
        ? {
            branchId: targetBranchRecord.id,
            identityId: targetBranchRecord.identityId,
            surfaceId: targetBranchRecord.surfaceId,
            parentBranchId: targetBranchRecord.parentBranchId,
            secrecy: branchSecrecy(targetBranchRecord),
            lifecycleStatus: targetBranchRecord.lifecycleStatus,
            runStatus: targetBranchRecord.runStatus,
          }
        : undefined;
      const policyDecision = this.policy.authorizeToolCall({
        ...(shellSessionId && (inv.toolName === "bash" || inv.toolName === "bash_session")
          ? { shellSession: this.processManager.getAuthSnapshot(shellSessionId) } : {}),
        ...(targetBranchSnapshot ? { targetBranch: targetBranchSnapshot } : {}),
        branch,
        identity,
        surface,
        toolName: inv.toolName,
        arguments: useExternal ? { ...effectiveArgs, path: "." } : effectiveArgs,
      });
      const hookDecision =
        policyDecision.kind === "allow" && this.hooks.beforeTool
          ? await this.hooks.beforeTool({ branch, toolName: inv.toolName, arguments: effectiveArgs })
          : policyDecision;

      if (hookDecision.kind === "block") {
        resultText = externalAbsolutePath
          ? allowedTools.includes("bash")
            ? `Path "${externalAbsolutePath}" is outside workspace root (${branchRoot}); file tool "${inv.toolName}" only accepts paths inside ${branchRoot}. Use bash for paths outside ${branchRoot}.`
            : `Path "${externalAbsolutePath}" is outside workspace root (${branchRoot}).`
          : hookDecision.reason;
        isError = true;
      } else if (hookDecision.kind === "defer_to_branch") {
        resultText = `Action deferred to ${hookDecision.role} branch: ${hookDecision.request.query}`;
        isError = true;
      } else {
        // A tool hook may have yielded while the user revoked access.
        const currentBranch = this.requireBranch(branchId);
        const authorizedFile = useExternal && this.allowsExternalFile(currentBranch, externalFile, forWrite)
          ? externalFile : undefined;
        const workspace = this.makeWorkspace(currentBranch, authorizedFile);
        const ctx: ToolRuntimeContext = {
          branch: currentBranch,
          surface,
          identity: this.requireIdentity(),
          workspace,
          skillContent: skill?.content,
          store: this.store,
          signal,
          processManager: this.processManager,
          shellSurface: this.shellSurface,
          forkSurface: this.forkSurface,
          defaultYieldMs: this.defaultYieldMs,
          enableScratch: this.enableScratch,
          deadlineAt: this.effectiveDeadlineAt(branch),
          shellWorkspaceRoot: (targetBranch, workspace) => this.shellWorkspaceRoot(targetBranch, workspace),
          wrapCommand: (targetBranch, command, workspaceRoot) => this.shellWrap(targetBranch, command, workspaceRoot),
          readArtifact: id => this.readArtifact(branch, id),
          onBranchRequest: async (branchArgs) =>
            this.handleBranchControlRequest(currentBranch, inv.id, branchArgs, signal, branchWaitGroup),
          onForkRequest: async ({ goal, scopePaths, deliverPaths, context, mode = "foreground" }) => {
            const requestedAt = Date.now();
            const parentUsage = this.modelUsageHistory.get(branch.id) ?? [];
            const preAnchorId = this.preCallAnchors.get(branchId);
            if (!preAnchorId) throw new RequestConflictError("Missing pre-call anchor for fork()");
            if (this.forkSurface === "v2" && this.workWorkspaceMode !== "direct") {
              const child = this.fork(preAnchorId, {
                role: "work",
                goal,
                workspaceMode: this.workWorkspaceMode,
                worldSource: "parent_live",
                contextMode: context === "fresh" ? "fresh" : "inherit",
                initialRunStatus: "queued",
                stagedMode: true,
              });
              this.v2ManagedChildren.add(child.id);
              const trace = this.forkTraces.get(child.id);
              if (trace) {
                trace.parentWait.origin = "model_voluntary";
                trace.parentWait.requestedMode = "background";
                trace.parentWait.effectiveMode = "background";
                trace.parentWait.requestedAt = requestedAt;
                trace.parentWait.queuedAt = child.createdAt;
                trace.parentWait.preForkParentCalls = parentUsage.length;
                trace.parentWait.preForkParentReasoningTokens = parentUsage.reduce((total, item) => total + item.reasoningTokens, 0);
              }
              const childContextEvent = child.headEventId
                ? this.store.getAncestry(child.headEventId).findLast(event => event.kind === "fork_context")
                : undefined;
              const childContext = childContextEvent?.payload as ForkContextPayload | undefined;
              if (isIsolatedWorktree(child.workspaceMode) && !childContext?.bwrapRemapped) {
                this.workspaceEscapeBaselines.set(child.id, {
                  before: captureWorkspaceFingerprint(this.requireWorkspaceRoot(), workspaceDeny(this.requireIdentity(), child.capabilities)),
                  deny: workspaceDeny(this.requireIdentity(), child.capabilities),
                });
              }
              void this.launchV2ChildWork(child);
              if (trace) trace.parentWait.parentBlockedMs = Date.now() - requestedAt;
              return { branchId: child.id, status: "running", workspaceMode: child.workspaceMode };
            }
            const normalizedScopes = normalizeScopePathsForWorkspace(scopePaths, this.workspaceRootFor(branch), this.logicalWorkspaceRoots());
            const requestedCapabilities: Capability[] | undefined = normalizedScopes?.length
              ? [
                  { kind: "fs.read", roots: normalizedScopes },
                  { kind: "exec.bash", network: true },
                  { kind: "fs.write", roots: normalizedScopes, mode: "stage_patch" },
                  { kind: "branch.fork", allowedRoles: ["work"], maxDepth: Math.max(0, branch.budgetLimit.maxDepth - 1) },
                ]
              : undefined;
            const child = this.fork(preAnchorId, {
              role: "work",
              goal,
              requestedCapabilities,
              workspaceMode: this.workWorkspaceMode,
              worldSource: "parent_live",
              deliverPaths,
              contextMode: context,
            });
            const trace = this.forkTraces.get(child.id);
            if (trace) {
              trace.parentWait.origin = "model_voluntary";
              trace.parentWait.requestedMode = mode;
              trace.parentWait.effectiveMode = child.workspaceMode === "direct" ? "foreground" : mode;
              trace.parentWait.requestedAt = requestedAt;
              trace.parentWait.queuedAt = child.createdAt;
              trace.parentWait.preForkParentCalls = parentUsage.length;
              trace.parentWait.preForkParentReasoningTokens = parentUsage.reduce((total, item) => total + item.reasoningTokens, 0);
            }
            const childContextEvent = child.headEventId ? this.store.getAncestry(child.headEventId).findLast(event => event.kind === "fork_context") : undefined;
            const childContext = childContextEvent?.payload as ForkContextPayload | undefined;
            const holdAutoJoin = !!forkGroup && mode !== "background" && isIsolatedWorktree(child.workspaceMode);
            if (holdAutoJoin) this.autoJoinHeldBranches.add(child.id);
            if (isIsolatedWorktree(child.workspaceMode) && !childContext?.bwrapRemapped) {
              this.workspaceEscapeBaselines.set(child.id, {
                before: captureWorkspaceFingerprint(this.requireWorkspaceRoot(), workspaceDeny(this.requireIdentity(), child.capabilities)),
                deny: workspaceDeny(this.requireIdentity(), child.capabilities),
              });
            }
            if (mode === "foreground" || child.workspaceMode === "direct") {
              const interrupt = () => this.abortActiveTurn(
                child.id,
                signal.reason instanceof Error ? signal.reason : "Interrupted by user",
              );
              signal.addEventListener("abort", interrupt, { once: true });
              this.foregroundForks.add(child.id);
              try {
                signal.throwIfAborted();
                const answer = await this.runBranch(child.id);
                this.recordWorkspaceEscape(child.id);
                this.cancelBranchCompaction(child.id, "work_completed");
                signal.throwIfAborted();
                if (!answer || (answer.payload as { message: AssistantMessage }).message.stopReason === "toolUse") {
                  if (forkGroup) await forkGroup.register(inv.id, { branchId: child.id, proposal: null, patchPaths: [] });
                  return { branchId: child.id, status: "interrupted" };
                }
                let proposal: ProposalRecord | null = null;
                if (this.autoDistillBackground) proposal = await this.distill(child.id);
                else if (this.autoProposeBackground) {
                  const completedChild = this.requireBranch(child.id);
                  const patches = this.workPatches(completedChild);
                  if (patches.length) proposal = this.packageWorkProposal(completedChild, patches);
                  else removeWorktree(completedChild, this.store);
                }
                let stagedDiffArtifactId: string | undefined;
                let joinStatus: string | null = null;
                if (forkGroup) {
                  const patches = proposal?.items.flatMap(item => item.kind === "patch" && item.patchDraft ? [item.patchDraft.relativePath] : []) ?? [];
                  const groupResult = await forkGroup.register(inv.id, { branchId: child.id, proposal, patchPaths: patches });
                  stagedDiffArtifactId = groupResult.stagedDiffArtifactId;
                  if (!groupResult.contending && proposal?.status === "open" && this.proposalJoinMode === "auto_clean") {
                    const targetBranchId = this.requireSurface(proposal.surfaceId).foregroundBranchId;
                    if (targetBranchId) {
                      try {
                        proposal = this.join({
                          proposalId: proposal.id, targetBranchId, requestId: "auto-join:" + proposal.id,
                          selections: proposal.items.map(item => ({ itemId: item.itemId, action: "accept" })),
                        }, true).proposal;
                      } catch (error) {
                        const current = this.store.getProposal(proposal.id);
                        if (current) proposal = current;
                        if (!current || current.status === "open") {
                          this.emit({
                            type: "proposal_held", surfaceId: proposal.surfaceId, proposalId: proposal.id,
                            reason: error instanceof Error ? error.message : String(error),
                          });
                        }
                      }
                      joinStatus = this.store.getProposal(proposal.id)?.status ?? null;
                    }
                  }
                }
                const revoked = this.requireIdentity().revokedScopes;
                if (!this.policy.canFlow(answer.secrecy, surface.allowedScopes, revoked) ||
                    !this.policy.canFlow(answer.secrecy, branch.secrecyCeiling, revoked)) {
                  throw new PolicyDeniedError("Branch report unavailable");
                }
                const patchCount = proposal ? proposal.items.filter((it) => it.kind === "patch").length : undefined;
                const report = this.forkReport(answer, proposal);
                if (trace) {
                  trace.parentWait.parentBlockedMs = Date.now() - requestedAt;
                  trace.publication.reportChars = report.summary.length;
                  trace.publication.proposalId = proposal?.id ?? null;
                  trace.publication.patchDraftCount = patchCount ?? 0;
                  trace.publication.acceptedPatchCount = proposal?.items.filter(item => item.kind === "patch" &&
                    (item.decision === "accepted" || item.decision === "already_satisfied")).length ?? 0;
                  trace.publication.joinStatus = joinStatus ?? proposal?.status ?? null;
                }
                const pending = this.pendingForkConsumption.get(branch.id) ?? [];
                pending.push(child.id);
                this.pendingForkConsumption.set(branch.id, pending);
                if (trace) trace.parentWait.deliveredAt = Date.now();
                return {
                  branchId: child.id,
                  status: "completed",
                  ...report,
                  taintAdded: answer.secrecy,
                  workspaceMode: child.workspaceMode,
                  ...(patchCount !== undefined ? { patchCount } : {}),
                  ...(stagedDiffArtifactId ? { stagedDiffArtifactId } : {}),
                };
              } catch (error) {
                const failedBranch = this.store.getBranch(child.id);
                if (failedBranch && isIsolatedWorktree(failedBranch.workspaceMode)) {
                  await this.reapBranchSessions(child.id);
                  if (failedBranch.lifecycleStatus !== "active") {
                    removeWorktree(failedBranch, this.store);
                  }
                }
                throw error;
              } finally {
                this.recordWorkspaceEscape(child.id);
                if (holdAutoJoin) this.autoJoinHeldBranches.delete(child.id);
                signal.removeEventListener("abort", interrupt);
                this.foregroundForks.delete(child.id);
              }
            }
            if (forkGroup) await forkGroup.register(inv.id, { branchId: child.id, proposal: null, patchPaths: [] });
            void this.launchBackgroundWork(child.id);
            if (trace) trace.parentWait.parentBlockedMs = Date.now() - requestedAt;
            return { branchId: child.id, status: "running" };
          },
        };
        signal.throwIfAborted();
        const execResult = await def.execute(effectiveArgs, ctx);
        signal.throwIfAborted();
        if (ctx.deadlineAt != null && Date.now() >= ctx.deadlineAt) {
          throw new BudgetExceededError("Identity deadline exceeded");
        }
        resultText = execResult.text;
        const yieldedSession = resultText.match(/\[sessionId: (sh_[a-zA-Z0-9]+)\]/)?.[1];
        if ((inv.toolName === "bash" || inv.toolName === "bash_session") && yieldedSession && !this.yieldedSessionIds.has(yieldedSession)) {
          this.yieldedSessionIds.add(yieldedSession);
          this.shellStats.yieldedSessions = this.yieldedSessionIds.size;
        }
        if (execResult.images?.length && (this.model.supportsImages?.(this.resolveModelRef(branch.role)) ?? true)) {
          images = execResult.images;
        }
        isError = execResult.isError;
        artifactRefs = execResult.artifactRefs ?? [];
        const exits = this.consumeShellExitNotices(branch);
        if (exits.notices.length) resultText += "\n" + exits.notices.join("\n");
        artifactRefs = [...artifactRefs, ...exits.artifactRefs];
        const childProgress = this.v2ChildProgress.get(branchId);
        if (childProgress) {
          if ((inv.toolName === "write" || inv.toolName === "edit") && !isError && typeof effectiveArgs.path === "string" && !isAbsolute(effectiveArgs.path)) {
            childProgress.modifiedFiles.add(effectiveArgs.path);
          }
          if (inv.toolName === "bash" || inv.toolName === "bash_session") {
            const exitMatch = /\[exit code: (\d+)\]/.exec(resultText);
            const code = exitMatch ? exitMatch[1]! : (isError ? "err" : "0");
            childProgress.lastToolSummary = `bash exit ${code}`;
          } else {
            childProgress.lastToolSummary = `${inv.toolName} ${isError ? "error" : "ok"}`;
          }
          childProgress.consecutiveToolErrors = isError ? childProgress.consecutiveToolErrors + 1 : 0;
        }
        if (emitGroupHud && inv.toolName !== "branch") {
          const branchNotices = this.consumeV2BranchNotices(currentBranch);
          if (branchNotices.lines.length > 0) {
            resultText += "\n" + branchNotices.lines.join("\n");
            artifactRefs = [...artifactRefs, ...branchNotices.artifactRefs];
            if (branchNotices.taintAdded.length > 0) {
              execResult.taintAdded = this.policy.unionScopes(execResult.taintAdded ?? [], branchNotices.taintAdded);
            }
          }
        }
        if (execResult.updatedOverlay) {
          if (this.usesSessionOverlay(branch)) this.sessionOverlays.set(branchId, execResult.updatedOverlay);
          else this.store.updateBranchOverlay(branchId, execResult.updatedOverlay);
        }
        if (execResult.taintAdded?.length) {
          this.store.updateBranchTaint(branchId, execResult.taintAdded);
        }
      }
    }

    // Re-check fencing before committing tool result (cancellation during async tool execution!)
    const afterExec = this.requireBranch(branchId);
    if (
      afterExec.lifecycleStatus !== "active" ||
      afterExec.activeRunId !== fencing.runId ||
      afterExec.executionGeneration !== fencing.executionGeneration
    ) {
      return;
    }

    this.store.completeToolInvocation({
      invocationId: inv.id,
      runId: fencing.runId,
      executionGeneration: fencing.executionGeneration,
      status: isError ? "failed" : "completed",
      secrecy: afterExec.taint.length ? afterExec.taint : surface.allowedScopes,
      audience: surface.allowedScopes,
      artifactRefs,
      resultMessage: {
        role: "toolResult",
        toolCallId: inv.toolCallId,
        toolName: inv.toolName,
        content: [{ type: "text", text: resultText }, ...images],
        isError,
        timestamp: Date.now(),
      },
    });
    this.emit({
      type: "tool_completed",
      branchId,
      toolName: inv.toolName,
      invocationId: inv.id,
      isError,
      artifactRefs,
    });
  }

  /**
   * Native Fork 摘要 (`distill`):
   * Suffix-Only prefix-preserving single-turn distillation from the branch's live native context.
   * NEVER rewrites Main's prefix; produces an immutable Proposal for user review (including failed branches, T12).
   */
  async distill(branchId: string): Promise<ProposalRecord> {
    const branch = this.requireBranch(branchId);
    if (!branch.headEventId) {
      throw new RequestConflictError(`Branch ${branchId} has no events to distill`);
    }
    const previous = this.previousWorktreeProposal(branch);
    if (previous) return previous;
    const projected = this.project(branchId, {
      kind: "distill",
      instruction:
        'Summarize your findings from this branch as a single JSON object: {"conclusion": string, "evidence": string[], "proposedCards": [{"scope": "project"|"working", "title": string, "body": string, "evidenceRefs": string[]}]}. Leave "proposedCards" empty unless there is a durable project-level fact worth reusing in future tasks; never propose "personal" preference cards from a work branch. Do not call tools.',
    });

    if (this.suffixControllers.has(branchId)) throw new RequestConflictError("A suffix request is already running");
    const controller = new AbortController();
    this.suffixControllers.set(branchId, { kind: "distill", controller });
    this.emit({ type: "branch_status", branchId, role: branch.role, runStatus: "distilling", goal: branch.goal });
    let message: AssistantMessage;
    try {
      message = await this.completeModel({
        branch,
        modelRef: this.resolveModelRef("distill"),
        projected,
        signal: controller.signal,
      }, "distill");
      controller.signal.throwIfAborted();
    } finally {
      this.suffixControllers.delete(branchId);
    }

    const parsed = extractJsonObject(extractAssistantText(message));
    if (typeof parsed?.conclusion !== "string" || !parsed.conclusion.trim()) {
      throw new Error("Invalid distillation output: expected a non-empty JSON conclusion");
    }
    const conclusion = parsed.conclusion.trim();

    const items: ProposalItem[] = [];
    const defaultSecrecy = branchSecrecy(branch);
    const isFailedBranch = branch.lifecycleStatus === "cancelled" || branch.runStatus === "interrupted";

    if (isFailedBranch) {
      items.push({
        itemId: newId("pi"),
        kind: "evidence",
        evidenceKind: "tool_observation",
        summary: conclusion,
        evidenceRefs: [branch.headEventId],
        scopeTags: defaultSecrecy,
        decision: "pending",
        adoptedReceiptId: null,
      });
    } else {
      items.push({
        itemId: newId("pi"),
        kind: "conclusion",
        evidenceKind: "model_inference",
        summary: conclusion,
        evidenceRefs: [branch.headEventId],
        scopeTags: defaultSecrecy,
        decision: "pending",
        adoptedReceiptId: null,
      });
    }

    if (Array.isArray(parsed.evidence)) {
      for (const entry of parsed.evidence) {
        if (typeof entry === "string" && entry.trim()) {
          items.push({
            itemId: newId("pi"),
            kind: "evidence",
            evidenceKind: "tool_observation",
            summary: entry.trim(),
            evidenceRefs: [branch.headEventId],
            scopeTags: defaultSecrecy,
            decision: "pending",
            adoptedReceiptId: null,
          });
        }
      }
    }

    if (Array.isArray(parsed.proposedCards)) {
      for (const rawCard of parsed.proposedCards) {
        if (!rawCard || typeof rawCard !== "object" || Array.isArray(rawCard)) continue;
        const c = rawCard as Record<string, unknown>;
        if (typeof c.title !== "string" || typeof c.body !== "string") continue;
        const scope =
          c.scope === "personal" || c.scope === "project" || c.scope === "working" || c.scope === "public"
            ? c.scope
            : "project";
        const evidenceRefs = Array.isArray(c.evidenceRefs)
          ? c.evidenceRefs.filter((r): r is string => typeof r === "string")
          : [branch.headEventId];
        if ((scope === "project" || scope === "working") && !this.workspaceRoot) continue;
        const cardDraft: ProposalCardDraft = {
          scope,
          ...((scope === "project" || scope === "working") && { workspaceKey: this.workspaceRoot ?? undefined }),
          audienceId: canonicalAudienceId(this.requireSurface(branch.surfaceId)),
          title: c.title,
          body: c.body,
        };
        items.push({
          itemId: newId("pi"),
          kind: "memory_card",
          evidenceKind: "model_inference",
          summary: c.title,
          evidenceRefs,
          scopeTags: defaultSecrecy,
          cardDraft,
          decision: "pending",
          adoptedReceiptId: null,
        });
      }
    }

    for (const patchDraft of this.workPatches(branch)) {
      items.push({
        itemId: newId("pi"),
        kind: "patch",
        evidenceKind: "tool_observation",
        summary: `${patchDraft.operation} ${patchDraft.relativePath}`,
        evidenceRefs: [branch.headEventId],
        scopeTags: defaultSecrecy,
        patchDraft,
        decision: "pending",
        adoptedReceiptId: null,
      });
    }

    return this.propose(branchId, { summary: conclusion, items });
  }

  private resolveCompactionPlan(
    branch: BranchRecord,
    opts: SyncCompactionOptions & { background?: boolean; tighter?: boolean } = {},
  ): CompactionPlan | null {
    const snapshot = this.projectionInput(branch);
    const { identity, activeCheckpoint, ancestryEvents: ancestry, toolInvocationsByAssistantEvent } = snapshot;
    const inputHeadEventId = snapshot.branch.headEventId;
    if (!inputHeadEventId) return null;
    const previous = activeCheckpoint?.payload as CheckpointEventPayload | undefined;
    const { keepRecentTokens } = identity.config.compaction;
    const { softLimitTokens, hardLimit } = this.compactionLimits(branch);
    const projected = this.projector.projectTurn(snapshot);
    if (opts.background && this.compactionCoolingDown(branch.id, projected)) return null;
    const calibrated = this.calibratedContextTokens(branch, projected);
    const autoSoft = !!opts.background || opts.mode === "sync_soft_limit";
    const oversized = !!previous?.view && (projected.frozenTokens ?? 0) > softLimitTokens * 0.4;
    const hasUnmergedMinorChain = !!previous?.view && previous.view.baseCheckpointEventId !== null;
    const tailPastHysteresis = (projected.liveTailTokens ?? 0) > keepRecentTokens + 512;
    const urgentOversizedMajor = oversized && hasUnmergedMinorChain;
    if (autoSoft) {
      if (calibrated < softLimitTokens) return null;
      if (previous && !urgentOversizedMajor && !projected.checkpointBypassedForTaint &&
          calibrated < hardLimit &&
          !tailPastHysteresis) {
        return null;
      }
    }
    // Never extend a rejected chain. An independent view can recover using
    // the authorized prefix plus the replayed tail under today's policy.
    // Avoid every-turn Major thrashing when an already-major view legitimately keeps >40% verbatim turns,
    // while still allowing sync_hard_limit to promote to major when frozenTokens alone breach hardLimit.
    const frozenBreachesHardLimit = !!previous && (projected.frozenTokens ?? 0) >= hardLimit;
    let major = !!opts.major || projected.checkpointBypassedForTaint ||
      (oversized && (hasUnmergedMinorChain || (!autoSoft && opts.mode !== "sync_hard_limit"))) ||
      frozenBreachesHardLimit;
    const selection = {
      ancestry, toolInvocationsByAssistantEvent, keepRecentTokens,
      prevCoveredThroughEventId: previous?.coveredThroughEventId,
      keepRecentEvents: opts.keepRecentEvents,
      explicitCoveredThroughEventId: opts.coveredThroughEventId,
    };
    let cut = selectSafeCompactionCut(selection);
    if (!cut && opts.mode === "sync_hard_limit" && opts.major && opts.keepRecentEvents === 2) {
      // A single older turn plus the unanswered user has only one safe cut.
      cut = selectSafeCompactionCut({ ...selection, keepRecentEvents: 1 });
    }
    if (!cut && opts.keepRecentEvents === undefined && opts.coveredThroughEventId === undefined) {
      if (opts.mode === "sync_soft_limit") {
        // Preserve the latest observation while there is still room to continue.
        cut = selectSafeCompactionCut({ ...selection, keepRecentEvents: 1 });
      } else if (!opts.background) {
        cut = selectSafeCompactionCut({ ...selection, keepRecentEvents: major ? 0 : 2 }) ??
          selectSafeCompactionCut({ ...selection, keepRecentEvents: 0 });
      } else if (urgentOversizedMajor || projected.checkpointBypassedForTaint ||
                 calibrated >= hardLimit) {
        cut = selectSafeCompactionCut({ ...selection, keepRecentEvents: 2 }) ??
          selectSafeCompactionCut({ ...selection, keepRecentEvents: 0 });
      }
    }
    if (cut && autoSoft && !previous && cut.cutIndex === 0 && calibrated < hardLimit &&
        ancestry[0] && eventTokenCost(ancestry[0]) < softLimitTokens * 0.5) {
      // Wait until at least one completed tool/reply turn exists beyond [T1] so [T1] stays unfolded.
      return null;
    }
    // A high frozen prefix may be the only compactable history, e.g. when
    // the entire tail is an unanswered user. Never re-fold for the tighter
    // overflow retry: that requires a strictly newer closed boundary.
    if (!cut && previous && !opts.tighter &&
        (opts.coveredThroughEventId === undefined || opts.coveredThroughEventId === previous.coveredThroughEventId) &&
        (opts.emergencyOverflow || projected.checkpointBypassedForTaint || frozenBreachesHardLimit ||
          (oversized && (major || calibrated >= hardLimit))) &&
        !selectSafeCompactionCut({ ...selection, explicitCoveredThroughEventId: undefined, keepRecentEvents: 0 })) {
      cut = selectSafeCompactionCut({ ...selection, refoldPrevious: true });
      major = true;
    }
    return cut ? { snapshot, inputHeadEventId, cut, previous, major, before: projected } : null;
  }

  private trimForEmergencyCompaction(projected: ProjectedModelRequest): ProjectedModelRequest {
    const messages = projected.context.messages;
    if (messages.length <= 1) return projected;
    const trimStr = (s: string, cap: number) =>
      s.length <= cap ? s : `${s.slice(0, Math.floor(cap * 0.6))}…[trimmed]…${s.slice(-Math.floor(cap * 0.25))}`;
    // Target <= 35% of original wire tokens so suffix instruction + manifest fit strictly under the overflow cliff.
    const perMsgCap = Math.max(120, Math.min(800, Math.floor((projected.tokenEstimate * 4 * 0.25) / Math.max(1, messages.length - 1))));
    const shrunk: Message[] = messages.map((msg, idx) => {
      if (idx === messages.length - 1) return msg;
      if (msg.role === "user") {
        if (typeof msg.content === "string") return { ...msg, content: trimStr(msg.content, perMsgCap) };
        const content = msg.content.flatMap((block) =>
          block.type === "text" ? [{ ...block, text: trimStr(block.text, perMsgCap) }] : [],
        );
        return { ...msg, content };
      }
      if (msg.role === "toolResult") {
        const content = msg.content.flatMap((block) =>
          block.type === "text" ? [{ ...block, text: trimStr(block.text, perMsgCap) }] : [],
        );
        return { ...msg, content };
      }
      if (msg.role === "assistant") {
        const content: AssistantMessage["content"] = [];
        for (const block of msg.content) {
          if (block.type === "thinking") continue;
          if (block.type === "text") {
            content.push({ ...block, text: trimStr(block.text, perMsgCap) });
          } else if (block.type === "toolCall") {
            const raw = JSON.stringify(block.arguments ?? {});
            content.push(raw.length <= perMsgCap ? block : { ...block, arguments: { _trimmed: trimStr(raw, perMsgCap) } });
          }
        }
        return { ...msg, content };
      }
      return msg;
    });
    const nextContext = { ...projected.context, messages: shrunk };
    return { ...projected, context: nextContext, tokenEstimate: estimateWireTokens(nextContext) };
  }

  private async recoverContextOverflow(branch: BranchRecord, tighter: boolean, signal: AbortSignal): Promise<boolean> {
    const branchId = branch.id;
    const opts = { mode: "sync_hard_limit", major: true, emergencyOverflow: true, tighter } as const;
    signal.throwIfAborted();
    try {
      if (await this.tryCompact(branchId, { ...opts, keepRecentEvents: tighter ? 0 : 2, signal })) return true;
    } catch (error) {
      signal.throwIfAborted();
      if (isContextOverflow(error)) {
        this.emit({ type: "compaction_discarded", branchId, reason: "context_overflow" });
      } else if (error instanceof RequestConflictError || error instanceof StaleEpochError) {
        this.emit({ type: "compaction_discarded", branchId, reason: error.message });
      } else throw error;
    }
    signal.throwIfAborted();
    const current = this.requireBranch(branchId);
    if (current.lifecycleStatus !== "active" || current.activeRunId !== branch.activeRunId ||
        current.executionGeneration !== branch.executionGeneration || this.store.listOpenToolInvocations(branchId).length) {
      return false;
    }
    // Resolve again after the async request: its policy or memory may already be stale.
    const recent = tighter ? null : this.resolveCompactionPlan(current, { ...opts, keepRecentEvents: 1 });
    if (recent && this.commitDeterministicOverflowCheckpoint(recent)) return true;
    const last = this.resolveCompactionPlan(current, { ...opts, keepRecentEvents: 0 });
    if (!last || last.cut.coveredThroughEventId === recent?.cut.coveredThroughEventId) return false;
    return !!this.commitDeterministicOverflowCheckpoint(last);
  }

  private commitDeterministicOverflowCheckpoint(plan: CompactionPlan): EventRecord | null {
    const { snapshot, previous, inputHeadEventId, cut } = plan;
    const { branch, identity, surface, ancestryEvents: ancestry } = snapshot;
    // Ask replay for its exact current source set (including card revocation
    // and closed tool groups). Never copy text or dependencies from an old
    // checkpoint: even a public-looking summary may have been bypassed.
    const replay = this.projector.projectTurn({
      ...snapshot,
      suffixInstruction: { kind: "compact", instruction: "", compactRange: { start: 0, end: cut.cutIndex + 1 } },
    });
    const sources = new Set(replay.compactionManifest?.eventIds);
    const authorized = ancestry.slice(0, cut.cutIndex + 1).filter(event => sources.has(event.id));
    const firstUser = authorized.findIndex(event => event.kind === "user");
    const task = authorized[firstUser]?.payload;
    // Keep the actual task event (including unattended framing) verbatim,
    // not a character-limited excerpt or an escaped copy in the summary.
    const from = authorized[firstUser + 1];
    if (!from) return null;
    const view = this.memoryView(branch);
    const taintCeiling = this.policy.unionScopes(
      branch.taint.filter(tag => this.policy.canFlow([tag], view.clearance, view.revokedScopes)),
      ...authorized.map(event => event.secrecy),
    );
    const summary = "Earlier history omitted after context-window overflow.";
    const payload: CheckpointEventPayload = {
      epochNo: (previous?.epochNo ?? 0) + 1,
      inputHeadEventId,
      coveredThroughEventId: cut.coveredThroughEventId,
      summary,
      rescuedConstraints: [],
      openQuestions: [],
      ...(task && "text" in task ? { userIntentVerbatim: [task.text] } : {}),
      view: {
        v: 1, baseCheckpointEventId: null,
        folds: [{ fromEventId: from.id, toEventId: authorized.at(-1)!.id, summary }],
      },
      derivedFromEventIds: authorized.map(event => event.id),
      derivedFromCardIds: [],
      recentUntrustedTokens: recentMemoryWindow(authorized).tokens,
      taintCeiling,
      policyVersion: identity.policyVersion,
    };
    if (!this.reducesContext(plan, payload)) return null;
    return this.commitPreparedCompaction({
      branchId: branch.id,
      role: branch.role,
      major: true,
      autoFacts: [],
      surfaceId: surface.id,
      payload,
      secrecy: taintCeiling,
      audience: surface.allowedScopes,
      expectedPolicyVersion: identity.policyVersion,
      keptEvents: cut.keptCount,
    }, false);
  }

  private reducesContext(plan: CompactionPlan, payload: CheckpointEventPayload): boolean {
    const { snapshot, before, inputHeadEventId } = plan;
    const { branch, surface, ancestryEvents: ancestry } = snapshot;
    const candidate: EventRecord = {
      ...ancestry.at(-1)!, id: newId("ev"), kind: "checkpoint", payload, secrecy: payload.taintCeiling,
      parentEventId: inputHeadEventId, branchId: branch.id, audience: surface.allowedScopes,
    };
    const after = this.projector.projectTurn({
      ...snapshot, activeCheckpoint: candidate,
      branch: { ...branch, activeCheckpointEventId: candidate.id, headEventId: candidate.id },
      ancestryEvents: [...ancestry, candidate],
    });
    return !after.checkpointBypassedForTaint && after.tokenEstimate < before.tokenEstimate;
  }

  private async prepareCompaction(
    plan: CompactionPlan,
    opts: { mode: CompactionMode; emergencyOverflow?: boolean; tighter?: boolean; signal: AbortSignal },
  ): Promise<PreparedCompaction> {
    const { snapshot, previous, inputHeadEventId, cut, major } = plan;
    const { identity, surface, branch, ancestryEvents: ancestry } = snapshot;
    const branchId = branch.id;
    const prevEpoch = previous?.epochNo ?? 0;
    const previousIndex = ancestry.findIndex(event => event.id === previous?.coveredThroughEventId);
    const initialUser = ancestry.find(event => event.kind === "user");
    const initialUserEventId = initialUser?.id;
    const baseCheckpointEventId = major ? null : branch.activeCheckpointEventId;
    const projected = this.projector.projectTurn({
      ...snapshot,
      suffixInstruction: {
        kind: "compact",
        compactRange: { start: major ? 0 : previousIndex + 1, end: cut.cutIndex + 1 },
        instruction: buildCompactInstruction({
          prevEpoch, major, previousView: !!previous?.view, keptEventCount: cut.keptCount,
          emergencyOverflow: opts.emergencyOverflow,
          protectedEventId: initialUserEventId,
        }),
      },
    });

    const { softLimitTokens } = this.compactionLimits(branch);
    this.emit({
      type: "compaction_started",
      branchId,
      tokenEstimate: this.calibratedContextTokens(branch, projected),
      softLimitTokens,
      mode: opts.mode,
    });

    const dispatchProjected = opts.emergencyOverflow ? this.trimForEmergencyCompaction(projected) : projected;
    const message = await this.completeModel({
      branch,
      modelRef: this.resolveModelRef("compact"),
      projected: dispatchProjected,
      signal: opts.signal,
    }, "compact");
    opts.signal.throwIfAborted();
    if (message.content.some(block => block.type === "toolCall")) {
      throw new RequestConflictError("Unexpected tool call in compaction response");
    }
    const rawText = extractAssistantText(message);
    const parsed = parseCompactionOutput(
      rawText,
      `Compacted history through ${cut.coveredThroughEventId}`,
      projected.compactionManifest?.turns,
      {
        requireFolds: !opts.emergencyOverflow,
        protectedEventId: initialUserEventId,
        eventIds: projected.compactionManifest?.eventIds,
      },
    );

    const coveredSlice = ancestry.slice(0, cut.cutIndex + 1);
    const view = this.memoryView(branch);
    const authorized = coveredSlice.filter(event => this.policy.canFlow(event.secrecy, view.clearance, view.revokedScopes));
    const derived = new Set([...projected.activeCardIds, ...(projected.checkpointCardIds ?? [])]);
    const taintCeiling = this.policy.unionScopes(
      branch.taint.filter(tag => this.policy.canFlow([tag], view.clearance, view.revokedScopes)),
      ...authorized.map(event => event.secrecy),
      ...snapshot.cards.filter(card => derived.has(card.id)).map(card => card.secrecy),
      (projected.compactionTaintScopes ?? []).filter(tag =>
        this.policy.canFlow([tag], view.clearance, view.revokedScopes)),
    );
    // Resolve candidates against the persisted raw owner event, never the
    // model's interpretation or a checkpoint, carried quote or tool echo.
    const latestFacts = new Map<string, { index: number; fact: AutoFactInput }>();
    if (branch.role === "main" && parsed.memoryCandidates?.length) {
      const previousSeq = ancestry[previousIndex]?.seq ?? -1;
      const untrustedTokens = compactionUntrustedTokens(authorized);
      for (const claim of parsed.memoryCandidates) {
        if (!claim || typeof claim !== "object" || !("quote" in claim)) continue;
        const { quote } = claim;
        if (typeof quote !== "string" || quote.length < 6 || quote.length > 280) continue;
        const index = authorized.findLastIndex(event => event.seq > previousSeq && event.branchId === branchId &&
          event.kind === "user" && "text" in event.payload && event.payload.text.includes(quote));
        if (index < 0) continue;
        const fact = verifyAutoFactClaim(claim, {
          ...view, event: authorized[index]!, role: branch.role, prior: authorized.slice(0, index), untrustedTokens,
        });
        if (fact && index > (latestFacts.get(fact.canonicalKey)?.index ?? -1)) {
          latestFacts.set(fact.canonicalKey, { index, fact });
        }
      }
    }

    const manifest = projected.compactionManifest;
    if (parsed.folds && !manifest) throw new RequestConflictError("Missing compaction manifest");
    // An emergency model may return a legacy summary from a trimmed prompt.
    // Restore the authorized source task, never a guess based on that excerpt.
    if (opts.emergencyOverflow && !parsed.folds && initialUser && manifest?.eventIds.includes(initialUser.id) &&
        "text" in initialUser.payload && !parsed.userIntentVerbatim.includes(initialUser.payload.text)) {
      parsed.userIntentVerbatim.unshift(initialUser.payload.text);
    }
    const payload: CheckpointEventPayload = {
      epochNo: prevEpoch + 1,
      inputHeadEventId,
      coveredThroughEventId: cut.coveredThroughEventId,
      summary: parsed.summary,
      rescuedConstraints: parsed.rescuedConstraints,
      openQuestions: parsed.openQuestions,
      ...(parsed.keyDecisions.length ? { keyDecisions: parsed.keyDecisions } : {}),
      ...(parsed.userIntentVerbatim.length ? { userIntentVerbatim: parsed.userIntentVerbatim } : {}),
      ...(parsed.folds ? { view: { v: 1, baseCheckpointEventId, folds: parsed.folds } } : {}),
      derivedFromEventIds: manifest?.eventIds ?? coveredSlice.map(event => event.id),
      derivedFromCardIds: [...derived],
      recentUntrustedTokens: recentMemoryWindow(authorized).tokens,
      taintCeiling,
      policyVersion: identity.policyVersion,
    };

    const inPlace = previous?.coveredThroughEventId === cut.coveredThroughEventId;
    if (inPlace && (!major || payload.view?.baseCheckpointEventId !== null)) {
      throw new RequestConflictError("Invalid compaction checkpoint: in-place Major requires independent folds");
    }
    const validateFolds = payload.view && (opts.mode !== "manual" ||
      this.calibratedContextTokens(branch, plan.before) >= softLimitTokens);
    if ((inPlace || opts.tighter || validateFolds) && !this.reducesContext(plan, payload)) {
      throw new RequestConflictError("Invalid compaction checkpoint: folds did not reduce context");
    }

    return {
      branchId,
      role: branch.role,
      major,
      autoFacts: [...latestFacts.values()].map(row => row.fact),
      surfaceId: surface.id,
      payload,
      secrecy: taintCeiling,
      audience: surface.allowedScopes,
      expectedPolicyVersion: identity.policyVersion,
      keptEvents: cut.keptCount,
    };
  }

  private commitPreparedCompaction(prepared: PreparedCompaction, background: boolean): EventRecord | null {
    const branch = this.store.getBranch(prepared.branchId);
    if (!branch || branch.lifecycleStatus !== "active") {
      this.emit({ type: "compaction_discarded", branchId: prepared.branchId, reason: "branch_inactive" });
      return null;
    }
    if (background) {
      const surface = this.store.getSurface(prepared.surfaceId);
      if (!surface || branch.role !== prepared.role ||
          (branch.role !== "work" && surface.foregroundBranchId !== prepared.branchId)) {
        this.emit({ type: "compaction_discarded", branchId: prepared.branchId, reason: "stale_after_split" });
        return null;
      }
    }
    const { branch: committed, checkpointEvent, createdFacts } = this.store.commitCheckpoint({
      major: prepared.major,
      autoFacts: prepared.autoFacts,
      branchId: prepared.branchId,
      payload: prepared.payload,
      secrecy: prepared.secrecy,
      audience: prepared.audience,
      expectedPolicyVersion: prepared.expectedPolicyVersion,
    });
    const after = this.project(committed.id);
    if (this.calibratedContextTokens(committed, after) >= this.compactionLimits(committed).hardLimit) {
      this.backOffCompaction(committed.id, after, true);
    } else {
      this.compactionCooldowns.delete(committed.id);
    }
    for (const card of createdFacts ?? []) {
      this.memoryNotice(card, card.supersedesCardId ? "updated" : "remembered", prepared.surfaceId);
    }
    this.emit({
      type: "checkpoint_committed",
      branchId: prepared.branchId,
      eventId: checkpointEvent.id,
      epochNo: prepared.payload.epochNo,
      summary: prepared.payload.summary,
      keptEvents: prepared.keptEvents,
    });
    return checkpointEvent;
  }

  private flushPendingCompaction(branchId: string): EventRecord | null {
    const pending = this.pendingCompactions.get(branchId);
    if (!pending) return null;
    if (this.store.listOpenToolInvocations(branchId).length > 0) return null;
    this.pendingCompactions.delete(branchId);
    try {
      return this.commitPreparedCompaction(pending, true);
    } catch (error) {
      this.emit({ type: "compaction_discarded", branchId, reason: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /**
   * Schedule a non-blocking background Suffix-Only compaction when a foreground branch
   * crosses `softLimitTokens`. Foreground stays completely interactive while compaction runs;
   * the resulting checkpoint commits atomically at the next clean boundary (or discards cleanly
   * if superseded by a split or policy revocation).
   */
  maybeScheduleBackgroundCompaction(branchId: string): Promise<void> | null {
    const existing = this.activeCompactions.get(branchId);
    if (existing) return existing;

    const branch = this.store.getBranch(branchId);
    if (!branch || branch.lifecycleStatus !== "active" || !branch.headEventId || branch.runStatus !== "idle" ||
        this.suffixControllers.has(branchId) || this.store.listOpenToolInvocations(branchId).length) return null;
    const surface = this.store.getSurface(branch.surfaceId);
    const eligible = branch.role === "work" || surface?.foregroundBranchId === branchId;
    if (!surface || !eligible) return null;

    let plan: CompactionPlan | null;
    try {
      plan = this.resolveCompactionPlan(branch, { background: true });
    } catch (error) {
      this.emit({ type: "compaction_discarded", branchId, reason: error instanceof Error ? error.message : String(error) });
      return null;
    }
    if (!plan) return null;
    const initialRole = branch.role;

    const controller = new AbortController();
    this.compactionAbortControllers.set(branchId, controller);

    const idle = Promise.withResolvers<void>();
    this.activeCompactions.set(branchId, idle.promise);
    void (async () => {
      try {
        const prepared = await this.prepareCompaction(plan, { mode: "async", signal: controller.signal });
        if (controller.signal.aborted) return;

        const current = this.store.getBranch(branchId);
        const currentSurface = current ? this.store.getSurface(current.surfaceId) : null;
        const stillEligible =
          current?.role === initialRole &&
          (initialRole === "work" || (currentSurface != null && currentSurface.foregroundBranchId === branchId));
        if (!current || current.lifecycleStatus !== "active" || !stillEligible) {
          this.emit({ type: "compaction_discarded", branchId, reason: "stale_after_split" });
          return;
        }

        // If foreground is idle at a clean boundary, commit immediately; otherwise defer to next turn boundary.
        this.pendingCompactions.set(branchId, prepared);
        if (current.runStatus === "idle" && this.store.listOpenToolInvocations(branchId).length === 0) {
          this.flushPendingCompaction(branchId);
        }
      } catch (error) {
        this.emit({ type: "compaction_discarded", branchId, reason: error instanceof Error ? error.message : String(error) });
      } finally {
        this.compactionAbortControllers.delete(branchId);
        this.activeCompactions.delete(branchId);
        idle.resolve();
      }
    })();

    return idle.promise;
  }

  /**
   * Native Fork Compact (`compact`):
   * Suffix-Only prefix-preserving single-turn compaction from the branch's live native context.
   * Preserves recent verbatim turns per `keepRecentTokens` (or explicit `keepRecentEvents`),
   * maintains dual boundaries (`inputHeadEventId` vs `coveredThroughEventId`), and commits via Store CAS (T13).
   */
  async compact(branchId: string, opts: SyncCompactionOptions = {}): Promise<EventRecord> {
    const checkpoint = await this.tryCompact(branchId, opts);
    if (!checkpoint) throw new RequestConflictError("No eligible safe cut to compact on branch " + branchId);
    return checkpoint;
  }

  private async tryCompact(
    branchId: string, opts: SyncCompactionOptions & { tighter?: boolean },
  ): Promise<EventRecord | null> {
    if ((opts.mode ?? "manual") === "manual" &&
        (this.requireBranch(branchId).runStatus !== "idle" || this.store.listOpenToolInvocations(branchId).length)) {
      throw new RequestConflictError("Cannot compact a busy branch");
    }
    if (this.suffixControllers.has(branchId) || this.activeCompactions.has(branchId)) {
      throw new RequestConflictError("A suffix request is already running");
    }
    const controller = new AbortController();
    const done = Promise.withResolvers<void>();
    this.activeCompactions.set(branchId, done.promise);
    this.suffixControllers.set(branchId, { kind: "compact", controller });
    const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
    try {
      const plan = this.resolveCompactionPlan(this.requireBranch(branchId), opts);
      if (!plan) return null;
      const prepared = await this.prepareCompaction(plan, {
        mode: opts.mode ?? "manual",
        emergencyOverflow: opts.emergencyOverflow,
        tighter: opts.tighter,
        signal,
      });
      signal.throwIfAborted();
      const checkpoint = this.commitPreparedCompaction(prepared, false);
      if (!checkpoint) throw new RequestConflictError("Compaction discarded for inactive branch " + branchId);
      return checkpoint;
    } finally {
      this.suffixControllers.delete(branchId);
      this.activeCompactions.delete(branchId);
      done.resolve();
    }
  }
}

export function createHarness(options: HarnessOptions): DefaultIthacaHarness {
  return new DefaultIthacaHarness(options);
}
