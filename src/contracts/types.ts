import type {
  AssistantMessage,
  Context,
  JsonObject,
  Model,
  Api,
  Tool,
  ToolChoice,
  ToolResultMessage,
  Usage,
} from "@earendil-works/pi-ai";

// ============================================================================
// 1. Capabilities, Workspace Modes & Virtual Overlay
// ============================================================================

export type Capability =
  | { kind: "fs.read"; roots: string[]; deny?: string[] }
  | { kind: "fs.write"; roots: string[]; mode: "direct" | "stage_patch" }
  | { kind: "exec.bash"; allow?: string[]; deny?: string[]; network: boolean }
  | { kind: "branch.fork"; allowedRoles: ("work")[]; maxDepth: number }
  | { kind: "commit.workspace"; roots: string[] }
  | {
      kind: "commit.memory";
      scopes: MemoryScope[];
      autoApprove: boolean;
    };

export type WorkspaceMode = "virtual_overlay" | "worktree_copy" | "git_worktree" | "direct";
export type ShellSurface = "s1" | "s2" | "s3";
export type ForkSurface = "v1" | "v2";
export type BranchControlAction = "wait" | "revoke" | "apply";
export type ShellStdinMode = "closed" | "pipe" | "tty";
export type ShellSignalName = "SIGINT" | "SIGTERM" | "SIGKILL";
export type BwrapMode = "auto" | "off";
export type UnattendedExitPolicy = "none" | "advisory_audit" | "verified_audit";
export type ForkContextMode = "inherit" | "fresh";
export type WorktreeBackendKind = "git_worktree" | "worktree_copy";

export interface BranchControlAuthSnapshot {
  branchId: string;
  identityId: string;
  surfaceId: string;
  parentBranchId: string | null;
  secrecy: ScopeTag[];
  lifecycleStatus: BranchLifecycleStatus;
  runStatus: BranchRunStatus;
}

export interface ShellSessionAuthSnapshot {
  sessionId: string;
  identityId: string;
  surfaceId: string;
  branchId: string;
  executionGeneration: number;
  command: string;
  stdinMode: ShellStdinMode;
}

export interface WorktreeManifest {
  workspaceKey: string;
  hashes: Record<string, string>;
  largeFileHashes?: Record<string, string | null>;
  forkBaseline?: Record<string, { sha256: string | null; executable: boolean }>;
  netChangesOnly?: boolean;
  finalizing?: boolean;
  /** A failed harvest/publication left the only copy of edits on disk. */
  salvageFailed?: boolean;
  inheritedArtifacts: Record<string, string>;
  binary: string[];
  executable?: string[];
  backend?: WorktreeBackendKind;
  baseCommit?: string | null;
  stats?: Record<string, { size: number; mtimeMs: number; mode: number }>;
  deliverPaths?: string[];
  parentFingerprint?: Record<string, string>;
}

export interface FilePatchMetadata {
  binary?: boolean;
  baseExecutable?: boolean;
  executable?: boolean;
}

export interface OverlayEntry extends FilePatchMetadata {
  baseSha256: string | null; // null if file did not exist on disk when first created
  baseArtifactId: string | null;
  stagedArtifactId: string | null;
  stagedSha256: string | null;
  deleted: boolean;
}

export type WorkspaceOverlayMap = Record<string, OverlayEntry>;

// ============================================================================
// 2. Surfaces, IFC Scope Tags & Orthogonal Evidence
// ============================================================================

export type SurfaceAudienceKind = "private" | "group" | "shared_screen";

/**
 * Flat scope tag namespace unifying IFC confidentiality and scope routing:
 * e.g. "public", "audience:private", "audience:group:lab", "project:ithaca", "path:src/"
 */
export type ScopeTag = string;

export type EvidenceKind =
  | "user_statement"
  | "user_confirmation"
  | "tool_observation"
  | "execution_receipt"
  | "model_inference";

export interface EvidenceRequirement {
  kinds: EvidenceKind[];
  scopeTag?: ScopeTag;
  requireDistinctSourceEvents?: number;
}

// ============================================================================
// 3. Roles, Budgets & Identity Configuration
// ============================================================================

export type BranchRole =
  | "main"
  | "work"
  | "distill"
  | "compact"
  | "recall"
  | "audit";

export type ForkMode = "model_assisted" | "harness_driven";
/** Provider-neutral thinking depth; `off` (or absent) sends no reasoning request. */
export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelRef {
  provider: string;
  modelId: string;
}

