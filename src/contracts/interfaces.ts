import type {
  Api,
  AssistantMessage,
  Context,
  ImageContent,
  JsonObject,
  Model,
  Tool,
  ToolChoice,
  ToolResultMessage,
  Usage,
} from "@earendil-works/pi-ai";
import type {
  AvailableModelInfo,
  AnchorRecord,
  AnchorRecoverability,
  ArtifactKind,
  ArtifactRecord,
  BranchControlAction,
  BranchControlAuthSnapshot,
  BranchLifecycleStatus,
  BranchProjectionInput,
  BranchRecord,
  BranchRole,
  BranchRunStatus,
  BudgetLimits,
  Capability,
  CheckpointEventPayload,
  EventKind,
  EventPayload,
  EventRecord,
  EvidenceKind,
  EvidenceRequirement,
  ForkContextPayload,
  ForkContextMode,
  ForkSurface,
  IdentityConfig,
  IdentityRecord,
  InboxDeliveryKind,
  InboxItemRecord,
  JoinRequest,
  MemoryCardFields,
  MemoryCardRecord,
  MemoryScope,
  ModelRef,
  ProjectedModelRequest,
  ProposalItem,
  ProposalPatchDraft,
  ProposalRecord,
  ReasoningEffort,
  ReceiptRecord,
  ScopeTag,
  ShellSignalName,
  ShellStdinMode,
  ShellSurface,
  ShellSessionAuthSnapshot,
  SurfaceAudienceKind,
  SurfaceRecord,
  ToolInvocationRecord,
  ToolInvocationStatus,
  TrapDecision,
  WorkspaceMode,
  WorkspaceOverlayMap,
  WorktreeManifest,
} from "./types.ts";
import type { ProcessManager } from "../runtime/process-manager.ts";

// ============================================================================
// Typed Domain Errors (erasableSyntaxOnly: no constructor parameter properties)
// ============================================================================

export class IthacaError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "IthacaError";
    this.code = code;
  }
}

export class CrossIdentityReferenceError extends IthacaError {
  readonly expectedIdentityId: string;
  readonly actualIdentityId: string;
  readonly entityId: string;

  constructor(expectedIdentityId: string, actualIdentityId: string, entityId: string) {
    super(
      "CROSS_IDENTITY_REF",
      `Entity ${entityId} belongs to identity ${actualIdentityId}, expected ${expectedIdentityId}`,
    );
    this.name = "CrossIdentityReferenceError";
    this.expectedIdentityId = expectedIdentityId;
    this.actualIdentityId = actualIdentityId;
    this.entityId = entityId;
  }
}

export class RequestConflictError extends IthacaError {
  constructor(message: string) {
    super("REQUEST_CONFLICT", message);
    this.name = "RequestConflictError";
  }
}

export class PolicyDeniedError extends IthacaError {
  constructor(message: string) {
    super("POLICY_DENIED", message);
    this.name = "PolicyDeniedError";
  }
}

export class BudgetExceededError extends IthacaError {
  constructor(message: string) {
    super("BUDGET_EXCEEDED", message);
    this.name = "BudgetExceededError";
  }
}

export class StaleEpochError extends IthacaError {
  constructor(message: string) {
    super("STALE_EPOCH", message);
    this.name = "StaleEpochError";
  }
}

export class AnchorBoundaryError extends IthacaError {
  constructor(message: string) {
    super("ANCHOR_BOUNDARY", message);
    this.name = "AnchorBoundaryError";
  }
}

export class ToolGroupError extends IthacaError {
  constructor(message: string) {
    super("TOOL_GROUP_ERROR", message);
    this.name = "ToolGroupError";
  }
}

// ============================================================================
// Worktree 1A Contract: IthacaStore (Sole Owner of node:sqlite)
// ============================================================================

export interface BootstrapIdentityInput {
  id?: string;
  name: string;
  systemPrompt: string;
  config: IdentityConfig;
  defaultCapabilities: Capability[];
  budgetLimit: BudgetLimits;
  workspaceMode?: WorkspaceMode;
  workspaceRoot?: string | null;
}

