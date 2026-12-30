import { isUtf8 } from "node:buffer";
import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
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
import type { AssistantMessage, JsonObject, ToolCall } from "@earendil-works/pi-ai";
import { newId, sha256Hex } from "../contracts/ids.ts";
import type { ProposalJoinMode, WorkWorkspaceMode } from "../config/config.ts";
import { allowsPath, intersectCapability, isPathRevoked } from "../policy/capabilities.ts";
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
  InboxItemRecord,
  JoinRequest,
  MemoryCardRecord,
  ModelRef,
  ProjectedModelRequest,
  ProposalCardDraft,
  ProposalItem,
  ProposalRecord,
  ReceiptRecord,
  ScopeTag,
  ToolInvocationRecord,
  TrapDecision,
  WorkspaceMode,
  WorkspaceOverlayMap,
} from "../contracts/types.ts";
import {
  allocateWorktree, createWorkspaceView, harvestWorktree, materializeWorktree, removeResolvedPatches,
  removeWorktree, removeWorktreeDirectory, workspaceDeny,
} from "../workspace/index.ts";
import {
  buildCompactInstruction,
  extractJsonObject,
  parseCompactionOutput,
  selectSafeCompactionCut,
  type SafeCompactionCut,
} from "./compaction.ts";

type UserMessageInput = Parameters<IthacaHarness["submitUserMessage"]>[0];
type Submission = ReturnType<IthacaHarness["submitUserMessage"]>;

export type HarnessEvent =
  | { type: "user_message"; surfaceId: string; branchId: string; eventId: string; text: string; clientMessageId: string | null; createdAt: number }
  | { type: "memory_updated"; action: "remembered" | "updated" | "forgotten"; surfaceId: string; cardId: string; title: string }
  | { type: "branch_status"; branchId: string; role: BranchRole; runStatus: string; goal: string | null }
  | { type: "tool_started"; branchId: string; toolName: string; invocationId: string }
  | { type: "tool_completed"; branchId: string; toolName: string; invocationId: string; isError: boolean; artifactRefs: string[] }
  | { type: "branch_forked"; branchId: string; parentBranchId: string | null; role: BranchRole; goal: string | null }
  | { type: "foreground_split"; surfaceId: string; workerBranchId: string; newForegroundBranchId: string }
  | { type: "assistant_stream"; branchId: string; kind: "text_delta" | "thinking_delta" | "toolcall_start"; delta?: string; toolName?: string; isForeground: boolean }
  | { type: "assistant_message"; branchId: string; eventId: string; text: string; isForeground: boolean }
  | { type: "model_usage"; branchId: string; role: BranchRole; prefixDigest: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd?: number }
  | { type: "turn_interrupted"; branchId: string; reason: string }
  | { type: "proposal_created"; surfaceId: string; proposalId: string; branchId: string; summary: string; itemCount: number; autoJoin: boolean }
  | { type: "proposal_held"; surfaceId: string; proposalId: string; reason: string }
  | { type: "receipt_applied"; surfaceId: string; receiptId: string; proposalId: string; automatic: boolean; acceptedCount: number; rejectedCount: number }
  | { type: "compaction_started"; branchId: string; tokenEstimate: number; softLimitTokens: number; mode: "async" | "sync_hard_limit" | "manual" }
  | { type: "compaction_discarded"; branchId: string; reason: string }
  | { type: "checkpoint_committed"; branchId: string; eventId: string; epochNo: number; summary: string; keptEvents: number }
  | { type: "branch_error"; branchId: string; message: string };

export type HarnessEventListener = (event: HarnessEvent) => void;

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
  store: IthacaStore;
  policy: PolicyEngine;
  projector: Projector;
  tools: ToolRegistry;
  model: ModelDriver;
  hooks?: HarnessHooks;
  proposalJoinMode?: ProposalJoinMode;
  workWorkspaceMode?: WorkWorkspaceMode;
  /** Current CLI limits may be tighter than the persisted identity's defaults. */
  runBudgetLimit?: BudgetLimits;
  /** Automatically run background forks and package their final reply + staged patches into a Proposal (no extra LLM turn). */
  autoProposeBackground?: boolean;
  /** Opt-in: run an extra Suffix-Only LLM distill pass after background work finishes. */
  autoDistillBackground?: boolean;
  /** Automatically run non-blocking background compaction when foreground crosses softLimitTokens (with sync fallback at hard limit). */
  autoCompactBackground?: boolean;
}

interface CompactionPlan {
  snapshot: BranchProjectionInput;
  inputHeadEventId: string;
  cut: SafeCompactionCut;
  previous?: CheckpointEventPayload;
  major: boolean;
}

interface PreparedCompaction {
  autoFacts: AutoFactInput[];
  branchId: string;
  surfaceId: string;
  payload: CheckpointEventPayload;
  secrecy: ScopeTag[];
  audience: ScopeTag[];
  expectedPolicyVersion: number;
  keptEvents: number;
}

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