export interface CompactionThresholds {
  softLimitTokens: number;
  keepRecentTokens: number;
  hardReserveTokens: number;
}

export interface ModelOverrideConfig {
  compaction?: Partial<CompactionThresholds>;
  zone0MemoryBudgetTokens?: number;
  forkMode?: ForkMode;
}

/** A switchable model plus its config-derived thinking capability (pi-ai `getSupportedThinkingLevels`). */
export interface AvailableModelInfo extends ModelRef {
  name?: string;
  reasoning: boolean;
  /** Exact levels the model accepts; `[]` when unknown (demo / injected drivers), `["off"]` when non-reasoning. */
  thinkingLevels: ReasoningEffort[];
}

export interface IdentityConfig {
  forkMode: ForkMode;
  defaultModel: ModelRef;
  reasoningEffort?: ReasoningEffort;
  roleModels?: Partial<Record<BranchRole, ModelRef>>;
  modelOverrides?: Record<string, ModelOverrideConfig>;
  compaction: CompactionThresholds;
  zone0MemoryBudgetTokens: number;
  forkContextBudgetTokens: number;
  maxConcurrentWork: number;
  inlineReadMaxRounds: number;
  inlineReadMaxBytes: number;
  artifactInlineMaxBytes: number;
  blobDir: string;
  durability: "normal" | "full";
}

export interface BudgetLimits {
  maxTokens: number;
  maxTurns: number;
  maxDepth: number;
  deadlineAt?: number | null;
}

export interface BudgetUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  turns: number;
}

// ============================================================================
// 4. Core Persisted Records (11 STRICT SQLite tables)
// ============================================================================

export interface IdentityRecord {
  id: string;
  name: string;
  systemPrompt: string;
  config: IdentityConfig;
  defaultCapabilities: Capability[];
  budgetLimit: BudgetLimits;
  budgetUsed: BudgetUsage;
  budgetReservedTokens: number;
  revokedScopes: ScopeTag[];
  policyVersion: number;
  nextEventSeq: number;
  createdAt: number;
  updatedAt: number;
}

export interface SurfaceRecord {
  id: string; // e.g. "private", "group:lab"
  title: string | null;
  workspaceRoot: string | null;
  identityId: string;
  audienceKind: SurfaceAudienceKind;
  allowedScopes: ScopeTag[];
  foregroundBranchId: string | null;
  createdAt: number;
  updatedAt: number;
}

export type BranchLifecycleStatus =
  | "active"
  | "completed"
  | "cancelled"
  | "archived";

export type BranchRunStatus =
  | "idle"
  | "queued"
  | "running"
  | "suspended"
  | "paused"
  | "interrupted";

export interface BranchRecord {
  id: string;
  identityId: string;
  surfaceId: string;
  parentBranchId: string | null;
  originAnchorId: string | null;
  role: BranchRole;
  goal: string | null;
  headEventId: string | null;
  headVersion: number;
  activeCheckpointEventId: string | null;
  capabilities: Capability[];
  workspaceMode: WorkspaceMode;
  workspaceRef: string | null;
  overlay: WorkspaceOverlayMap;
  secrecyCeiling: ScopeTag[];
  taint: ScopeTag[];
  budgetLimit: BudgetLimits;
  budgetUsed: BudgetUsage;
  budgetReservedTokens: number;
  depth: number;
  lifecycleStatus: BranchLifecycleStatus;
  runStatus: BranchRunStatus;
  activeRunId: string | null;
  attemptNo: number;
  executionGeneration: number;
  createdAt: number;
  updatedAt: number;
}

export type AnchorRecoverability = "conversation" | "files" | "unknown";

export interface AnchorRecord {
  id: string;
  identityId: string;
  surfaceId: string;
  branchId: string;
  eventId: string;
  checkpointEventId: string | null;
  overlaySnapshot: WorkspaceOverlayMap;
  capabilitiesSnapshot: Capability[];
  activeCardIds: string[];
  policyVersion: number;
  recoverability: AnchorRecoverability;
  createdAt: number;
}

export type EventKind =
  | "user"
  | "assistant"
  | "tool_result"
  | "carry"
  | "checkpoint"
  | "steer"
  | "receipt_note"
  | "revocation"
  | "status"
  | "fork_context";