export interface CreateSurfaceInput {
  id: string;
  title?: string | null;
  workspaceRoot?: string | null;
  identityId: string;
  audienceKind: SurfaceAudienceKind;
  allowedScopes: ScopeTag[];
  capabilities?: Capability[];
  workspaceMode?: WorkspaceMode;
  workspaceRef?: string | null;
}

export interface AppendEventInput {
  id?: string;
  identityId: string;
  surfaceId: string;
  branchId: string;
  kind: EventKind;
  payload: EventPayload;
  sourceEventId?: string | null;
  secrecy: ScopeTag[];
  audience: ScopeTag[];
  evidenceKind: EvidenceKind;
  artifactRefs?: string[];
  tokenEstimate?: number;
  idempotencyKey?: string | null;
  /** Optional fencing check against branch.activeRunId and executionGeneration */
  fencing?: { runId: string; executionGeneration: number };
}

export interface OpenToolGroupInput {
  identityId: string;
  surfaceId: string;
  branchId: string;
  assistantMessage: AssistantMessage;
  recalledCardIds?: string[];
  secrecy: ScopeTag[];
  audience: ScopeTag[];
  runId: string;
  executionGeneration: number;
  replaySafeByToolName?: Record<string, boolean>;
  idempotencyKey?: string | null;
}

export interface CompleteToolInvocationInput {
  invocationId: string;
  runId: string;
  executionGeneration: number;
  resultMessage: ToolResultMessage;
  status: "completed" | "failed" | "cancelled" | "interrupted";
  secrecy: ScopeTag[];
  audience: ScopeTag[];
  artifactRefs?: string[];
  synthetic?: boolean;
  reason?: "cancelled" | "interrupted" | "timeout";
}

export interface CreateBranchFromAnchorInput {
  contextMode?: ForkContextMode;
  initialRunStatus?: "idle" | "queued";
  id?: string;
  identityId: string;
  surfaceId: string;
  anchorId: string;
  role: BranchRole;
  goal: string | null;
  capabilities: Capability[];
  workspaceMode: WorkspaceMode;
  workspaceRef?: string | null;
  secrecyCeiling: ScopeTag[];
  taint: ScopeTag[];
  budgetLimit: BudgetLimits;
  /** If true, fork does NOT inherit anchor.eventId as parentEventId (declassified handoff) */
  declassifiedStart?: boolean;
  worldSource?: "anchor" | "parent_live";
  forkContext?: ForkContextPayload;
}

export interface SplitForegroundInput {
  surfaceId: string;
  oldBranchId: string;
  anchorId: string;
  expectedHeadVersion?: number;
  keepEventIds: string[];
  newUserMessage?: {
    channel?: "interactive" | "task";
    workspaceKey?: string;
    text: string;
    actorId?: string;
    idempotencyKey?: string | null;
  };
  workerGoal?: string | null;
  workerStatusNote?: string;
}

export interface SplitForegroundResult {
  newForegroundBranch: BranchRecord;
  workerBranch: BranchRecord;
  carriedEvents: EventRecord[];
  newUserEvent: EventRecord | null;
}

export interface CommitCheckpointInput {
  /** Only an independent Major view may re-fold an unchanged boundary. */
  major?: boolean;
  autoFacts?: AutoFactInput[];
  branchId: string;
  payload: CheckpointEventPayload;
  secrecy: ScopeTag[];
  audience: ScopeTag[];
  expectedPolicyVersion?: number;
}

export interface EnqueueInboxInput {
  identityId: string;
  targetBranchId: string;
  deliveryKind: InboxDeliveryKind;
  sourceEventId?: string | null;
  payload: JsonObject;
  secrecy: ScopeTag[];
  idempotencyKey?: string | null;
}

export interface CreateProposalInput {
  identityId: string;
  surfaceId: string;
  branchId: string;
  sourceHeadEventId: string;
  policyVersion: number;
  summary: string;
  items: ProposalItem[];
  secrecy: ScopeTag[];
}

