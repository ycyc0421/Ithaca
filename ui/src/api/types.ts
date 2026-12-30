/**
 * Wire contract with `ithaca serve` (`src/server/`).
 *
 * The UI is a separate package and deliberately does NOT import from `src/`:
 * it runs in the browser, and the daemon is the only thing that touches the
 * kernel. Record shapes below mirror `src/contracts/types.ts` field-for-field
 * (ProposalRecord, ReceiptRecord, MemoryCardRecord); DTOs mirror the locked
 * `/api/*` contract. Fields the daemon may add later are tolerated.
 */

// ---------------------------------------------------------------------------
// Kernel records (mirrors of src/contracts/types.ts)
// ---------------------------------------------------------------------------

export type AudienceKind = "private" | "group" | "shared_screen";

export type EvidenceKind =
  | "user_statement"
  | "user_confirmation"
  | "tool_observation"
  | "execution_receipt"
  | "model_inference";

export type MemoryScope = "personal" | "project" | "working" | "public";
export type MemoryCardStatus = "candidate" | "active" | "stale" | "superseded" | "revoked";

export interface MemoryCardRecord {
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
  secrecy: string[];
  originProposalId: string | null;
  originReceiptId: string | null;
  createdAt: number;
  memoryTier?: "explicit" | "auto_fact";
  canonicalKey?: string | null;
  workspaceKey?: string | null;
  cues?: string[];
  expiresAt?: number | null;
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
}

export interface ProposalPatchDraft {
  relativePath: string;
  operation: "create" | "modify" | "delete";
  baseSha256: string | null;
  targetSha256: string | null;
  stagedArtifactId: string | null;
  diffPreview: string;
  binary?: boolean;
}

export interface ProposalItem {
  itemId: string;
  kind: ProposalItemKind;
  evidenceKind: EvidenceKind;
  summary: string;
  evidenceRefs: string[];
  scopeTags: string[];
  cardDraft?: ProposalCardDraft;
  patchDraft?: ProposalPatchDraft;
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
  secrecy: string[];
  createdAt: number;
}

/** Proposals as served to a Desk: annotated with the Desk they came from. */
export type DeskProposal = ProposalRecord & { deskTitle: string; workspaceRoot: string | null };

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

export interface JoinSelectionItem {
  itemId: string;
  action: "accept" | "reject";
  endorseAsUserConfirmation?: boolean;
}

// ---------------------------------------------------------------------------
// Desk DTOs
// ---------------------------------------------------------------------------

export type ForegroundStatus = "idle" | "running" | "suspended" | "queued" | "paused" | "interrupted";

export interface DeskSummary {
  id: string;
  title: string;
  audienceKind: AudienceKind;
  workspaceRoot: string | null;
  foregroundBranchId: string | null;
  foregroundStatus: ForegroundStatus;
  isCompacting: boolean;
  activeWorkCount: number;
  openProposalCount: number;
  updatedAt: number;
}

export interface ModelRef {
  provider: string;
  modelId: string;
}

/** A thinking depth as named by pi-ai. The UI never invents these: it renders a model's own list. */
export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** A switchable model with its config-derived capability (pi-ai `getSupportedThinkingLevels`). */
export interface AvailableModelInfo extends ModelRef {
  name?: string;
  reasoning: boolean;
  thinkingLevels: ReasoningEffort[];
}

export interface ModelUpdateInput {
  provider?: string;
  modelId?: string;
  reasoningEffort?: ReasoningEffort | null;
}

export interface ModelUpdateResponse {
  defaultModel: ModelRef;
  reasoningEffort: ReasoningEffort | null;
  availableModels: AvailableModelInfo[];
}

export interface BootstrapResponse {
  identity: {
    id: string;
    name: string;
    defaultModel: ModelRef;
    reasoningEffort?: ReasoningEffort | null;
    forkMode: string;
    proposalJoinMode: string;
    policyVersion: number;
    revokedScopes: string[];
  };
  desks: DeskSummary[];
  defaultDeskId: string;
  availableModels: AvailableModelInfo[];
}

export interface CreateDeskInput {
  title?: string;
  audienceKind?: AudienceKind;
  surfaceId?: string;
  workspaceRoot?: string | null;
  reuseExistingForWorkspace?: boolean;
}

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

export interface RecalledMemory {
  cardId: string;
  title: string;
  body: string;
  scope: MemoryScope;
  evidenceKind: EvidenceKind;
  sourceQuote?: string | null;
  createdAt: number;
}

export interface UserTimelineItem {
  kind: "user";
  eventId: string;
  clientMessageId?: string | null;
  text: string;
  createdAt: number;
}

export interface AssistantTimelineItem {
  kind: "assistant";
  eventId: string;
  text: string;
  thinkingText?: string | null;
  recalledMemories: RecalledMemory[];
  interrupted?: boolean;
  createdAt: number;
}

export interface FoldTimelineItem {
  kind: "fold";
  foldId: string;
  fromEventId: string;
  toEventId: string;
  summary: string;
  turnCount: number;
  createdAt: number;
  items: Array<{ kind: "user" | "assistant"; eventId: string; text: string; createdAt: number }>;
}

export interface ReceiptNoteTimelineItem {
  kind: "receipt_note";
  eventId: string;
  receiptId: string;
  proposalId: string;
  acceptedSummary: string;
  appliedPatchPaths: string[];
  acceptedCardCount: number;
  rejectedCount: number;
  createdAt: number;
}