export interface UserEventPayload {
  channel?: "interactive" | "task";
  quoted?: boolean;
  isSynthetic?: boolean;
  workspaceKey?: string;
  text: string;
  actorId?: string;
}

export interface AssistantEventPayload {
  recalledCardIds?: string[];
  message: AssistantMessage;
}

export interface ToolResultEventPayload {
  message: ToolResultMessage;
  invocationId: string;
  synthetic?: boolean;
  reason?: "cancelled" | "interrupted" | "timeout";
}

export interface CarryEventPayload {
  text: string;
  originalBranchId: string;
  originalGoal: string | null;
  originalKind: EventKind;
  originalActorId?: string;
}

export interface ContextViewFold {
  fromEventId: string;
  toEventId: string;
  summary: string;
}

export interface ContextView {
  v: 1;
  /** Null starts a fresh view. A minor epoch extends its immutable predecessor. */
  baseCheckpointEventId: string | null;
  /** Inclusive closed turns. Everything between folds stays verbatim. */
  folds: ContextViewFold[];
}

export interface CheckpointEventPayload {
  view?: ContextView;
  recentUntrustedTokens?: string[];
  epochNo: number;
  inputHeadEventId: string;
  coveredThroughEventId: string;
  summary: string;
  rescuedConstraints: string[];
  openQuestions: string[];
  keyDecisions?: string[];
  userIntentVerbatim?: string[];
  derivedFromEventIds: string[];
  derivedFromCardIds: string[];
  taintCeiling: ScopeTag[];
  policyVersion: number;
}

export interface SteerEventPayload {
  text: string;
  sourceBranchId?: string;
}

export interface ReceiptNotePayload {
  receiptId: string;
  proposalId: string;
  sourceBranchId: string;
  acceptedSummary: string | null;
  acceptedCardIds: string[];
  appliedPatchPaths: string[];
  rejectedCount: number;
}

export interface RevocationPayload {
  revokedScopes: ScopeTag[];
  policyVersion: number;
  reason?: string;
}

export type StatusEventPayload = { status: string; detail: string } | {
  branchId: string;
  goal: string | null;
  status: string;
  note: string;
};

export interface ForkContextPayload {
  contextMode?: ForkContextMode;
  stagedMode?: boolean;
  deliverPaths?: string[];
  worktreeIsolated?: boolean;
  bwrapRemapped?: boolean;
  recentUntrustedTokens?: string[];
  userConstraints?: string[];
  workspaceBaseline?: Record<string, string>;
  goal: string;
  workInstructions?: string;
  workMode?: "direct" | "isolated";
  injectedCardIds: string[];
  injectedCardSnippets: Array<{
    cardId: string;
    scope: MemoryScope;
    title: string;
    body: string;
    evidenceKind: EvidenceKind;
    evidenceRefs: string[];
  }>;
  staleWarnings: string[];
}

export type EventPayload =
  | UserEventPayload
  | AssistantEventPayload
  | ToolResultEventPayload
  | CarryEventPayload
  | CheckpointEventPayload
  | SteerEventPayload
  | ReceiptNotePayload
  | RevocationPayload
  | StatusEventPayload
  | ForkContextPayload;

export interface EventRecord {
  id: string;
  identityId: string;
  surfaceId: string;
  branchId: string;
  parentEventId: string | null;
  seq: number;
  kind: EventKind;
  payload: EventPayload;
  sourceEventId: string | null;
  secrecy: ScopeTag[];
  audience: ScopeTag[];
  evidenceKind: EvidenceKind;
  artifactRefs: string[];
  tokenEstimate: number;
  idempotencyKey: string | null;
  createdAt: number;
}

export type ToolInvocationStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface ToolInvocationRecord {
  id: string;
  identityId: string;
  branchId: string;
  assistantEventId: string;
  toolCallId: string;
  callIndex: number;
  toolName: string;
  arguments: JsonObject;
  runId: string;
  executionGeneration: number;
  replaySafe: boolean;
  status: ToolInvocationStatus;
  resultEventId: string | null;
  createdAt: number;
  updatedAt: number;
}

export type ArtifactKind =
  | "tool_output"
  | "staged_file"
  | "patch_diff"
  | "diagnostic";