export interface CreateArtifactInput {
  id?: string;
  identityId: string;
  branchId: string;
  eventId?: string | null;
  kind: ArtifactKind;
  path?: string | null;
  content: string | Uint8Array;
  secrecy: ScopeTag[];
  evidenceKind: EvidenceKind;
}

export interface CreateMemoryCardInput extends MemoryCardFields {
  id?: string;
  identityId: string;
  lineageId?: string;
  supersedesCardId?: string | null;
  scope: MemoryScope;
  audienceId: string;
  title: string;
  body: string;
  pinned?: boolean;
  status: "candidate" | "active";
  evidenceKind: EvidenceKind;
  evidenceRefs: string[];
  derivedFrom?: string[];
  validUnder?: Record<string, string>;
  tags?: string[];
  secrecy: ScopeTag[];
  originProposalId?: string | null;
  originReceiptId?: string | null;
}

export interface AutoFactInput extends Omit<CreateMemoryCardInput, "pinned" | "status" | "memoryTier"> {
  canonicalKey: string;
}

export interface PatchApplicator {
  applyPatch(
    patch: ProposalPatchDraft,
    item: ProposalItem,
  ): {
    outcome: "accepted" | "already_satisfied" | "conflict" | "error";
    beforeSha256?: string | null;
    afterSha256?: string | null;
    errorText?: string | null;
  };
}

export interface IthacaStore {
  close(): void;

  // Identity & Surface bootstrap
  bootstrapIdentity(input: BootstrapIdentityInput): {
    identity: IdentityRecord;
    privateSurface: SurfaceRecord;
    mainBranch: BranchRecord;
  };
  getIdentity(identityId: string): IdentityRecord | null;
  updateIdentityConfig(
    identityId: string, config: IdentityConfig, capabilities?: Capability[],
    global?: Pick<BootstrapIdentityInput, "name" | "systemPrompt" | "budgetLimit"> | string,
    budgetLimit?: BudgetLimits, mainWorkspaceMode?: WorkspaceMode,
    mainSurfaceId?: string,
  ): IdentityRecord;
  revokeScopes(
    identityId: string,
    scopes: ScopeTag[],
    reason?: string,
  ): { identity: IdentityRecord; revokedCardIds: string[] };

  createSurface(input: CreateSurfaceInput): {
    surface: SurfaceRecord;
    foregroundBranch: BranchRecord;
  };
  getSurface(surfaceId: string): SurfaceRecord | null;
  updateSurfaceMeta(surfaceId: string, meta: Partial<Pick<SurfaceRecord, "title" | "workspaceRoot">>): SurfaceRecord;
  listSurfaces(identityId: string): SurfaceRecord[];

  // Branch & Run Lease Management
  getBranch(branchId: string): BranchRecord | null;
  listBranches(identityId: string, filter?: { surfaceId?: string; lifecycleStatus?: BranchLifecycleStatus; role?: BranchRole }): BranchRecord[];
  acquireRunLease(branchId: string): { branch: BranchRecord; runId: string; executionGeneration: number };
  updateBranchRunStatus(
    branchId: string,
    runStatus: BranchRunStatus,
    fencing?: { runId: string; executionGeneration: number },
  ): BranchRecord;
  saveWorktreeManifest(branchId: string, manifest: WorktreeManifest): void;
  setBranchWorkspaceRef(branchId: string, workspaceRef: string): BranchRecord;
  getWorktreeManifest(branchId: string): WorktreeManifest | null;
  listAbandonedWorktrees(identityId: string): BranchRecord[];
  clearWorktree(branchId: string): void;
  updateBranchOverlay(branchId: string, overlay: WorkspaceOverlayMap): BranchRecord;
  updateBranchTaint(branchId: string, additionalTaint: ScopeTag[]): BranchRecord;
  cancelBranch(branchId: string, reason?: string): {
    branch: BranchRecord;
    closedInvocations: ToolInvocationRecord[];
  };
  archiveBranch(branchId: string): BranchRecord;
  recoverInterruptedRuns(identityId: string): {
    interruptedBranches: BranchRecord[];
    closedInvocations: ToolInvocationRecord[];
  };

