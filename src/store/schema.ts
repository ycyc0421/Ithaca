export const SCHEMA_VERSION = 1;

// Shared by fresh databases and the in-place upgrade of existing v1 stores.
export const SURFACE_COLUMNS = { title: "TEXT", workspace_root: "TEXT" };

export const WORKTREE_COLUMNS = {
  worktree_owner: "TEXT",
  worktree_manifest_json: "TEXT CHECK (worktree_manifest_json IS NULL OR json_valid(worktree_manifest_json))",
};

export const MEMORY_COLUMNS = {
  memory_tier: "TEXT NOT NULL DEFAULT 'explicit' CHECK (memory_tier IN ('explicit', 'auto_fact') AND (memory_tier = 'explicit' OR pinned = 0))",
  canonical_key: "TEXT",
  workspace_key: "TEXT",
  cues_json: "TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(cues_json))",
  expires_at: "INTEGER",
};

/**
 * Recommended connection PRAGMAs verified on Node 24.18.0 (SQLite 3.53.1)
 * and Bun 1.4.5 (SQLite 3.54.1).
 */
export function buildInitPragmas(durability: "normal" | "full" = "normal"): string {
  const syncMode = durability === "full" ? "FULL" : "NORMAL";
  return [
    "PRAGMA foreign_keys = ON;",
    "PRAGMA journal_mode = WAL;",
    `PRAGMA synchronous = ${syncMode};`,
    "PRAGMA busy_timeout = 5000;",
  ].join("\n");
}

/**
 * Ithaca M1 Pruned 11-Table STRICT SQLite Schema.
 *
 * Design decisions verified across Astra / Neon / Carbon audits:
 * - Single-column prefixed ULID/UUIDv7 TEXT PRIMARY KEYs.
 * - IMMEDIATE (non-deferred) single-column foreign keys ONLY (eliminates SQLite
 *   MATCH SIMPLE composite-FK partial-NULL bypass & DEFERRED COMMIT poisoning).
 * - STRICT tables with NOT NULL + CHECK(json_valid(...)) + integer 0/1 booleans.
 * - Zero composite-FK B-tree bloat; targeted secondary / partial unique indexes.
 */
export const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