function conciseSummary(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= 160 ? line : line.slice(0, 159).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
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
  private readonly tools: ToolRegistry;
  private readonly model: ModelDriver;
  private readonly hooks: HarnessHooks;
  private readonly runBudgetLimit?: BudgetLimits;
  private readonly runBaselines = new Map<string, BudgetUsage>();
  private readonly localReservations = new Map<string, number>();
  // The persisted overlay and anchor snapshots belong to the branch's original workspace.
  private readonly sessionOverlays = new Map<string, WorkspaceOverlayMap>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly preWorkAnchors = new Map<string, string>();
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

  constructor(options: HarnessOptions) {
    this.identityId = options.identityId;
    this.workspaceRoot = options.workspaceRoot === null ? null : resolve(options.workspaceRoot);
    this.deskConfig = options.deskConfig && { ...options.deskConfig };
    this.deskCapabilities = options.deskCapabilities;
    this.capabilitiesForWorkspace = options.capabilitiesForWorkspace;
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
  }

  getProposalJoinMode(): ProposalJoinMode {
    return this.proposalJoinMode;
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
    };
  }

  private workPatches(branch: BranchRecord) {
    if (!this.workspaceRoot || branch.workspaceMode === "direct") return [];
    if (branch.workspaceMode !== "worktree_copy") return this.makeWorkspace(branch).buildPendingPatchDrafts();
    const manifest = this.store.getWorktreeManifest(branch.id);
    if (!manifest || !branch.workspaceRef || !existsSync(branch.workspaceRef)) return [];
    return harvestWorktree(this.worktreeOptions(branch), manifest);
  }

  private previousWorktreeProposal(branch: BranchRecord) {
    if (branch.workspaceMode !== "worktree_copy") return;
    return this.store.listProposals(this.identityId, { branchId: branch.id })
      .findLast(proposal => proposal.sourceHeadEventId === branch.headEventId);
  }

  /**
   * Package a completed work branch's final assistant reply and staged CoW patches
   * directly into a Proposal without burning an extra LLM distill turn.
   */
  finalizeWorkProposal(branchId: string): ProposalRecord | null {
    const branch = this.requireBranch(branchId);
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

    if (!items.length) {
      removeWorktree(branch, this.store);
      return null;
    }
    const summary = conciseSummary(lastAssistantText || branch.goal || `Completed work ${branch.id}`);
    return this.propose(branchId, { summary, items });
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
        if (!answer || (answer.payload as { message: AssistantMessage }).message.stopReason === "toolUse") return;
        const finished = this.store.getBranch(branchId);
        if (finished && finished.lifecycleStatus === "active" && finished.headEventId) {
          if (opts?.autoDistill ?? this.autoDistillBackground) {
            await this.distill(branchId);
          } else if (opts?.autoPropose ?? this.autoProposeBackground) {
            this.finalizeWorkProposal(branchId);
          }
        }
      } catch (error) {
        if (this.store.getBranch(branchId)?.lifecycleStatus === "cancelled") return;
        this.emit({
          type: "branch_error",
          branchId,
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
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
    if (branch.workspaceMode === "worktree_copy") {
      const dir = branch.workspaceRef;
      if (!dir || !existsSync(dir) || realpathSync(dir) !== dir ||
          this.store.getWorktreeManifest(branch.id)?.workspaceKey !== this.workspaceRoot) {
        throw new RequestConflictError("Worktree is unavailable for this project");
      }
      return dir;
    }
    if (branch.role === "main" || this.sessionOverlays.has(branch.id)) {
      return this.requireWorkspaceRoot();
    }
    return branch.workspaceRef && existsSync(branch.workspaceRef) ? branch.workspaceRef : this.requireWorkspaceRoot();
  }

  private usesSessionOverlay(branch: BranchRecord): boolean {
    return this.sessionOverlays.has(branch.id) ||
      (branch.role === "main" && branch.workspaceMode !== "worktree_copy" &&
        branch.workspaceRef != null && branch.workspaceRef !== this.workspaceRoot);
  }

  private makeWorkspace(branch: BranchRecord, modeOverride?: WorkspaceMode): WorkspaceView {
    const rootDir = this.workspaceRootFor(branch);
    return createWorkspaceView({
      mode: modeOverride ?? branch.workspaceMode,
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
    const toolsCaps: Capability[] = effectiveCaps.filter((c) => c.kind !== "branch.fork");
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
      forkMode: identity.config.forkMode,
      depth: branch.depth,
    });
  }

  getPreWorkAnchor(branchId: string): string | undefined {
    return this.preWorkAnchors.get(branchId);
  }

  userEventsSinceAnchor(branch: BranchRecord, anchorId: string): string[] {
    const anchor = this.store.getAnchor(anchorId);
    if (!anchor || anchor.identityId !== this.identityId || branch.identityId !== this.identityId || !branch.headEventId) return [];
    const path = this.store.getAncestry(branch.headEventId);
    const cut = path.findIndex((event) => event.id === anchor.eventId);
    return path.slice(cut + 1).filter((event) => event.kind === "user").map((event) => event.id);
  }

  recover() {
    const result = this.store.recoverInterruptedRuns(this.identityId);
    for (const branch of this.store.listAbandonedWorktrees(this.identityId)) removeWorktree(branch, this.store);
    return result;
  }

  async waitForBackgroundWork(): Promise<void> {
    while (this.activeBackgroundTasks.size || this.activeCompactions.size) {
      await Promise.allSettled([...this.activeBackgroundTasks.values(), ...this.activeCompactions.values()]);
    }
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
      budgetLimit?: Partial<BudgetLimits>;
      scopeTags?: ScopeTag[];
      workspaceBaseline?: Record<string, string>;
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

    const attenuated = this.policy.attenuateCapabilities(
      anchor.capabilitiesSnapshot,
      opts.requestedCapabilities,
      { role, workspaceMode, revokedScopes: identity.revokedScopes },
    );
    const coherence = this.policy.validateWorkspaceCapabilityCoherence(attenuated, workspaceMode);
    if (!coherence.ok) throw new PolicyDeniedError(coherence.reason);

    const childClearance =
      targetSurface.id === parent.surfaceId
        ? parent.secrecyCeiling.filter((tag) => targetSurface.allowedScopes.includes(tag))
        : targetSurface.allowedScopes;

    // IFC zero-copy prefix check: if parent's taint cannot flow to childClearance, force declassified start!
    const canSharePrefix = this.policy.canZeroCopyInheritPrefix(
      parent.taint,
      childClearance,
      identity.revokedScopes,
    );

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
      canSharePrefix ? parent.taint : [],
      selection.taintAdded,
      ...handoff.picked.map(event => event.secrecy),
      recent.secrecy,
    );

    const forkContext: ForkContextPayload = {
      recentUntrustedTokens: recent.tokens,
      workspaceBaseline: opts.workspaceBaseline,
      ...(handoff.quotes.length ? { userConstraints: handoff.quotes } : {}),
      goal: opts.goal,
      workInstructions:
        role === "work"
          ? "You are operating inside an isolated background work branch. Explore, read, and stage changes freely; your changes are submitted as a proposal when you finish."
          : undefined,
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

    const sourceRoot = canSharePrefix ? this.workspaceRootFor(parent) : root;
    const copyToOverlay = canSharePrefix && parent.workspaceMode === "worktree_copy" && workspaceMode === "virtual_overlay";
    if (workspaceMode === "worktree_copy" && parent.workspaceMode !== "worktree_copy" &&
        resolve(sourceRoot) !== root) {
      throw new RequestConflictError("Parent branch belongs to another workspace");
    }
    const id = newId("br");
    const worktree = workspaceMode === "worktree_copy" ? allocateWorktree(root, id) : null;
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
        declassifiedStart: !canSharePrefix,
        forkContext,
      });
      const sessionOverlay = canSharePrefix && this.usesSessionOverlay(parent)
        ? this.sessionOverlays.get(anchorId) ?? {} : undefined;
      if (worktree) {
        const manifest = materializeWorktree({
          ...this.worktreeOptions(created), sourceRoot, overlay: sessionOverlay ?? created.overlay,
          parentManifest: canSharePrefix ? this.store.getWorktreeManifest(parent.id) ?? undefined : undefined,
        });
        this.store.saveWorktreeManifest(id, manifest);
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
    return created;
  }

  split(input: SplitForegroundInput): SplitForegroundResult {
    this.cancelBranchCompaction(input.oldBranchId, "stale_after_split");
    const suffix = this.suffixControllers.get(input.oldBranchId);
    if (suffix?.kind === "compact") suffix.controller.abort(new RequestConflictError("Compaction superseded by split"));
    const result = this.store.splitForeground(input);
    if (this.usesSessionOverlay(result.newForegroundBranch)) {
      this.sessionOverlays.set(input.oldBranchId, this.sessionOverlays.get(input.oldBranchId) ?? {});
      this.sessionOverlays.set(result.newForegroundBranch.id, this.sessionOverlays.get(input.anchorId) ?? {});
    }
    this.preWorkAnchors.delete(input.oldBranchId);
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
    const autoJoin = this.proposalJoinMode === "auto_clean" && branch.role === "work" &&
      branch.lifecycleStatus === "active" && branch.runStatus !== "interrupted";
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
      const sourceRoot = sourceBranch.workspaceMode === "worktree_copy"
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
      if (joined.proposal.status === "resolved") removeWorktree(sourceBranch, this.store);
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

  cancel(branchId: string, reason?: string): void {
    this.requireBranch(branchId);
    this.cancelBranchCompaction(branchId, reason ?? "branch_cancelled");
    this.suffixControllers.get(branchId)?.controller.abort(new Error(reason ?? "Branch cancelled"));
    this.abortControllers.get(branchId)?.abort(new Error(reason ?? "Branch cancelled"));
    this.preWorkAnchors.delete(branchId);
    removeWorktree(this.store.cancelBranch(branchId, reason).branch, this.store);
  }

  /**
   * Interrupt an in-flight generation turn (e.g. Esc key in TUI) without permanently
   * cancelling the branch, returning an active foreground branch cleanly to `idle`.
   */
  abortActiveTurn(branchId: string, reason = "Interrupted by user"): boolean {
    const controller = this.abortControllers.get(branchId) ?? this.suffixControllers.get(branchId)?.controller;
    if (!controller || controller.signal.aborted) return false;
    controller.abort(new Error(reason));
    return true;
  }

  archive(branchId: string): void {
    this.requireBranch(branchId);
    this.cancelBranchCompaction(branchId, "branch_archived");
    this.preWorkAnchors.delete(branchId);
    removeWorktree(this.store.archiveBranch(branchId), this.store);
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

  project(branchId: string, suffixInstruction?: { kind: "compact" | "distill"; instruction: string }): ProjectedModelRequest {
    const branch = this.requireBranch(branchId);
    const modelTools = this.effectiveToolsForBranch(branch);
    const input = this.store.getBranchProjectionInput(branchId, {
      modelTools,
      suffixInstruction,
    });
    input.identity = this.effectiveIdentity(input.identity);
    input.workspaceKey = this.workspaceRoot ?? undefined;
    return this.projector.projectTurn(input);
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
    const openTools = this.store.listOpenToolInvocations(current.id);
    const isBusyForeground =
      current.runStatus === "running" || current.runStatus === "suspended" || openTools.length > 0;

    let userEvent: EventRecord;
    let targetBranchId = current.id;
    let didSplit = false;
    let workerBranchId: string | undefined;

    if (isBusyForeground) {
      let anchorId = this.preWorkAnchors.get(current.id);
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
      if (current.headEventId && openTools.length === 0 && !this.preWorkAnchors.has(current.id)) {
        const preAnchor = this.anchor(current.id);
        this.preWorkAnchors.set(current.id, preAnchor.id);
      }
      userEvent = this.store.appendEvent({
        identityId: this.identityId,
        surfaceId: surface.id,
        branchId: current.id,
        kind: "user",
        payload: { text: input.text, actorId: input.actorId, workspaceKey: this.workspaceRoot ?? undefined },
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
  private reserveModelBudget(branch: BranchRecord, estimate: number): number {
    if (!Number.isSafeInteger(estimate)) throw new BudgetExceededError("Invalid model token estimate");
    if (this.identityId !== "id_self") {
      this.store.reserveBudget(branch.id, estimate);
      return estimate;
    }

    const identity = this.requireIdentity();
    const limits = this.runBudgetLimit ?? identity.budgetLimit;
    const now = Date.now();
    const expired = (limit: BudgetLimits) => limit.deadlineAt != null && limit.deadlineAt <= now;
    if (expired(identity.budgetLimit) || expired(limits)) throw new BudgetExceededError("Identity deadline exceeded");
    const lifetimeTokens = identity.budgetUsed.inputTokens + identity.budgetUsed.outputTokens;
    let lifetimeExceeded = identity.budgetUsed.turns >= identity.budgetLimit.maxTurns ||
      lifetimeTokens + identity.budgetReservedTokens + estimate > identity.budgetLimit.maxTokens;
    for (let row: BranchRecord | null = branch; row; row = row.parentBranchId ? this.requireBranch(row.parentBranchId) : null) {
      const { budgetUsed: used, budgetLimit: limit } = row;
      const start = this.runBaselines.get(row.id) ?? (row.role === "main" ? used : undefined);
      const turns = used.turns - (start?.turns ?? 0);
      const tokens = used.inputTokens + used.outputTokens - (start?.inputTokens ?? 0) - (start?.outputTokens ?? 0);
      const reserved = row.budgetReservedTokens + (this.localReservations.get(row.id) ?? 0);
      if (
        turns >= Math.min(limit.maxTurns, limits.maxTurns) ||
        tokens + reserved + estimate > Math.min(limit.maxTokens, limits.maxTokens) ||
        expired(limit)
      ) {
        throw new BudgetExceededError(`Budget exceeded for ${row.id}`);
      }
      if (used.turns >= limit.maxTurns || used.inputTokens + used.outputTokens + reserved + estimate > limit.maxTokens) {
        lifetimeExceeded = true;
      }
    }
    if (!lifetimeExceeded) {
      this.store.reserveBudget(branch.id, estimate);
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

  private async completeModel(input: ModelCallInput, role: BranchRole): Promise<AssistantMessage> {
    const { branch, projected, signal } = input;
    signal?.throwIfAborted();
    const estimate = Math.max(64, projected.tokenEstimate);
    const reserved = this.reserveModelBudget(branch, estimate);
    let message: AssistantMessage | undefined;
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
      input.reasoningEffort ??= this.requireIdentity().config.reasoningEffort;
      message = (await this.model.complete(input)).message;
    } finally {
      if (!reserved) this.adjustLocalReservations(branch, -estimate);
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
      this.store.settleBudget(branch.id, reserved, { ...usage, turns: message ? 1 : 0 });
      if (message) {
        this.emit({
          type: "model_usage", branchId: branch.id, role, prefixDigest: projected.prefixDigest,
          ...usage, costUsd: message.usage?.cost?.total,
        });
      }
    }
    signal?.throwIfAborted();
    if (message.stopReason === "aborted") throw new ModelAbortedError(message.errorMessage || "Interrupted");
    if (message.stopReason === "error") throw new Error(message.errorMessage || "Model completion failed");
    return message;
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
  async runBranch(branchId: string, opts?: { maxRounds?: number; suspendBeforeToolExecution?: boolean }): Promise<EventRecord | null> {
    const initial = this.requireBranch(branchId);
    if (initial.lifecycleStatus !== "active") return null;

    if (this.store.listOpenToolInvocations(branchId).length === 0) {
      this.store.drainInboxAtBoundary(branchId);
    }

    const controller = new AbortController();
    let lastAssistantEvent: EventRecord | null = null;
    let toolRounds = 0;
    let touchedHeavyWork = false;
    let leaveSuspended = false;
    const lease = this.store.acquireRunLease(branchId);
    const fencing = { runId: lease.runId, executionGeneration: lease.executionGeneration };
    try {
      this.abortControllers.set(branchId, controller);
      if (initial.role === "main") this.runBaselines.set(branchId, lease.branch.budgetUsed);
      this.emit({ type: "branch_status", branchId, role: lease.branch.role, runStatus: "running", goal: lease.branch.goal });
      const identity = this.requireIdentity();
      const maxRounds = opts?.maxRounds ?? Math.max(1, initial.budgetLimit.maxTurns);
      for (let round = 0; round < maxRounds; round++) {
        const branch = this.requireBranch(branchId);
        controller.signal.throwIfAborted();
        if (branch.lifecycleStatus !== "active") break;
        if (branch.activeRunId !== fencing.runId || branch.executionGeneration !== fencing.executionGeneration) break;

        if (this.hooks.beforeTurn) await this.hooks.beforeTurn(branch);

        // Drain queued steers / fault results and flush any finished background compaction at clean boundary.
        if (this.store.listOpenToolInvocations(branchId).length === 0) {
          this.store.drainInboxAtBoundary(branchId);
          this.flushPendingCompaction(branchId);
        }

        let projected = this.project(branchId);

        // Hard-threshold synchronous fallback for foreground branches so active context never overflows.
        if (
          this.autoCompactBackground &&
          branch.role === "main" &&
          this.store.listOpenToolInvocations(branchId).length === 0
        ) {
          const liveIdentity = this.requireIdentity();
          const hardLimit =
            liveIdentity.config.compaction.softLimitTokens + liveIdentity.config.compaction.hardReserveTokens;
          if (projected.tokenEstimate >= hardLimit) {
            const inflight = this.activeCompactions.get(branchId);
            if (inflight) {
              await inflight.catch(() => undefined);
              this.flushPendingCompaction(branchId);
              projected = this.project(branchId);
            }
            if (projected.tokenEstimate >= hardLimit) {
              try {
                await this.compact(branchId, { mode: "sync_hard_limit", signal: controller.signal });
                projected = this.project(branchId);
              } catch (err) {
                if (!(err instanceof RequestConflictError || err instanceof StaleEpochError)) {
                  throw err;
                }
              }
            }
          }
        }

        const liveBranch = this.requireBranch(branchId);
        if (liveBranch.activeRunId !== fencing.runId || liveBranch.executionGeneration !== fencing.executionGeneration) return null;
        const message = await this.completeModel({
          branch: liveBranch,
          modelRef: this.resolveModelRef(liveBranch.role),
          projected,
          signal: controller.signal,
          onStreamEvent: (streamEv) => {
            if (controller.signal.aborted) return;
            this.emit({
              type: "assistant_stream",
              branchId,
              kind: streamEv.type,
              ...(streamEv.type === "toolcall_start"
                ? { toolName: streamEv.name }
                : { delta: streamEv.delta }),
              isForeground: this.store.getSurface(branch.surfaceId)?.foregroundBranchId === branchId,
            });
          },
        }, liveBranch.role);
        controller.signal.throwIfAborted();

        // Re-check fencing after async model call (branch might have been cancelled while waiting!).
        const afterModel = this.requireBranch(branchId);
        if (
          afterModel.lifecycleStatus !== "active" ||
          afterModel.activeRunId !== fencing.runId ||
          afterModel.executionGeneration !== fencing.executionGeneration
        ) {
          return lastAssistantEvent;
        }

        const calls = message.content.filter((b): b is ToolCall => b.type === "toolCall");
        const surface = this.requireSurface(afterModel.surfaceId);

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
          break;
        }

        // Plant a clean pre-work Anchor BEFORE opening the first tool group so any mid-work user message
        // can instantaneously splitForeground() without dangling tool calls!
        if (!this.preWorkAnchors.has(branchId) && afterModel.headEventId) {
          const preAnchor = this.anchor(branchId);
          this.preWorkAnchors.set(branchId, preAnchor.id);
        }

        const replaySafeByToolName: Record<string, boolean> = {};
        for (const call of calls) {
          replaySafeByToolName[call.name] = this.tools.getDefinition(call.name)?.replaySafe === true;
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
        for (const inv of opened.invocations) {
          controller.signal.throwIfAborted();
          if (inv.toolName === "write" || inv.toolName === "edit" || inv.toolName === "bash") {
            touchedHeavyWork = true;
          }
          await this.executeInvocation(branchId, inv, fencing, controller.signal);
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

      const finalBranch = this.requireBranch(branchId);
      if (
        finalBranch.lifecycleStatus === "active" &&
        finalBranch.activeRunId === fencing.runId &&
        finalBranch.executionGeneration === fencing.executionGeneration
      ) {
        this.store.updateBranchRunStatus(branchId, "idle", fencing);
        this.emit({ type: "branch_status", branchId, role: finalBranch.role, runStatus: "idle", goal: finalBranch.goal });
        // If this was a foreground branch that ended up doing heavy work with no user interruption,
        // auto-propose staged patches if any and keep the anchor clean for optional post-hoc split.
        const currentSurface = this.requireSurface(finalBranch.surfaceId);
        if (initial.role === "main" && finalBranch.role === "work" && lastAssistantEvent?.id === finalBranch.headEventId) {
          this.finalizeWorkProposal(branchId);
        }
        if (
          currentSurface.foregroundBranchId === branchId &&
          this.workspaceRoot && touchedHeavyWork &&
          this.preWorkAnchors.has(branchId)
        ) {
          const workspace = this.makeWorkspace(finalBranch);
          const patches = workspace.buildPendingPatchDrafts();
          if (patches.length > 0 && finalBranch.headEventId) {
            const items: ProposalItem[] = patches.map((patchDraft) => ({
              itemId: newId("pi"),
              kind: "patch",
              evidenceKind: "tool_observation",
              summary: `${patchDraft.operation} ${patchDraft.relativePath}`,
              evidenceRefs: [finalBranch.headEventId!],
              scopeTags: finalBranch.taint,
              patchDraft,
              decision: "pending",
              adoptedReceiptId: null,
            }));
            this.propose(branchId, {
              summary: lastAssistantEvent
                ? conciseSummary(extractAssistantText((lastAssistantEvent.payload as { message: AssistantMessage }).message)) || "Work completed"
                : "Work completed",
              items,
            });
          }
        }
        this.preWorkAnchors.delete(branchId);

        // Flush any compaction completed while this turn was running, and schedule non-blocking
        // background compaction if foreground context crossed softLimitTokens.
        this.flushPendingCompaction(branchId);
        if (
          this.autoCompactBackground &&
          finalBranch.role === "main" &&
          currentSurface.foregroundBranchId === branchId &&
          this.store.listOpenToolInvocations(branchId).length === 0
        ) {
          this.maybeScheduleBackgroundCompaction(branchId);
        }
      }
      return lastAssistantEvent;
    } catch (error) {
      if (!controller.signal.aborted && !(error instanceof ModelAbortedError)) throw error;
      this.emit({
        type: "turn_interrupted",
        branchId,
        reason: error instanceof Error ? error.message : "Interrupted",
      });
      return null;
    } finally {
      if (this.abortControllers.get(branchId) === controller) {
        this.abortControllers.delete(branchId);
        this.runBaselines.delete(branchId);
        if (!leaveSuspended) this.preWorkAnchors.delete(branchId);
      }
      const current = this.store.getBranch(branchId);
      if (!leaveSuspended && current?.activeRunId === lease.runId && current.executionGeneration === lease.executionGeneration) {
        try {
          this.closeInterruptedTools(current, lease.runId);
        } finally {
          this.store.updateBranchRunStatus(branchId, "idle", fencing);
          this.emit({ type: "branch_status", branchId, role: current.role, runStatus: "idle", goal: current.goal });
        }
      }
    }
  }

  private async executeInvocation(
    branchId: string,
    inv: ToolInvocationRecord,
    fencing: { runId: string; executionGeneration: number },
    signal: AbortSignal,
  ): Promise<void> {
    const branch = this.requireBranch(branchId);
    if (
      branch.lifecycleStatus !== "active" ||
      branch.activeRunId !== fencing.runId ||
      branch.executionGeneration !== fencing.executionGeneration
    ) {
      return;
    }

    this.emit({ type: "tool_started", branchId, toolName: inv.toolName, invocationId: inv.id });
    signal.throwIfAborted();
    const identity = this.requireIdentity();
    const surface = this.requireSurface(branch.surfaceId);
    const allowedTools = this.effectiveToolsForBranch(branch).map((t) => t.name);
    const def = this.tools.getDefinition(inv.toolName);

    let resultText = "";
    let isError = false;
    let artifactRefs: string[] = [];

    if (!def || !allowedTools.includes(inv.toolName)) {
      resultText = `Tool ${inv.toolName} is not available for role ${branch.role}`;
      isError = true;
    } else {
      const policyDecision = this.policy.authorizeToolCall({
        branch,
        identity,
        surface,
        toolName: inv.toolName,
        arguments: inv.arguments,
      });
      const hookDecision =
        policyDecision.kind === "allow" && this.hooks.beforeTool
          ? await this.hooks.beforeTool({ branch, toolName: inv.toolName, arguments: inv.arguments })
          : policyDecision;

      if (hookDecision.kind === "block") {
        resultText = hookDecision.reason;
        isError = true;
      } else if (hookDecision.kind === "defer_to_branch") {
        resultText = `Action deferred to ${hookDecision.role} branch: ${hookDecision.request.query}`;
        isError = true;
      } else {
        const workspace = this.makeWorkspace(branch);
        const ctx: ToolRuntimeContext = {
          branch,
          surface,
          identity: this.requireIdentity(),
          workspace,
          store: this.store,
          signal,
          onForkRequest: async ({ goal, scopePaths, mode }) => {
            const preAnchorId = this.preWorkAnchors.get(branchId);
            if (!preAnchorId) throw new RequestConflictError("Missing pre-call anchor for fork()");
            const requestedCapabilities: Capability[] | undefined = scopePaths?.length
              ? [
                  { kind: "fs.read", roots: scopePaths },
                  { kind: "exec.bash", network: true },
                  { kind: "fs.write", roots: scopePaths, mode: "stage_patch" },
                  { kind: "branch.fork", allowedRoles: ["work"], maxDepth: Math.max(0, branch.budgetLimit.maxDepth - 1) },
                ]
              : undefined;
            const child = this.fork(preAnchorId, {
              role: "work",
              goal,
              requestedCapabilities,
              workspaceMode: this.workWorkspaceMode,
            });
            if (mode === "foreground") {
              const interrupt = () => this.abortActiveTurn(child.id);
              signal.addEventListener("abort", interrupt, { once: true });
              try {
                signal.throwIfAborted();
                const answer = await this.runBranch(child.id);
                signal.throwIfAborted();
                if (!answer || (answer.payload as { message: AssistantMessage }).message.stopReason === "toolUse") {
                  return { branchId: child.id, status: "interrupted" };
                }
                if (this.autoDistillBackground) await this.distill(child.id);
                else if (this.autoProposeBackground) this.finalizeWorkProposal(child.id);
                return { branchId: child.id, status: "completed" };
              } finally {
                signal.removeEventListener("abort", interrupt);
              }
            }
            if (this.autoDistillBackground || this.autoProposeBackground) {
              void this.launchBackgroundWork(child.id);
              return { branchId: child.id, status: "running" };
            }
            return { branchId: child.id, status: "queued" };
          },
        };
        signal.throwIfAborted();
        const execResult = await def.execute(inv.arguments, ctx);
        signal.throwIfAborted();
        resultText = execResult.text;
        isError = execResult.isError;
        artifactRefs = execResult.artifactRefs ?? [];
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
        content: [{ type: "text", text: resultText }],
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
    opts: { keepRecentEvents?: number; coveredThroughEventId?: string; major?: boolean; background?: boolean } = {},
  ): CompactionPlan | null {
    const modelTools = this.effectiveToolsForBranch(branch);
    const snapshot = this.store.getBranchProjectionInput(branch.id, { modelTools });
    snapshot.identity = this.effectiveIdentity(snapshot.identity);
    snapshot.workspaceKey = this.workspaceRoot ?? undefined;
    const { identity, activeCheckpoint, ancestryEvents: ancestry, toolInvocationsByAssistantEvent } = snapshot;
    const inputHeadEventId = snapshot.branch.headEventId;
    if (!inputHeadEventId) return null;
    const previous = activeCheckpoint?.payload as CheckpointEventPayload | undefined;
    const { softLimitTokens, keepRecentTokens, hardReserveTokens } = identity.config.compaction;
    const projected = this.projector.projectTurn(snapshot);
    const oversized = !!previous?.view && (projected.frozenTokens ?? 0) > softLimitTokens * 0.4;
    const hasUnmergedMinorChain = !!previous?.view && previous.view.baseCheckpointEventId !== null;
    const tailPastHysteresis = (projected.liveTailTokens ?? 0) > keepRecentTokens + 512;
    const urgentOversizedMajor = oversized && hasUnmergedMinorChain;
    if (opts.background) {
      if (projected.tokenEstimate < softLimitTokens) return null;
      if (previous && !urgentOversizedMajor && !projected.checkpointBypassedForTaint &&
          projected.tokenEstimate < softLimitTokens + hardReserveTokens &&
          !tailPastHysteresis) {
        return null;
      }
    }
    // Never extend a rejected chain. An independent view can recover using
    // the authorized prefix plus the replayed tail under today's policy.
    // Avoid every-turn Major thrashing when an already-major view legitimately keeps >40% verbatim turns.
    const major = !!opts.major || projected.checkpointBypassedForTaint ||
      (oversized && (hasUnmergedMinorChain || tailPastHysteresis || !opts.background));
    const selection = {
      ancestry, toolInvocationsByAssistantEvent, keepRecentTokens,
      prevCoveredThroughEventId: previous?.coveredThroughEventId,
      keepRecentEvents: opts.keepRecentEvents,
      explicitCoveredThroughEventId: opts.coveredThroughEventId,
    };
    let cut = selectSafeCompactionCut(selection);
    if (!cut && opts.keepRecentEvents === undefined && opts.coveredThroughEventId === undefined) {
      if (!opts.background) {
        cut = selectSafeCompactionCut({ ...selection, keepRecentEvents: major ? 0 : 2 }) ??
          selectSafeCompactionCut({ ...selection, keepRecentEvents: 0 });
      } else if (urgentOversizedMajor || projected.checkpointBypassedForTaint ||
                 projected.tokenEstimate >= softLimitTokens + hardReserveTokens) {
        cut = selectSafeCompactionCut({ ...selection, keepRecentEvents: 2 }) ??
          selectSafeCompactionCut({ ...selection, keepRecentEvents: 0 });
      }
    }
    return cut ? { snapshot, inputHeadEventId, cut, previous, major } : null;
  }

  private async prepareCompaction(
    plan: CompactionPlan,
    opts: { mode: "async" | "sync_hard_limit" | "manual"; signal: AbortSignal },
  ): Promise<PreparedCompaction> {
    const { snapshot, previous, inputHeadEventId, cut, major } = plan;
    const { identity, surface, branch, ancestryEvents: ancestry } = snapshot;
    const branchId = branch.id;
    const prevEpoch = previous?.epochNo ?? 0;
    const previousIndex = ancestry.findIndex(event => event.id === previous?.coveredThroughEventId);
    const baseCheckpointEventId = major ? null : branch.activeCheckpointEventId;
    const projected = this.projector.projectTurn({
      ...snapshot,
      suffixInstruction: {
        kind: "compact",
        compactRange: { start: major ? 0 : previousIndex + 1, end: cut.cutIndex + 1 },
        instruction: buildCompactInstruction({
          prevEpoch, major, previousView: !!previous?.view, keptEventCount: cut.keptCount,
        }),
      },
    });

    this.emit({
      type: "compaction_started",
      branchId,
      tokenEstimate: projected.tokenEstimate,
      softLimitTokens: identity.config.compaction.softLimitTokens,
      mode: opts.mode,
    });

    const message = await this.completeModel({
      branch,
      modelRef: this.resolveModelRef("compact"),
      projected,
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
      derivedFromEventIds: parsed.folds && manifest ? manifest.eventIds : coveredSlice.map(event => event.id),
      derivedFromCardIds: [...derived],
      recentUntrustedTokens: recentMemoryWindow(authorized).tokens,
      taintCeiling,
      policyVersion: identity.policyVersion,
    };

    return {
      branchId,
      autoFacts: [...latestFacts.values()].map(row => row.fact),
      surfaceId: surface.id,
      payload,
      secrecy: taintCeiling,
      audience: surface.allowedScopes,
      expectedPolicyVersion: identity.policyVersion,
      keptEvents: cut.keptCount,
    };
  }

  private commitPreparedCompaction(prepared: PreparedCompaction, requireForeground: boolean): EventRecord | null {
    const branch = this.store.getBranch(prepared.branchId);
    if (!branch || branch.lifecycleStatus !== "active") {
      this.emit({ type: "compaction_discarded", branchId: prepared.branchId, reason: "branch_inactive" });
      return null;
    }
    if (requireForeground) {
      const surface = this.store.getSurface(prepared.surfaceId);
      if (!surface || surface.foregroundBranchId !== prepared.branchId) {
        this.emit({ type: "compaction_discarded", branchId: prepared.branchId, reason: "stale_after_split" });
        return null;
      }
    }
    const { checkpointEvent, createdFacts } = this.store.commitCheckpoint({
      autoFacts: prepared.autoFacts,
      branchId: prepared.branchId,
      payload: prepared.payload,
      secrecy: prepared.secrecy,
      audience: prepared.audience,
      expectedPolicyVersion: prepared.expectedPolicyVersion,
    });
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
      if (error instanceof StaleEpochError || error instanceof RequestConflictError) {
        this.emit({ type: "compaction_discarded", branchId, reason: error.message });
        return null;
      }
      throw error;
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
    if (!branch || branch.lifecycleStatus !== "active" || !branch.headEventId) return null;
    const surface = this.store.getSurface(branch.surfaceId);
    if (!surface || surface.foregroundBranchId !== branchId) return null;

    const plan = this.resolveCompactionPlan(branch, { background: true });
    if (!plan) return null;

    const controller = new AbortController();
    this.compactionAbortControllers.set(branchId, controller);

    const task = (async () => {
      try {
        const prepared = await this.prepareCompaction(plan, { mode: "async", signal: controller.signal });
        if (controller.signal.aborted) return;

        const current = this.store.getBranch(branchId);
        const currentSurface = current ? this.store.getSurface(current.surfaceId) : null;
        if (
          !current ||
          current.lifecycleStatus !== "active" ||
          !currentSurface ||
          currentSurface.foregroundBranchId !== branchId
        ) {
          this.emit({ type: "compaction_discarded", branchId, reason: "stale_after_split" });
          return;
        }

        // If foreground is idle at a clean boundary, commit immediately; otherwise defer to next turn boundary.
        this.pendingCompactions.set(branchId, prepared);
        if (current.runStatus === "idle" && this.store.listOpenToolInvocations(branchId).length === 0) {
          this.flushPendingCompaction(branchId);
        }
      } catch (error) {
        if (controller.signal.aborted) {
          this.emit({ type: "compaction_discarded", branchId, reason: "aborted" });
        } else if (error instanceof StaleEpochError || error instanceof RequestConflictError) {
          this.emit({ type: "compaction_discarded", branchId, reason: error.message });
        } else {
          this.emit({
            type: "branch_error",
            branchId,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        this.compactionAbortControllers.delete(branchId);
        this.activeCompactions.delete(branchId);
      }
    })();

    this.activeCompactions.set(branchId, task);
    return task;
  }

  /**
   * Native Fork Compact (`compact`):
   * Suffix-Only prefix-preserving single-turn compaction from the branch's live native context.
   * Preserves recent verbatim turns per `keepRecentTokens` (or explicit `keepRecentEvents`),
   * maintains dual boundaries (`inputHeadEventId` vs `coveredThroughEventId`), and commits via Store CAS (T13).
   */
  async compact(
    branchId: string,
    opts?: { keepRecentEvents?: number; coveredThroughEventId?: string; major?: boolean; mode?: "manual" | "sync_hard_limit"; signal?: AbortSignal },
  ): Promise<EventRecord> {
    if (this.suffixControllers.has(branchId)) throw new RequestConflictError("A suffix request is already running");
    const controller = new AbortController();
    this.suffixControllers.set(branchId, { kind: "compact", controller });
    const signal = opts?.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
    try {
      const plan = this.resolveCompactionPlan(this.requireBranch(branchId), opts);
      if (!plan) throw new RequestConflictError("No eligible safe cut to compact on branch " + branchId);
      const prepared = await this.prepareCompaction(plan, { mode: opts?.mode ?? "manual", signal });
      signal.throwIfAborted();
      const checkpoint = this.commitPreparedCompaction(prepared, false);
      if (!checkpoint) throw new RequestConflictError("Compaction discarded for inactive branch " + branchId);
      return checkpoint;
    } finally {
      this.suffixControllers.delete(branchId);
    }
  }
}

export function createHarness(options: HarnessOptions): DefaultIthacaHarness {
  return new DefaultIthacaHarness(options);
}