  // Anchors & Events (Single-Parent Immutable Tree)
  createAnchor(branchId: string, recoverability?: AnchorRecoverability): AnchorRecord;
  getAnchor(anchorId: string): AnchorRecord | null;
  appendEvent(input: AppendEventInput): EventRecord;
  getEvent(eventId: string): EventRecord | null;
  eventByKey(identityId: string, key: string): EventRecord | null;
  getAncestry(headEventId: string): EventRecord[];
  isAncestor(ancestorEventId: string, descendantEventId: string): boolean;

  // Atomic Tool Groups (Astra P0.3 + Carbon Deadlock Prevention)
  openToolGroup(input: OpenToolGroupInput): {
    assistantEvent: EventRecord;
    invocations: ToolInvocationRecord[];
  };
  completeToolInvocation(input: CompleteToolInvocationInput): {
    invocation: ToolInvocationRecord;
    resultEvent: EventRecord;
    groupClosed: boolean;
  };
  listOpenToolInvocations(branchId: string): ToolInvocationRecord[];
  reclaimInterruptedToolInvocations(
    branchId: string,
    fencing: { runId: string; executionGeneration: number },
  ): ToolInvocationRecord[];
  getToolInvocationsForEvents(assistantEventIds: string[]): Record<string, ToolInvocationRecord[]>;

  // Fork, Split & Checkpoint CAS
  forkFromAnchor(input: CreateBranchFromAnchorInput): BranchRecord;
  splitForeground(input: SplitForegroundInput): SplitForegroundResult;
  commitCheckpoint(input: CommitCheckpointInput): {
    branch: BranchRecord;
    checkpointEvent: EventRecord;
    createdFacts?: MemoryCardRecord[];
  };

  // Inbox (Steer / Follow-up / Fault Delivery)
  enqueueInbox(input: EnqueueInboxInput): InboxItemRecord;
  listQueuedInbox(branchId: string): InboxItemRecord[];
  cancelQueuedInboxByPrefix?(targetBranchId: string, idempotencyPrefix: string): number;
  drainInboxAtBoundary(
    branchId: string,
    kinds?: InboxDeliveryKind[],
  ): { deliveredItems: InboxItemRecord[]; events: EventRecord[] };

  // Artifacts (inline up to the configured byte limit, otherwise a disk blob)
  createArtifact(input: CreateArtifactInput): ArtifactRecord;
  getArtifact(artifactId: string): ArtifactRecord | null;
  readArtifactBytes(artifactId: string): Buffer | null;
  readArtifactContent(artifactId: string): string | null;

  // Proposals & Receipts (ACID CAS + T06/T07/T12)
  createProposal(input: CreateProposalInput): ProposalRecord;
  getProposal(proposalId: string): ProposalRecord | null;
  listProposals(identityId: string, filter?: { surfaceId?: string; status?: ProposalRecord["status"]; branchId?: string }): ProposalRecord[];
  joinProposal(request: JoinRequest, options?: {
    workspaceKey?: string;
    automatic?: boolean;
    keepConflictsPending?: boolean;
    validatePersonalEvidence?: (item: ProposalItem, proposal: ProposalRecord) => void;
    patchApplicator?: PatchApplicator;
  }): { receipt: ReceiptRecord; proposal: ProposalRecord; replay: boolean };
  getReceiptByRequestId(requestId: string): ReceiptRecord | null;

  // Memory Cards (Immutable Supersedes Chain)
  upsertAutoFactCard(input: AutoFactInput): { card: MemoryCardRecord; changed: boolean };
  retractMemoryCard(identityId: string, cardId: string): MemoryCardRecord | null;
  createMemoryCard(input: CreateMemoryCardInput): MemoryCardRecord;
  getMemoryCard(cardId: string): MemoryCardRecord | null;
  listMemoryCards(identityId: string, filter?: { status?: MemoryCardRecord["status"][]; scope?: MemoryScope }): MemoryCardRecord[];
  markCardStatus(cardId: string, status: MemoryCardRecord["status"]): MemoryCardRecord;