export interface ArtifactRecord {
  id: string;
  identityId: string;
  branchId: string;
  eventId: string | null;
  kind: ArtifactKind;
  path: string | null;
  inlineText: string | null;
  blobPath: string | null;
  byteLength: number;
  sha256: string;
  secrecy: ScopeTag[];
  evidenceKind: EvidenceKind;
  createdAt: number;
}

export type InboxDeliveryKind =
  | "steer"
  | "follow_up"
  | "user_input"
  | "fault_result";

export type InboxStatus = "queued" | "delivered" | "cancelled";

export interface InboxItemRecord {
  id: string;
  identityId: string;
  targetBranchId: string;
  deliveryKind: InboxDeliveryKind;
  sourceEventId: string | null;
  payload: JsonObject;
  secrecy: ScopeTag[];
  idempotencyKey: string | null;
  status: InboxStatus;
  deliveredEventId: string | null;
  createdAt: number;
}

export type ProposalStatus = "open" | "resolved" | "superseded" | "withdrawn";

export type ProposalItemKind = "conclusion" | "evidence" | "memory_card" | "patch";

export type ProposalItemDecisionState =
  | "pending"
  | "applying"
  | "accepted"
  | "rejected"
  | "conflict"
  | "already_satisfied"
  | "interrupted";

export interface ProposalCardDraft {
  scope: MemoryScope;
  workspaceKey?: string;
  audienceId: string;
  title: string;
  body: string;
  pinned?: boolean;
  supersedesCardId?: string | null;
  lineageId?: string | null;
  tags?: string[];
  validUnder?: Record<string, string>;
  derivedFrom?: string[];
}

export interface ProposalPatchDraft extends FilePatchMetadata {
  relativePath: string;
  operation: "create" | "modify" | "delete";
  baseSha256: string | null;
  targetSha256: string | null;
  /** Exact parent overlay revision replaced by a copied worker. */
  inheritedArtifactId?: string;
  stagedArtifactId: string | null;
  diffPreview: string;
}

export interface ProposalItem {
  itemId: string;
  kind: ProposalItemKind;
  evidenceKind: EvidenceKind;
  summary: string;
  evidenceRefs: string[];
  scopeTags: ScopeTag[];
  cardDraft?: ProposalCardDraft;
  patchDraft?: ProposalPatchDraft;
  artifactRef?: string;
  agentStaged?: boolean;
  decision: ProposalItemDecisionState;
  adoptedReceiptId: string | null;
  errorText?: string | null;
}

export interface ProposalRecord {
  id: string;
  identityId: string;
  surfaceId: string;
  branchId: string;
  revision: number;
  sourceHeadEventId: string;
  policyVersion: number;
  status: ProposalStatus;
  summary: string;
  items: ProposalItem[];
  secrecy: ScopeTag[];
  createdAt: number;
}

export interface ReceiptItemOutcome {
  itemId: string;
  requestedAction: "accept" | "reject";
  outcome:
    | "accepted"
    | "rejected"
    | "already_adopted"
    | "already_satisfied"
    | "conflict"
    | "denied"
    | "error";
  createdCardId?: string | null;
  beforeSha256?: string | null;
  afterSha256?: string | null;
  errorText?: string | null;
}

export interface ReceiptRecord {
  id: string;
  identityId: string;
  surfaceId: string;
  requestId: string;
  requestFingerprint: string;
  proposalId: string;
  proposalRevision: number;
  targetBranchId: string;
  decisions: ReceiptItemOutcome[];
  appliedEventId: string | null;
  createdAt: number;
}

export type MemoryScope = "personal" | "project" | "working" | "public";

export type MemoryCardStatus =
  | "candidate"
  | "active"
  | "stale"
  | "superseded"
  | "revoked";

export interface MemoryCardFields {
  memoryTier?: "explicit" | "auto_fact";
  canonicalKey?: string | null;
  workspaceKey?: string | null;
  cues?: string[];
  expiresAt?: number | null;
}

export interface MemoryCardRecord extends MemoryCardFields {
  id: string;
  identityId: string;
  lineageId: string;
  versionNo: number;
  supersedesCardId: string | null;
  scope: MemoryScope;
  audienceId: string;
  title: string;
  body: string;
  pinned: boolean;
  status: MemoryCardStatus;
  evidenceKind: EvidenceKind;
  evidenceRefs: string[];
  derivedFrom: string[];
  validUnder: Record<string, string>;
  tags: string[];
  secrecy: ScopeTag[];
  originProposalId: string | null;
  originReceiptId: string | null;
  createdAt: number;
}