-- 1. Persistent Personal Agent Identity (weakens multi-session UX into 1 living agent)
CREATE TABLE IF NOT EXISTS identities (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  system_prompt TEXT NOT NULL,
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  default_capabilities_json TEXT NOT NULL CHECK (json_valid(default_capabilities_json)),
  budget_limit_json TEXT NOT NULL CHECK (json_valid(budget_limit_json)),
  budget_used_json TEXT NOT NULL CHECK (json_valid(budget_used_json)),
  budget_reserved_tokens INTEGER NOT NULL DEFAULT 0 CHECK (budget_reserved_tokens >= 0),
  revoked_scopes_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(revoked_scopes_json)),
  policy_version INTEGER NOT NULL DEFAULT 1 CHECK (policy_version >= 1),
  next_event_seq INTEGER NOT NULL DEFAULT 1 CHECK (next_event_seq >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- 2. Audience-Bound Surfaces (private | group:<id> | shared_screen)
--    Holds movable foreground_branch_id pointer + structural T10 privacy wall.
CREATE TABLE IF NOT EXISTS surfaces (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL REFERENCES identities(id),
  audience_kind TEXT NOT NULL CHECK (audience_kind IN ('private', 'group', 'shared_screen')),
  allowed_scopes_json TEXT NOT NULL CHECK (json_valid(allowed_scopes_json)),
  foreground_branch_id TEXT, -- updated inside bootstrap / split tx; FK enforced on branches -> surfaces
  ${Object.entries(SURFACE_COLUMNS).map(([column, type]) => column + " " + type).join(",\n  ")},
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- 3. Permanent Execution & Conversation Branches (absorbs runs & hierarchical budgets)
CREATE TABLE IF NOT EXISTS branches (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL REFERENCES identities(id),
  surface_id TEXT NOT NULL REFERENCES surfaces(id),
  parent_branch_id TEXT REFERENCES branches(id),
  origin_anchor_id TEXT, -- references anchors(id); nullable for root/genesis branch
  role TEXT NOT NULL CHECK (role IN ('main', 'work', 'distill', 'compact', 'recall', 'audit')),
  goal TEXT,
  head_event_id TEXT, -- references events(id); nullable before first event
  head_version INTEGER NOT NULL DEFAULT 0 CHECK (head_version >= 0),
  active_checkpoint_event_id TEXT, -- references events(id) where kind='checkpoint'
  capabilities_json TEXT NOT NULL CHECK (json_valid(capabilities_json)),
  workspace_mode TEXT NOT NULL DEFAULT 'virtual_overlay'
    CHECK (workspace_mode IN ('virtual_overlay', 'worktree_copy', 'git_worktree', 'direct')),
  workspace_ref TEXT,
  worktree_owner ${WORKTREE_COLUMNS.worktree_owner},
  worktree_manifest_json ${WORKTREE_COLUMNS.worktree_manifest_json},
  overlay_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(overlay_json)),
  secrecy_ceiling_json TEXT NOT NULL CHECK (json_valid(secrecy_ceiling_json)),
  taint_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(taint_json)),
  budget_limit_json TEXT NOT NULL CHECK (json_valid(budget_limit_json)),
  budget_used_json TEXT NOT NULL CHECK (json_valid(budget_used_json)),
  budget_reserved_tokens INTEGER NOT NULL DEFAULT 0 CHECK (budget_reserved_tokens >= 0),
  depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
  lifecycle_status TEXT NOT NULL DEFAULT 'active'
    CHECK (lifecycle_status IN ('active', 'completed', 'cancelled', 'archived')),
  run_status TEXT NOT NULL DEFAULT 'idle'
    CHECK (run_status IN ('idle', 'queued', 'running', 'suspended', 'paused', 'interrupted')),
  active_run_id TEXT,
  attempt_no INTEGER NOT NULL DEFAULT 0 CHECK (attempt_no >= 0),
  execution_generation INTEGER NOT NULL DEFAULT 0 CHECK (execution_generation >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- 4. Immutable Single-Parent Event Tree (absorbs carry & checkpoint events)
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL REFERENCES identities(id),
  surface_id TEXT NOT NULL REFERENCES surfaces(id),
  branch_id TEXT NOT NULL REFERENCES branches(id),
  parent_event_id TEXT REFERENCES events(id) CHECK (parent_event_id IS NULL OR parent_event_id <> id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  kind TEXT NOT NULL CHECK (kind IN (
    'user', 'assistant', 'tool_result', 'carry', 'checkpoint',
    'steer', 'receipt_note', 'revocation', 'status', 'fork_context'
  )),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  source_event_id TEXT REFERENCES events(id) CHECK (source_event_id IS NULL OR source_event_id <> id),
  secrecy_json TEXT NOT NULL CHECK (json_valid(secrecy_json)),
  audience_json TEXT NOT NULL CHECK (json_valid(audience_json)),
  evidence_kind TEXT NOT NULL CHECK (evidence_kind IN (
    'user_statement', 'user_confirmation', 'tool_observation', 'execution_receipt', 'model_inference'
  )),
  artifact_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(artifact_refs_json)),
  token_estimate INTEGER NOT NULL DEFAULT 0 CHECK (token_estimate >= 0),
  idempotency_key TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (identity_id, seq)
) STRICT;

-- 5. Immutable Clean-Boundary Anchors (locks active checkpoint at anchor time)
CREATE TABLE IF NOT EXISTS anchors (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL REFERENCES identities(id),
  surface_id TEXT NOT NULL REFERENCES surfaces(id),
  branch_id TEXT NOT NULL REFERENCES branches(id),
  event_id TEXT NOT NULL REFERENCES events(id),
  checkpoint_event_id TEXT REFERENCES events(id),
  overlay_snapshot_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(overlay_snapshot_json)),
  capabilities_snapshot_json TEXT NOT NULL CHECK (json_valid(capabilities_snapshot_json)),
  active_card_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(active_card_ids_json)),
  policy_version INTEGER NOT NULL CHECK (policy_version >= 1),
  recoverability TEXT NOT NULL DEFAULT 'conversation'
    CHECK (recoverability IN ('conversation', 'files', 'unknown')),
  created_at INTEGER NOT NULL
) STRICT;

-- 6. Per-Call State Inside an Atomic Assistant Tool Group (Astra P0.3 + T04)
CREATE TABLE IF NOT EXISTS tool_invocations (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL REFERENCES identities(id),
  branch_id TEXT NOT NULL REFERENCES branches(id),
  assistant_event_id TEXT NOT NULL REFERENCES events(id),
  tool_call_id TEXT NOT NULL,
  call_index INTEGER NOT NULL CHECK (call_index >= 0),
  tool_name TEXT NOT NULL,
  arguments_json TEXT NOT NULL CHECK (json_valid(arguments_json)),
  run_id TEXT NOT NULL,
  execution_generation INTEGER NOT NULL CHECK (execution_generation >= 0),
  replay_safe INTEGER NOT NULL DEFAULT 0 CHECK (replay_safe IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  result_event_id TEXT REFERENCES events(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (assistant_event_id, tool_call_id),
  UNIQUE (assistant_event_id, call_index)
) STRICT;

-- 7. Off-Context Content & VirtualOverlayFS Staged Blobs (<=32KB inline, >32KB disk blob)
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL REFERENCES identities(id),
  branch_id TEXT NOT NULL REFERENCES branches(id),
  event_id TEXT REFERENCES events(id),
  kind TEXT NOT NULL CHECK (kind IN ('tool_output', 'staged_file', 'patch_diff', 'diagnostic')),
  path TEXT,
  inline_text TEXT,
  blob_path TEXT,
  byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
  sha256 TEXT NOT NULL,
  secrecy_json TEXT NOT NULL CHECK (json_valid(secrecy_json)),
  evidence_kind TEXT NOT NULL CHECK (evidence_kind IN (
    'user_statement', 'user_confirmation', 'tool_observation', 'execution_receipt', 'model_inference'
  )),
  created_at INTEGER NOT NULL,
  CHECK (inline_text IS NOT NULL OR blob_path IS NOT NULL)
) STRICT;

-- 8. Queued Deliveries Behind Open Tool Groups (background steer / follow-up / fault results)
CREATE TABLE IF NOT EXISTS inbox (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL REFERENCES identities(id),
  target_branch_id TEXT NOT NULL REFERENCES branches(id),
  delivery_kind TEXT NOT NULL CHECK (delivery_kind IN ('steer', 'follow_up', 'user_input', 'fault_result')),
  source_event_id TEXT REFERENCES events(id),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  secrecy_json TEXT NOT NULL CHECK (json_valid(secrecy_json)),
  idempotency_key TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'delivered', 'cancelled')),
  delivered_event_id TEXT REFERENCES events(id),
  created_at INTEGER NOT NULL
) STRICT;