  // Hierarchical Shared Budget (Walks branch -> ancestors -> identity)
  reserveBudget(branchId: string, estimatedTokens: number, housekeeping?: boolean): void;
  settleBudget(branchId: string, reservedTokens: number, actual: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    turns: number;
  }): void;

  // Single-Snapshot Read for Pure Functional Projector
  getBranchProjectionInput(
    branchId: string,
    options: {
      modelTools: Tool[];
      suffixInstruction?: BranchProjectionInput["suffixInstruction"];
      targetModel?: Model<Api>;
    },
  ): BranchProjectionInput;
}

// ============================================================================
// Worktree 1B Contract: Pure PolicyEngine & Pure Projector (ZERO SQLite / IO)
// ============================================================================

export interface ForkCardSelectionInput {
  cards: MemoryCardRecord[];
  surface: SurfaceRecord;
  branchSecrecyCeiling: ScopeTag[];
  revokedScopes: ScopeTag[];
  goal: string;
  scopeTags?: ScopeTag[];
  workspaceBaseline?: Record<string, string>;
  budgetTokens: number;
  unsandboxedExec?: boolean;
}

export interface ForkCardSelectionResult {
  selectedCards: MemoryCardRecord[];
  staleWarnings: string[];
  taintAdded: ScopeTag[];
  omittedByAudienceCount: number;
}

export interface PolicyEngine {
  attenuateCapabilities(
    parent: Capability[],
    requested?: Capability[],
    options?: {
      role: BranchRole;
      workspaceMode: WorkspaceMode;
      revokedScopes?: ScopeTag[];
    },
  ): Capability[];

  validateWorkspaceCapabilityCoherence(
    capabilities: Capability[],
    workspaceMode: WorkspaceMode,
  ): { ok: true } | { ok: false; reason: string };

  canFlow(
    sourceSecrecy: ScopeTag[],
    targetAllowedScopes: ScopeTag[],
    revokedScopes?: ScopeTag[],
  ): boolean;

  unionScopes(...sets: ScopeTag[][]): ScopeTag[];

  canZeroCopyInheritPrefix(
    parentTaint: ScopeTag[],
    childClearance: ScopeTag[],
    revokedScopes?: ScopeTag[],
  ): boolean;

  authorizeToolCall(input: {
    shellSession?: ShellSessionAuthSnapshot;
    targetBranch?: BranchControlAuthSnapshot;
    branch: BranchRecord;
    identity: IdentityRecord;
    surface: SurfaceRecord;
    toolName: string;
    arguments: JsonObject;
  }): TrapDecision;

  validateEvidenceForCard(input: {
    scope: MemoryScope;
    evidenceKind: EvidenceKind;
    evidenceRefs: string[];
    referencedEvents: EventRecord[];
  }): { ok: true } | { ok: false; reason: string };

  selectCardsForFork(input: ForkCardSelectionInput): ForkCardSelectionResult;

  isCardValidUnder(
    card: MemoryCardRecord,
    currentBaseline?: Record<string, string>,
  ): { valid: boolean; reason?: string };

  canInspect(
    resourceSecrecy: ScopeTag[],
    surfaceAllowedScopes: ScopeTag[],
    revokedScopes: ScopeTag[],
  ): boolean;
}

export interface Projector {
  projectTurn(input: BranchProjectionInput): ProjectedModelRequest;
}

// ============================================================================
// Worktree 1C Contract: WorkspaceView (VirtualOverlayFS), Tools & ModelDriver
// ============================================================================

export interface WorkspaceReadResult {
  content: string;
  sha256: string;
  byteLength: number;
  fromOverlay: boolean;
}

export interface WorkspaceWriteResult {
  relativePath: string;
  staged: boolean;
  overlay: WorkspaceOverlayMap;
  patchDraft?: ProposalPatchDraft;
}

export interface WorkspaceListEntry {
  name: string;
  relativePath: string;
  kind: "file" | "dir";
  staged?: boolean;
}

export interface WorkspaceListResult {
  relativePath: string;
  entries: WorkspaceListEntry[];
  truncated: boolean;
}

export interface WorkspaceFindResult {
  files: string[];
  truncated: boolean;
}