export interface RevocationTimelineItem {
  kind: "revocation";
  eventId: string;
  revokedScopes: string[];
  reason?: string | null;
  createdAt: number;
}

export type TimelineItem =
  | UserTimelineItem
  | AssistantTimelineItem
  | FoldTimelineItem
  | ReceiptNoteTimelineItem
  | RevocationTimelineItem;

// ---------------------------------------------------------------------------
// Work jobs (background branches on this Desk)
// ---------------------------------------------------------------------------

/**
 * Background work on a Desk. Only `branchId` is load-bearing; everything else
 * is rendered when present so the UI degrades gracefully as the daemon's
 * summary grows.
 */
export interface WorkJobSummary {
  branchId: string;
  goal: string | null;
  role?: string;
  runStatus: ForegroundStatus | string;
  lifecycleStatus?: "active" | "completed" | "cancelled" | "archived" | string;
  statusNote?: string | null;
  turns?: number;
  tokensUsed?: number;
  stagedFileCount?: number;
  recentTools?: Array<{ toolName: string; isError?: boolean; at?: number }>;
  activeToolLabel?: string | null;
  /** Work is done and Ithaca is writing it up as a letter (Proposal). */
  isDistilling?: boolean;
  startedAt?: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface ContextGauge {
  tokenEstimate: number;
  softLimitTokens: number;
  hardLimitTokens: number;
  cacheHitPct: number | null;
}

export interface DeskSnapshot {
  desk: DeskSummary;
  timeline: TimelineItem[];
  activeToolLabel: string | null;
  workJobs: WorkJobSummary[];
  openProposals: DeskProposal[];
  memoryCards: MemoryCardRecord[];
  context: ContextGauge;
}

// ---------------------------------------------------------------------------
// Inspect / X-Ray
// ---------------------------------------------------------------------------

export type ProjectionZone = "zone0" | "zone1_fold" | "zone1_verbatim" | "zone2_tail";

export interface ProjectionMessage {
  index: number;
  role: string;
  zone: ProjectionZone;
  preview: string;
  content: string;
}

export interface ProjectionInspect {
  branchId: string;
  prefixDigest: string;
  tokenEstimate: number;
  systemPrompt: string;
  tools: string[];
  activeCardIds: string[];
  omittedByAudienceCount: number;
  omittedOpenToolGroupsCount: number;
  checkpointBypassedForTaint: boolean;
  cacheHitPct: number | null;
  messages: ProjectionMessage[];
}

export type InspectResponse =
  | { mode: "projection"; projection: ProjectionInspect }
  | { mode: "entity"; result: { allowed: boolean; kind?: string; data?: unknown; reason?: string } };

// ---------------------------------------------------------------------------
// Folder browsing
// ---------------------------------------------------------------------------

export interface FsBrowseResponse {
  currentPath: string;
  parentPath: string | null;
  homePath: string;
  entries: Array<{ name: string; path: string; isGitRepo: boolean }>;
}

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

/**
 * Events relayed by the daemon. Unknown `type`s may arrive from a newer daemon;
 * consumers always keep a `default:` branch and ignore them.
 */
export type DeskEvent = { surfaceId?: string; originDeskId?: string } & (
  | { type: "user_message"; eventId?: string; clientMessageId?: string | null; text: string; branchId?: string; createdAt?: number }
  | {
      type: "assistant_stream";
      branchId: string;
      kind: "text_delta" | "thinking_delta" | "toolcall_start";
      delta?: string;
      toolName?: string;
      isForeground: boolean;
    }
  | { type: "assistant_message"; branchId: string; eventId: string; text: string; isForeground: boolean }
  | {
      type: "model_usage";
      branchId: string;
      role: string;
      prefixDigest: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      costUsd?: number;
    }
  | { type: "turn_interrupted"; branchId: string; reason: string }
  | { type: "foreground_split"; workerBranchId: string; newForegroundBranchId: string }
  | { type: "branch_forked"; branchId: string; parentBranchId: string | null; role: string; goal: string | null }
  | { type: "branch_status"; branchId: string; role: string; runStatus: string; goal: string | null }
  | { type: "tool_started"; branchId: string; toolName: string; invocationId: string }
  | { type: "tool_completed"; branchId: string; toolName: string; invocationId: string; isError: boolean; artifactRefs?: string[] }
  | { type: "proposal_created"; proposalId: string; branchId: string; summary: string; itemCount: number; autoJoin: boolean }
  | { type: "proposal_held"; proposalId: string; reason: string }
  | { type: "receipt_applied"; receiptId: string; proposalId: string; automatic: boolean; acceptedCount: number; rejectedCount: number }
  | { type: "memory_updated"; action: "remembered" | "updated" | "forgotten"; cardId: string; title: string }
  | { type: "compaction_started"; branchId: string; tokenEstimate: number; softLimitTokens: number; mode: string }
  | { type: "compaction_discarded"; branchId: string; reason: string }
  | { type: "checkpoint_committed"; branchId: string; eventId: string; epochNo: number; summary: string; keptEvents: number }
  | { type: "branch_error"; branchId: string; message: string }
  | { type: "desk_updated"; desk?: DeskSummary }
);

export interface DeskEnvelope {
  seq: number;
  timestamp: number;
  deskId: string;
  event: DeskEvent;
}

export interface ApiErrorBody {
  error: { code: string; message: string };
}