// ============================================================================
// 5. Page-Fault, Trap & Projection Types
// ============================================================================

export type FaultTrigger =
  | "explicit_backref"
  | "index_miss"
  | "evidence_contract"
  | "stale_revalidation"
  | "out_of_band_signal";

export interface FaultRequest {
  dedupKey: string;
  trigger: FaultTrigger;
  branchId: string;
  surfaceId: string;
  query: string;
  requiredEvidence?: EvidenceRequirement;
  blocking: boolean;
  maxTokens: number;
  policyVersion: number;
}

export type TrapDecision =
  | { kind: "allow" }
  | { kind: "block"; reason: string }
  | { kind: "defer_to_branch"; role: "audit" | "recall"; request: FaultRequest };

export interface ProjectionCapabilities {
  positionalSystemMessages: boolean;
  positionalToolChanges: boolean;
  requiresOrderedToolResults: boolean;
  supportsToolChoiceNoneInSuffix: boolean;
}

export interface BranchProjectionInput {
  nowMs?: number;
  systemGuidance?: string;
  workspaceKey?: string;
  workspaceBaseline?: Record<string, string>;
  removedCardIds?: string[];
  removedCards?: MemoryCardRecord[];
  identity: IdentityRecord;
  surface: SurfaceRecord;
  branch: BranchRecord;
  /** Ordered root -> branch.headEventId along single-parent ancestry */
  ancestryEvents: EventRecord[];
  /** Active checkpoint event referenced by branch.activeCheckpointEventId, if any */
  activeCheckpoint: EventRecord | null;
  /** Tool invocations grouped by assistantEventId for ancestryEvents */
  toolInvocationsByAssistantEvent: Record<string, ToolInvocationRecord[]>;
  /** All currently active/stale memory cards for this identity (Policy/Projector filters by audience & revocation) */
  cards: MemoryCardRecord[];
  /** Running/suspended background work branches on the same surface (for compact <active_work> status) */
  activeBackgroundBranches: Array<{
    branchId: string;
    secrecy?: ScopeTag[];
    goal: string | null;
    runStatus: BranchRunStatus;
    startedAt: number;
  }>;
  /** Optional suffix-only instruction for single-turn native compact/distill forks */
  suffixInstruction?: {
    kind: "compact" | "distill";
    instruction: string;
    /** Half-open interval in this exact ancestry snapshot. */
    compactRange?: { start: number; end: number };
  };
  /** Effective tools offered to the model for this turn */
  modelTools: Tool[];
  /** Target pi-ai model (optional: enables cross-model transformMessages) */
  targetModel?: Model<Api>;
  providerCapabilities?: Partial<ProjectionCapabilities>;
}

export interface ProjectedModelRequest {
  /** Display metadata derived from the same authorized chain as the model context. */
  timelineFolds?: Array<ContextViewFold & { foldId: string; createdAt: number }>;
  messageZones?: Array<"zone0" | "zone1_fold" | "zone1_verbatim" | "zone2_tail">;
  frozenTokens?: number;
  liveTailTokens?: number;
  /** Private mapping for compiling the numeric compact suffix. */
  compactionManifest?: {
    turns: Array<{ fromEventId: string; toEventId: string }>;
    eventIds: string[];
  };
  policyVersion?: number;
  recalledCardIds?: string[];
  checkpointCardIds?: string[];
  compactionTaintScopes?: ScopeTag[];
  context: Context;
  toolChoice?: ToolChoice;
  prefixDigest: string;
  suffixOnly: boolean;
  activeCardIds: string[];
  omittedByAudienceCount: number;
  omittedOpenToolGroupsCount: number;
  tokenEstimate: number;
  checkpointBypassedForTaint: boolean;
}

export interface JoinSelectionItem {
  itemId: string;
  action: "accept" | "reject";
  /** Optional user-edited conclusion text */
  editedSummary?: string;
  /** Explicit user declassification target scopes (e.g. publishing private finding to group/public) */
  declassifyTo?: ScopeTag[];
  /** Explicit user endorsement raising a finding to user_confirmation */
  endorseAsUserConfirmation?: boolean;
}

export interface JoinRequest {
  proposalId: string;
  selections: JoinSelectionItem[];
  expectedHeadVersion?: number;
  requestId: string;
  targetBranchId?: string;
}

export interface ModelUsageDelta {
  usage: Usage;
}