export interface WorkspaceGrepMatch {
  relativePath: string;
  lineNumber: number;
  line: string;
  fromOverlay: boolean;
}

export interface WorkspaceGrepResult {
  matches: WorkspaceGrepMatch[];
  truncated: boolean;
  filesSearched: number;
}

export interface WorkspaceImage {
  relativePath: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  base64Data: string;
  byteLength: number;
}

export interface WorkspaceView {
  readonly mode: WorkspaceMode;
  readonly rootDir: string;
  readFile(relativePath: string, filterPath?: (path: string) => boolean): WorkspaceReadResult;
  readImageFile?(relativePath: string, filterPath?: (path: string) => boolean): WorkspaceImage | null;
  listDir(relativePath?: string, opts?: {
    limit?: number;
    showHidden?: boolean;
    filterPath?: (relativePath: string) => boolean;
  }): WorkspaceListResult;
  findFiles(opts?: {
    path?: string;
    pattern?: string;
    limit?: number;
    showHidden?: boolean;
    filterPath?: (relativePath: string) => boolean;
  }): WorkspaceFindResult;
  grepFiles(opts: {
    pattern: string;
    path?: string;
    glob?: string;
    ignoreCase?: boolean;
    literal?: boolean;
    limit?: number;
    filterPath?: (relativePath: string) => boolean;
  }): WorkspaceGrepResult;
  writeFile(relativePath: string, content: string): WorkspaceWriteResult;
  editFile(relativePath: string, oldText: string, newText: string): WorkspaceWriteResult;
  getOverlay(): WorkspaceOverlayMap;
  buildPendingPatchDrafts(): ProposalPatchDraft[];
  applyPatchToOverlay?(patch: ProposalPatchDraft): {
    outcome: "accepted" | "already_satisfied" | "conflict" | "error";
    beforeSha256: string | null;
    afterSha256: string | null;
    errorText?: string | null;
  };
  applyPatchToDisk(patch: ProposalPatchDraft): {
    outcome: "accepted" | "already_satisfied" | "conflict" | "error";
    beforeSha256: string | null;
    afterSha256: string | null;
    errorText?: string | null;
  };
}

export interface ToolRuntimeContext {
  branch: BranchRecord;
  surface: SurfaceRecord;
  identity: IdentityRecord;
  workspace: WorkspaceView;
  skillContent?: string;
  store: Pick<
    IthacaStore,
    "createArtifact" | "getArtifact" | "readArtifactContent" | "getMemoryCard" | "listMemoryCards" | "getAncestry"
  > & Partial<Pick<IthacaStore, "readArtifactBytes" | "getBranch" | "getSurface">>;
  signal?: AbortSignal;
  processManager?: ProcessManager;
  shellSurface?: ShellSurface;
  forkSurface?: ForkSurface;
  defaultYieldMs?: number;
  enableScratch?: boolean;
  deadlineAt?: number | null;
  shellWorkspaceRoot?: (branch: BranchRecord, workspace?: "branch" | "scratch") => string;
  wrapCommand?: (branch: BranchRecord, command: string, workspaceRoot: string) => { file: string; argsPrefix: string[] } | undefined;
  readArtifact?: (id: string) => { content: string; secrecy: ScopeTag[] };
  onBranchRequest?: (args: {
    action: BranchControlAction;
    branchId?: string;
    paths?: string[];
  }) => Promise<ToolExecutionResult>;
  onForkRequest?: (args: {
    goal: string;
    scopePaths?: string[];
    deliverPaths?: string[];
    context?: "inherit" | "fresh";
    mode?: "background" | "foreground";
  }) => Promise<{
    branchId: string;
    status: string;
    summary?: string;
    workspaceMode?: WorkspaceMode;
    patchCount?: number;
    artifactId?: string;
    proposalId?: string;
    patchPaths?: string[];
    stagedDiffArtifactId?: string;
    taintAdded?: ScopeTag[];
  }>;
}

export interface ToolExecutionResult {
  images?: ImageContent[];
  text: string;
  isError: boolean;
  artifactRefs?: string[];
  updatedOverlay?: WorkspaceOverlayMap;
  taintAdded?: ScopeTag[];
}