-- 9. Immutable-Revision Proposals with Per-Item CAS State in items_json (open rows = Review Inbox)
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL REFERENCES identities(id),
  surface_id TEXT NOT NULL REFERENCES surfaces(id),
  branch_id TEXT NOT NULL REFERENCES branches(id),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  source_head_event_id TEXT NOT NULL REFERENCES events(id),
  policy_version INTEGER NOT NULL CHECK (policy_version >= 1),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'superseded', 'withdrawn')),
  summary TEXT NOT NULL,
  items_json TEXT NOT NULL CHECK (json_valid(items_json)),
  secrecy_json TEXT NOT NULL CHECK (json_valid(secrecy_json)),
  created_at INTEGER NOT NULL,
  UNIQUE (branch_id, revision)
) STRICT;

-- 10. Idempotent Adoption Receipts (T06 dual-frontend & replay safety)
CREATE TABLE IF NOT EXISTS receipts (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL REFERENCES identities(id),
  surface_id TEXT NOT NULL REFERENCES surfaces(id),
  request_id TEXT NOT NULL UNIQUE,
  request_fingerprint TEXT NOT NULL,
  proposal_id TEXT NOT NULL REFERENCES proposals(id),
  proposal_revision INTEGER NOT NULL CHECK (proposal_revision >= 1),
  target_branch_id TEXT NOT NULL REFERENCES branches(id),
  decisions_json TEXT NOT NULL CHECK (json_valid(decisions_json)),
  applied_event_id TEXT REFERENCES events(id),
  created_at INTEGER NOT NULL
) STRICT;

-- 11. Immutable-Row Memory Cards (supersedes chain + reserved page-fault hooks)
CREATE TABLE IF NOT EXISTS memory_cards (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL REFERENCES identities(id),
  lineage_id TEXT NOT NULL,
  version_no INTEGER NOT NULL CHECK (version_no >= 1),
  supersedes_card_id TEXT REFERENCES memory_cards(id),
  scope TEXT NOT NULL CHECK (scope IN ('personal', 'project', 'working', 'public')),
  audience_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('candidate', 'active', 'stale', 'superseded', 'revoked')),
  evidence_kind TEXT NOT NULL CHECK (evidence_kind IN (
    'user_statement', 'user_confirmation', 'tool_observation', 'execution_receipt', 'model_inference'
  )),
  evidence_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_refs_json)),
  derived_from_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(derived_from_json)),
  valid_under_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(valid_under_json)),
  tags_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags_json)),
  secrecy_json TEXT NOT NULL CHECK (json_valid(secrecy_json)),
  origin_proposal_id TEXT REFERENCES proposals(id),
  origin_receipt_id TEXT REFERENCES receipts(id),
  created_at INTEGER NOT NULL,
  ${Object.entries(MEMORY_COLUMNS).map(([column, type]) => column + " " + type).join(",\n  ")},
  UNIQUE (lineage_id, version_no)
) STRICT;

-- Focused Secondary & Partial Unique Indexes
CREATE INDEX IF NOT EXISTS idx_branches_surface_status
  ON branches(surface_id, lifecycle_status, run_status);
CREATE INDEX IF NOT EXISTS idx_branches_parent
  ON branches(parent_branch_id);
CREATE INDEX IF NOT EXISTS idx_events_branch_seq
  ON events(branch_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_parent
  ON events(parent_event_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_idempotency
  ON events(identity_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tool_invocations_open
  ON tool_invocations(branch_id, status) WHERE result_event_id IS NULL AND status IN ('pending', 'running', 'interrupted');
CREATE INDEX IF NOT EXISTS idx_artifacts_event
  ON artifacts(event_id);
CREATE INDEX IF NOT EXISTS idx_inbox_queued
  ON inbox(target_branch_id, status, created_at) WHERE status = 'queued';
CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_steer_dedup
  ON inbox(target_branch_id, delivery_kind, source_event_id) WHERE source_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_proposals_surface_status
  ON proposals(surface_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_active_canonical
  ON memory_cards(identity_id, canonical_key) WHERE status = 'active' AND canonical_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_active_lineage
  ON memory_cards(identity_id, lineage_id) WHERE status = 'active';
`;