export interface ToolDefinition {
  tool: Tool;
  replaySafe: boolean;
  execute(args: JsonObject, ctx: ToolRuntimeContext): Promise<ToolExecutionResult>;
}

export interface ToolRegistry {
  getToolsForBranch(input: {
    role: BranchRole;
    capabilities: Capability[];
    workspaceMode?: WorkspaceMode;
    forkMode: IdentityConfig["forkMode"];
    depth: number;
    /** Current harness policy, including live join-mode changes. */
    reviewOnly?: boolean;
    disableOptionalFork?: boolean;
  }): Tool[];
  getDefinition(toolName: string): ToolDefinition | null;
}

export type ModelStreamEvent =
  | { type: "reset" }
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "toolcall_start"; name?: string };

export interface ModelCallInput {
  role?: BranchRole;
  sessionId?: string;
  disableContinuation?: boolean;
  branch: BranchRecord;
  modelRef: ModelRef;
  projected: ProjectedModelRequest;
  /** Thinking depth requested for this call; the harness fills it from identity config. */
  reasoningEffort?: ReasoningEffort;
  signal?: AbortSignal;
  onPayload?: (payload: unknown) => void;
  onStreamEvent?: (event: ModelStreamEvent) => void;
}

export interface ModelCallResult {
  message: AssistantMessage;
  capturedPayload?: unknown;
}

export interface ModelDriver {
  getContextWindow?(modelRef: ModelRef): number | undefined;
  supportsImages?(modelRef: ModelRef): boolean;
  complete(input: ModelCallInput): Promise<ModelCallResult>;
  /** Optional: describe `ref` (name + config-derived thinking levels), or `null` if it cannot serve it. */
  describeModel?(ref: ModelRef): AvailableModelInfo | null;
}

// ============================================================================
// Step 3 Contract: IthacaHarness (Orchestrated by Lead)
// ============================================================================

export interface InspectResult {
  allowed: boolean;
  kind?: "event" | "artifact" | "card" | "proposal" | "receipt" | "branch";
  data?: unknown;
  reason?: string;
}

export interface SubmitUserMessageInput {
  surfaceId: string;
  text: string;
  channel?: "interactive" | "task";
  actorId?: string;
  idempotencyKey?: string;
}

export interface IthacaHarness {
  readonly store: IthacaStore;
  readonly policy: PolicyEngine;
  readonly projector: Projector;

  submitUserMessage(input: SubmitUserMessageInput): Promise<{
    branchId: string;
    didSplit: boolean;
    workerBranchId?: string;
    assistantEvent: EventRecord | null;
  }>;

  anchor(branchId: string): AnchorRecord;
  fork(anchorId: string, opts: {
    role?: BranchRole;
    goal: string;
    requestedCapabilities?: Capability[];
    workspaceMode?: WorkspaceMode;
    targetSurfaceId?: string;
    worldSource?: "anchor" | "parent_live";
    budgetLimit?: Partial<BudgetLimits>;
  }): BranchRecord;
  split(input: SplitForegroundInput): SplitForegroundResult;
  steer(branchId: string, sourceEventId: string, text: string): InboxItemRecord;
  propose(branchId: string, input: { summary: string; items: ProposalItem[] }): ProposalRecord;
  join(request: JoinRequest): { receipt: ReceiptRecord; proposal: ProposalRecord; replay: boolean };
  cancel(branchId: string, reason?: string): void;
  archive(branchId: string): void;
  inspect(ref: string, surfaceId: string): InspectResult;
  project(branchId: string): ProjectedModelRequest;
  distill(branchId: string): Promise<ProposalRecord>;
  compact(branchId: string, opts?: { keepRecentEvents?: number; major?: boolean }): Promise<EventRecord>;
  revokeScopes(scopes: string[], reason?: string): { identity: IdentityRecord; policyVersion: number; revokedCardIds: string[]; revokedSessionIds: string[] };
  reapAllShellSessions(): Promise<string[]>;
}
