import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync, type SQLOutputValue, type StatementSync } from "node:sqlite";
import { threadId } from "node:worker_threads";
import { DEFAULT_SYSTEM_PROMPT, LEGACY_DEFAULT_SYSTEM_PROMPTS } from "../config/config.ts";
import { forbiddenMemoryDomain, sharesAutoFactTopic } from "../policy/auto-memory.ts";
import {
  branchSecrecy, canonicalAudienceId, eventForSurface, isPrivateAudience, revocationForSurface,
} from "../policy/audience.ts";
import { isIsolatedWorktree } from "../policy/capabilities.ts";
import { createWorkspaceView, removeResolvedPatches } from "../workspace/index.ts";
import { canonicalJson, estimateTokens, newId, requestFingerprint, sha256Hex } from "../contracts/ids.ts";
import {
  AnchorBoundaryError,
  BudgetExceededError,
  CrossIdentityReferenceError,
  IthacaError,
  RequestConflictError,
  StaleEpochError,
  ToolGroupError,
  type AppendEventInput,
  type BootstrapIdentityInput,
  type CommitCheckpointInput,
  type CompleteToolInvocationInput,
  type CreateArtifactInput,
  type CreateBranchFromAnchorInput,
  type AutoFactInput,
  type CreateMemoryCardInput,
  type CreateProposalInput,
  type CreateSurfaceInput,
  type EnqueueInboxInput,
  type IthacaStore,
  type OpenToolGroupInput,
  type PatchApplicator,
  type SplitForegroundInput,
  type SplitForegroundResult,
} from "../contracts/interfaces.ts";
import type {
  AnchorRecord,
  AnchorRecoverability,
  ArtifactRecord,
  BranchProjectionInput,
  BranchRecord,
  BranchRunStatus,
  BudgetLimits,
  BudgetUsage,
  Capability,
  CarryEventPayload,
  CheckpointEventPayload,
  EventPayload,
  EventRecord,
  IdentityConfig,
  IdentityRecord,
  InboxDeliveryKind,
  InboxItemRecord,
  JoinRequest,
  MemoryCardRecord,
  ProposalItem,
  ProposalPatchDraft,
  ProposalRecord,
  ReceiptItemOutcome,
  ReceiptNotePayload,
  ReceiptRecord,
  ScopeTag,
  SurfaceRecord,
  ToolInvocationRecord,
  WorkspaceMode,
  WorkspaceOverlayMap,
  WorktreeManifest,
} from "../contracts/types.ts";
import { buildInitPragmas, MEMORY_COLUMNS, SCHEMA_DDL, SCHEMA_VERSION, SURFACE_COLUMNS, WORKTREE_COLUMNS } from "./schema.ts";

type StoreOptions = { blobDir?: string; durability?: "normal" | "full" };
type Binding = string | number | boolean | null | undefined;
type Fencing = AppendEventInput["fencing"];
type JoinOptions = NonNullable<Parameters<IthacaStore["joinProposal"]>[1]>;
type PatchResult = ReturnType<PatchApplicator["applyPatch"]>;

// Stored once on the first applying patch. Each patch's immutable draft holds
// its base and target hashes. The original selections preserve edits and IFC.
interface JoinIntent {
  automatic?: boolean;
  keepConflictsPending?: boolean;
  requestId: string;
  fingerprint: string;
  receiptId: string;
  targetBranchId: string;
  targetWorkspaceRoot: string | null;
  policyVersion: number;
  selections: JoinRequest["selections"];
  decisions: ReceiptItemOutcome[];
  owner: string;
}

type StoredItem = ProposalItem & { joinIntent?: JoinIntent };

function pendingJoin(proposal: ProposalRecord) {
  return (proposal.items as StoredItem[]).find(item => item.joinIntent)?.joinIntent;
}

// SQLite has no lease expiry column. Record the local process and a unique
// lifetime token so closing one connection doesn't invalidate another's work.
const localOwners = new Set<string>();

function newOwner() {
  return `${process.pid}:${threadId}:${newId("rn")}`;
}

function ownerAlive(owner: string) {
  const [pid, thread] = owner.split(":").map(Number);
  if (pid === process.pid) return thread !== threadId || localOwners.has(owner);
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

type Tables = {
  identities: IdentityRecord;
  surfaces: SurfaceRecord;
  branches: BranchRecord;
  events: EventRecord;
  anchors: AnchorRecord;
  tool_invocations: ToolInvocationRecord;
  inbox: InboxItemRecord;
  artifacts: ArtifactRecord;
  proposals: ProposalRecord;
  receipts: ReceiptRecord;
  memory_cards: MemoryCardRecord;
};
type Table = keyof Tables;
type BranchSeed = Pick<
  BranchRecord,
  "identityId" | "surfaceId" | "role" | "capabilities" | "secrecyCeiling" | "budgetLimit"
> &
  Partial<
    Pick<
      BranchRecord,
      | "id"
      | "parentBranchId"
      | "originAnchorId"
      | "goal"
      | "headEventId"
      | "activeCheckpointEventId"
      | "workspaceMode"
      | "workspaceRef"
      | "overlay"
      | "taint"
      | "depth"
      | "runStatus"
    >
  >;

const emptyUsage: BudgetUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  turns: 0,
};

function bind(value: Binding) {
  return typeof value === "boolean" ? Number(value) : (value ?? null);
}

// The schema uses *_json for every structured field and INTEGER for booleans.
function decode<T>(row: Record<string, SQLOutputValue>): T {
  const record: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(row)) {
    const key = column.replace(/_json$/, "").replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    if (column.endsWith("_json")) record[key] = JSON.parse(String(value));
    else if (key === "pinned" || key === "replaySafe") record[key] = value === 1;
    else record[key] = value;
  }
  return record as T;
}

function boundedCues(cues: string[] = []) {
  return [...new Set(cues)].slice(0, 24).map(cue => cue.slice(0, 64).toWellFormed());
}

function union(...sets: string[][]) {
  return [...new Set(sets.flat())];
}

function assertOwner<T extends { identityId: string; id: string }>(identityId: string, row: T): T {
  if (row.identityId !== identityId) {
    throw new CrossIdentityReferenceError(identityId, row.identityId, row.id);
  }
  return row;
}

function checkFence(branch: BranchRecord, fencing: Fencing) {
  if (
    fencing &&
    (branch.activeRunId !== fencing.runId || branch.executionGeneration !== fencing.executionGeneration)
  ) {
    throw new IthacaError("STALE_LEASE", `Stale run lease for ${branch.id}`);
  }
}

function eventText(payload: EventPayload): string {
  if ("text" in payload) return payload.text;
  if ("message" in payload) {
    const text = payload.message.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("\n");
    return text || JSON.stringify(payload.message.content);
  }
  if ("detail" in payload) return payload.detail;
  if ("note" in payload) return payload.note;
  if ("summary" in payload) return payload.summary;
  if ("goal" in payload) return payload.goal;
  return JSON.stringify(payload);
}

export function openSqliteStore(dbPath: string, opts?: StoreOptions): SqliteIthacaStore {
  return new SqliteIthacaStore(dbPath, opts);
}

export class SqliteIthacaStore implements IthacaStore {
  private readonly db: DatabaseSync;
  private readonly blobDir?: string;
  private readonly owner = newOwner();
  private refLookup?: StatementSync;
  private readonly branchColumns: string;

  constructor(dbPath: string, opts: StoreOptions = {}) {
    this.db = new DatabaseSync(dbPath);
    this.blobDir = opts.blobDir;
    try {
      this.db.exec(buildInitPragmas(opts.durability));
      this.db.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;");
      this.withImmediateTx(() => {
        if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'").get()) {
          const version = this.db.prepare("SELECT value FROM schema_meta WHERE key = 'version'").get();
          if (version && version.value !== String(SCHEMA_VERSION)) {
            throw new IthacaError("SCHEMA_VERSION", `Unsupported schema version ${version.value}`);
          }
        }
        // Add columns before creating the partial index that references them.
        const upgrades = { memory_cards: MEMORY_COLUMNS, branches: WORKTREE_COLUMNS, surfaces: SURFACE_COLUMNS };
        for (const [table, additions] of Object.entries(upgrades)) {
          const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
          if (!columns.length) continue;
          for (const [name, definition] of Object.entries(additions)) {
            if (!columns.some(column => column.name === name)) {
              this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
              if (name === "workspace_root") this.backfillWorkspaceRoots();
            }
          }
        }
        this.migrateBranchWorkspaceModes();
        this.db.exec(SCHEMA_DDL);
        this.run("INSERT OR IGNORE INTO schema_meta(key, value) VALUES ('version', ?)", String(SCHEMA_VERSION));
        if (this.db.prepare("PRAGMA foreign_key_check").all().length) {
          throw new IthacaError("SCHEMA_MIGRATION", "Foreign key violations in migrated database");
        }
      });
      this.db.exec("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;");
      // Keep large manifests out of normal branch reads, projections and inspection.
      this.branchColumns = this.db.prepare("PRAGMA table_info(branches)").all()
        .map(column => String(column.name))
        .filter(name => !Object.hasOwn(WORKTREE_COLUMNS, name))
        .map(name => '"' + name.replaceAll('"', '""') + '"').join(", ");
      localOwners.add(this.owner);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
    localOwners.delete(this.owner);
  }

  private migrateBranchWorkspaceModes() {
    const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'branches'").get();
    if (!row || typeof row.sql !== "string" || row.sql.includes("'git_worktree'")) return;
    const ddl = row.sql.replace(
      /CHECK\s*\(\s*workspace_mode\s+IN\s*\([^)]*\)\s*\)/i,
      "CHECK (workspace_mode IN ('virtual_overlay', 'worktree_copy', 'git_worktree', 'direct'))",
    );
    if (ddl === row.sql) {
      throw new IthacaError("SCHEMA_MIGRATION", "Unrecognized branches workspace constraint");
    }
    const indexes = this.db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'branches' AND type IN ('index', 'trigger') AND sql IS NOT NULL").all();
    const columns = this.db.prepare("PRAGMA table_info(branches)").all()
      .map(column => '"' + String(column.name).replaceAll('"', '""') + '"').join(", ");
    this.db.exec(ddl.replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["\x60\[]?branches["\x60\]]?/i, "CREATE TABLE branches_v24"));
    this.db.exec("INSERT INTO branches_v24 (" + columns + ") SELECT " + columns + " FROM branches");
    this.db.exec("DROP TABLE branches; ALTER TABLE branches_v24 RENAME TO branches;");
    for (const index of indexes) this.db.exec(String(index.sql));
  }

  private backfillWorkspaceRoots() {
    this.db.exec(`UPDATE surfaces SET workspace_root = (
      SELECT workspace_ref FROM branches WHERE id = surfaces.foreground_branch_id
    )`);
    const roots = this.db.prepare("SELECT DISTINCT workspace_root FROM surfaces WHERE workspace_root IS NOT NULL").all();
    for (const { workspace_root: root } of roots) {
      if (typeof root !== "string" || !isAbsolute(root)) continue;
      let canonical: string;
      try {
        canonical = realpathSync(root);
      } catch {
        // Keep the original binding if a legacy workspace is offline.
        continue;
      }
      if (canonical === root) continue;
      this.run("UPDATE surfaces SET workspace_root = ? WHERE workspace_root = ?", canonical, root);
      this.run("UPDATE branches SET workspace_ref = ? WHERE workspace_ref = ?", canonical, root);
      this.run("UPDATE memory_cards SET workspace_key = ? WHERE workspace_key = ?", canonical, root);
    }
  }

  private withImmediateTx<T>(fn: () => T): T {
    for (let attempt = 0; ; attempt++) {
      try {
        this.db.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        const { code, errcode } = error as { code?: string; errcode?: number };
        const isBusy = code === "SQLITE_BUSY" || (errcode !== undefined && (errcode & 0xff) === 5);
        if (attempt >= 2 || !isBusy) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * (attempt + 1));
      }
    }
    return this.finishTx(fn);
  }

  private finishTx<T>(fn: () => T): T {
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      // A failed COMMIT can leave the write transaction open on this connection.
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private run(sql: string, ...args: Binding[]) {
    this.db.prepare(sql).run(...args.map(bind));
  }

  private insert(table: Table, fields: Record<string, Binding>) {
    const columns = Object.keys(fields);
    const placeholders = columns.map(() => "?").join(", ");
    this.run(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})`, ...Object.values(fields));
  }

  private find<K extends Table>(table: K, id: string): Tables[K] | null {
    const row = this.db.prepare(`SELECT ${table === "branches" ? this.branchColumns : "*"} FROM ${table} WHERE id = ?`).get(id);
    return row ? decode<Tables[K]>(row) : null;
  }

  private require<K extends Table>(table: K, id: string): Tables[K] {
    const record = this.find(table, id);
    if (!record) throw new IthacaError("NOT_FOUND", `Missing ${table} record ${id}`);
    return record;
  }

  private rows<K extends Table>(table: K, where: string, ...args: Binding[]): Tables[K][] {
    return this.db
      .prepare(`SELECT ${table === "branches" ? this.branchColumns : "*"} FROM ${table} WHERE ${where}`)
      .all(...args.map(bind))
      .map(decode<Tables[K]>);
  }

  private branchFor(identityId: string, branchId: string, surfaceId?: string) {
    const branch = assertOwner(identityId, this.require("branches", branchId));
    if (surfaceId !== undefined && surfaceId !== branch.surfaceId) {
      assertOwner(identityId, this.require("surfaces", surfaceId));
      throw new RequestConflictError(`Branch ${branchId} belongs to surface ${branch.surfaceId}`);
    }
    return branch;
  }

  private checkRefs(identityId: string, refs: string[]) {
    // Evidence can also contain external references. Check any local records it names.
    if (!refs.length) return;
    this.refLookup ??= this.db.prepare(`
        SELECT identity_id FROM events WHERE id = :id
        UNION ALL SELECT identity_id FROM artifacts WHERE id = :id
        UNION ALL SELECT identity_id FROM memory_cards WHERE id = :id
        UNION ALL SELECT identity_id FROM receipts WHERE id = :id
        UNION ALL SELECT identity_id FROM proposals WHERE id = :id
        UNION ALL SELECT identity_id FROM tool_invocations WHERE id = :id
        UNION ALL SELECT identity_id FROM anchors WHERE id = :id
        UNION ALL SELECT identity_id FROM branches WHERE id = :id
      `);
    for (const id of refs) {
      const row = this.refLookup.get({ ":id": id });
      if (row) assertOwner(identityId, { id, identityId: String(row.identity_id) });
    }
  }

  getIdentity(id: string) {
    return this.find("identities", id);
  }
  getSurface(id: string) {
    return this.find("surfaces", id);
  }
  updateSurfaceMeta(id: string, meta: Partial<Pick<SurfaceRecord, "title" | "workspaceRoot">>) {
    return this.withImmediateTx(() => {
      const current = this.require("surfaces", id);
      this.run("UPDATE surfaces SET title = ?, workspace_root = ?, updated_at = ? WHERE id = ?",
        meta.title === undefined ? current.title : meta.title,
        meta.workspaceRoot === undefined ? current.workspaceRoot : meta.workspaceRoot, Date.now(), id);
      return this.require("surfaces", id);
    });
  }
  getBranch(id: string) {
    return this.find("branches", id);
  }
  getAnchor(id: string) {
    return this.find("anchors", id);
  }
  getEvent(id: string) {
    return this.find("events", id);
  }
  getArtifact(id: string) {
    return this.find("artifacts", id);
  }
  getProposal(id: string) {
    return this.find("proposals", id);
  }
  getMemoryCard(id: string) {
    return this.find("memory_cards", id);
  }

  bootstrapIdentity(input: BootstrapIdentityInput) {
    return this.withImmediateTx(() => {
      const id = input.id ?? newId("id");
      const now = Date.now();
      this.insert("identities", {
        id,
        name: input.name,
        system_prompt: input.systemPrompt,
        config_json: JSON.stringify(input.config),
        default_capabilities_json: JSON.stringify(input.defaultCapabilities),
        budget_limit_json: JSON.stringify(input.budgetLimit),
        budget_used_json: JSON.stringify(emptyUsage),
        created_at: now,
        updated_at: now,
      });
      const { surface, foregroundBranch } = this.insertSurface({
        id: this.getSurface("private") ? `private:${id}` : "private",
        identityId: id,
        audienceKind: "private",
        allowedScopes: ["public", "audience:private"],
        workspaceRoot: input.workspaceRoot,
        workspaceMode: input.workspaceMode,
      });
      return { identity: this.require("identities", id), privateSurface: surface, mainBranch: foregroundBranch };
    });
  }

  updateIdentityConfig(
    id: string, config: IdentityConfig, capabilities?: Capability[],
    global?: Pick<BootstrapIdentityInput, "name" | "systemPrompt" | "budgetLimit"> | string,
    budgetLimit?: BudgetLimits, mainWorkspaceMode?: WorkspaceMode,
    mainSurfaceId?: string,
  ) {
    return this.withImmediateTx(() => {
      const previous = this.require("identities", id);
      const defaults = typeof global === "string" ? {
        name: previous.name,
        systemPrompt: global === DEFAULT_SYSTEM_PROMPT &&
          (LEGACY_DEFAULT_SYSTEM_PROMPTS as readonly string[]).includes(previous.systemPrompt)
          ? DEFAULT_SYSTEM_PROMPT : previous.systemPrompt,
        budgetLimit: budgetLimit ?? previous.budgetLimit,
      } : global ?? previous;
      const limits = JSON.stringify(defaults.budgetLimit);
      this.run(
        `UPDATE identities SET config_json = ?, name = ?, system_prompt = ?, budget_limit_json = ?,
          updated_at = ? WHERE id = ?`,
        JSON.stringify(config), defaults.name, defaults.systemPrompt, limits, Date.now(), id,
      );
      // Older CLI runs persisted the last repo's limits on the identity and its main branch.
      if (global) {
        this.run(`UPDATE branches SET budget_limit_json = ? WHERE identity_id = ? AND role = 'main'
          AND budget_limit_json = ? AND budget_limit_json <> ?`, limits, id, JSON.stringify(previous.budgetLimit), limits);
      }
      if (capabilities) {
        const json = JSON.stringify(capabilities);
        this.run("UPDATE identities SET default_capabilities_json = ? WHERE id = ?", json, id);
        this.run(`UPDATE branches SET capabilities_json = ?, updated_at = ?
          WHERE identity_id = ? AND role = 'main' AND id IN (
            SELECT foreground_branch_id FROM surfaces WHERE identity_id = ? AND audience_kind = 'private'
          ) AND capabilities_json = ? AND capabilities_json <> ?`,
          json, Date.now(), id, id, JSON.stringify(previous.defaultCapabilities), json);
      }
      if (mainWorkspaceMode) {
        this.run("UPDATE branches SET workspace_mode = ?, updated_at = ? WHERE identity_id = ? AND role = 'main' AND (? IS NULL OR surface_id = ?)",
          mainWorkspaceMode, Date.now(), id, mainSurfaceId, mainSurfaceId);
      }
      return this.require("identities", id);
    });
  }

  revokeScopes(identityId: string, scopes: ScopeTag[], reason?: string) {
    return this.withImmediateTx(() => {
      const previous = this.require("identities", identityId);
      const revoked = union(previous.revokedScopes, scopes);
      this.run(
        `UPDATE identities SET revoked_scopes_json = ?, policy_version = policy_version + 1,
        updated_at = ? WHERE id = ?`,
        JSON.stringify(revoked),
        Date.now(),
        identityId,
      );
      const identity = this.require("identities", identityId);
      const revokedCardIds: string[] = [];
      for (const card of this.listMemoryCards(identityId, { status: ["active", "stale", "candidate"] })) {
        if (card.secrecy.some((tag) => revoked.includes(tag))) {
          this.run("UPDATE memory_cards SET status = 'revoked' WHERE id = ?", card.id);
          revokedCardIds.push(card.id);
        }
      }
      for (const surface of this.listSurfaces(identityId)) {
        if (!surface.foregroundBranchId) continue;
        const branch = this.branchFor(identityId, surface.foregroundBranchId, surface.id);
        if (branch.lifecycleStatus !== "active") continue;
        this.append({
          identityId,
          branchId: branch.id,
          surfaceId: surface.id,
          kind: "revocation",
          payload: revocationForSurface(surface, { revokedScopes: union(scopes), policyVersion: identity.policyVersion, reason }),
          secrecy: [],
          audience: surface.allowedScopes,
          evidenceKind: "execution_receipt",
        });
      }
      return { identity: this.require("identities", identityId), revokedCardIds };
    });
  }

  createSurface(input: CreateSurfaceInput) {
    return this.withImmediateTx(() => this.insertSurface(input));
  }

  private insertSurface(input: CreateSurfaceInput) {
    const identity = this.require("identities", input.identityId);
    const workspaceRoot = input.workspaceRoot === undefined ? input.workspaceRef : input.workspaceRoot;
    const capabilities = input.capabilities ?? identity.defaultCapabilities;
    const now = Date.now();
    const branchId = newId("br");
    this.insert("surfaces", {
      id: input.id,
      identity_id: identity.id,
      audience_kind: input.audienceKind,
      title: input.title,
      workspace_root: workspaceRoot,
      allowed_scopes_json: JSON.stringify(input.allowedScopes),
      foreground_branch_id: branchId,
      created_at: now,
      updated_at: now,
    });
    const foregroundBranch = this.insertBranch({
      id: branchId,
      identityId: identity.id,
      surfaceId: input.id,
      role: "main",
      capabilities: workspaceRoot === null ? capabilities.filter(cap => cap.kind === "commit.memory") : capabilities,
      workspaceMode: input.workspaceMode,
      workspaceRef: workspaceRoot,
      secrecyCeiling: input.allowedScopes,
      budgetLimit: identity.budgetLimit,
    });
    return { surface: this.require("surfaces", input.id), foregroundBranch };
  }

  private insertBranch(seed: BranchSeed) {
    const id = seed.id ?? newId("br");
    const now = Date.now();
    this.insert("branches", {
      id,
      identity_id: seed.identityId,
      surface_id: seed.surfaceId,
      role: seed.role,
      goal: seed.goal,
      parent_branch_id: seed.parentBranchId,
      origin_anchor_id: seed.originAnchorId,
      head_event_id: seed.headEventId,
      active_checkpoint_event_id: seed.activeCheckpointEventId,
      capabilities_json: JSON.stringify(seed.capabilities),
      workspace_mode: seed.workspaceMode ?? "virtual_overlay",
      workspace_ref: seed.workspaceRef,
      overlay_json: JSON.stringify(seed.overlay ?? {}),
      secrecy_ceiling_json: JSON.stringify(seed.secrecyCeiling),
      taint_json: JSON.stringify(seed.taint ?? []),
      budget_limit_json: JSON.stringify(seed.budgetLimit),
      budget_used_json: JSON.stringify(emptyUsage),
      depth: seed.depth ?? 0,
      run_status: seed.runStatus ?? "idle",
      active_run_id: seed.runStatus === "queued" ? `queued:${this.owner}` : null,
      created_at: now,
      updated_at: now,
    });
    return this.require("branches", id);
  }

  listSurfaces(identityId: string) {
    return this.rows("surfaces", "identity_id = ? ORDER BY rowid", identityId);
  }

  listBranches(identityId: string, filter: Parameters<IthacaStore["listBranches"]>[1] = {}) {
    return this.rows(
      "branches",
      `identity_id = ? AND (? IS NULL OR surface_id = ?)
      AND (? IS NULL OR lifecycle_status = ?) AND (? IS NULL OR role = ?) ORDER BY rowid`,
      identityId,
      filter.surfaceId,
      filter.surfaceId,
      filter.lifecycleStatus,
      filter.lifecycleStatus,
      filter.role,
      filter.role,
    );
  }

  acquireRunLease(branchId: string) {
    return this.withImmediateTx(() => {
      const current = this.require("branches", branchId);
      if (current.lifecycleStatus !== "active" || !["idle", "queued", "interrupted"].includes(current.runStatus)) {
        throw new RequestConflictError(`Cannot acquire lease on ${current.lifecycleStatus} ${current.runStatus} branch ${branchId}`);
      }
      const runId = `${newId("rn")}:${this.owner}`;
      this.run(
        `UPDATE branches SET attempt_no = attempt_no + 1, execution_generation = execution_generation + 1,
        active_run_id = ?, run_status = 'running', updated_at = ? WHERE id = ?`,
        runId,
        Date.now(),
        branchId,
      );
      if (isIsolatedWorktree(current.workspaceMode)) {
        this.run("UPDATE branches SET worktree_owner = ? WHERE id = ? AND worktree_owner IS NOT NULL", this.owner, branchId);
      }
      const branch = this.require("branches", branchId);
      return { branch, runId, executionGeneration: branch.executionGeneration };
    });
  }

  updateBranchRunStatus(branchId: string, runStatus: BranchRunStatus, fencing?: Fencing) {
    return this.withImmediateTx(() => {
      checkFence(this.require("branches", branchId), fencing);
      this.run(
        `UPDATE branches SET run_status = ?, updated_at = ?,
        active_run_id = CASE WHEN ? IN ('idle','interrupted') THEN NULL ELSE active_run_id END WHERE id = ?`,
        runStatus,
        Date.now(),
        runStatus,
        branchId,
      );
      return this.require("branches", branchId);
    });
  }

  saveWorktreeManifest(branchId: string, manifest: WorktreeManifest) {
    const result = this.db.prepare(`UPDATE branches SET worktree_manifest_json = ?, overlay_json = '{}', worktree_owner = ?
      WHERE id = ? AND (worktree_owner IS NULL OR worktree_owner = ?) AND lifecycle_status = 'active'`)
      .run(JSON.stringify(manifest), this.owner, branchId, this.owner);
    if (!result.changes) throw new RequestConflictError("Worktree is no longer active");
  }

  setBranchWorkspaceRef(branchId: string, workspaceRef: string) {
    const result = this.db.prepare(`UPDATE branches SET workspace_ref = ?, worktree_owner = ?, updated_at = ?
      WHERE id = ? AND (worktree_owner IS NULL OR worktree_owner = ?) AND lifecycle_status = 'active'`)
      .run(workspaceRef, this.owner, Date.now(), branchId, this.owner);
    if (!result.changes) throw new RequestConflictError("Branch workspace is no longer active");
    return this.require("branches", branchId);
  }

  getWorktreeManifest(branchId: string): WorktreeManifest | null {
    const row = this.db.prepare("SELECT worktree_manifest_json FROM branches WHERE id = ?").get(branchId);
    return row?.worktree_manifest_json ? JSON.parse(String(row.worktree_manifest_json)) : null;
  }

  listAbandonedWorktrees(identityId: string) {
    const rows = this.db.prepare(`SELECT id, worktree_owner, worktree_manifest_json, lifecycle_status, run_status FROM branches
      WHERE identity_id = ? AND worktree_owner IS NOT NULL`).all(identityId);
    return rows.filter(row => {
      const alive = ownerAlive(String(row.worktree_owner));
      if (row.worktree_manifest_json) {
        try {
          const manifest = JSON.parse(String(row.worktree_manifest_json)) as WorktreeManifest;
          if (manifest.salvageFailed || (alive && manifest.finalizing)) return false;
        } catch {
          // Ignore malformed manifest JSON during recovery scan.
        }
      }
      return row.lifecycle_status !== "active" || row.run_status === "interrupted" ||
        (row.run_status !== "running" && row.run_status !== "suspended" && row.run_status !== "queued" && !alive) ||
        (row.run_status === "queued" && !alive);
    }).map(row => this.require("branches", String(row.id)));
  }

  clearWorktree(branchId: string) {
    // An unresolved proposal still needs its source project after recovery removes the temporary copy.
    this.run(`UPDATE branches SET worktree_owner = NULL, worktree_manifest_json = CASE
      WHEN EXISTS (SELECT 1 FROM proposals WHERE branch_id = branches.id AND status = 'open')
      THEN worktree_manifest_json ELSE NULL END WHERE id = ?`, branchId);
  }

  updateBranchOverlay(branchId: string, overlay: WorkspaceOverlayMap) {
    return this.withImmediateTx(() => {
      const branch = this.require("branches", branchId);
      for (const entry of Object.values(overlay)) {
        for (const id of [entry.baseArtifactId, entry.stagedArtifactId]) {
          if (id) this.checkRefs(branch.identityId, [id]);
        }
      }
      this.run(
        "UPDATE branches SET overlay_json = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(overlay),
        Date.now(),
        branchId,
      );
      return this.require("branches", branchId);
    });
  }

  updateBranchTaint(branchId: string, additionalTaint: ScopeTag[]) {
    return this.withImmediateTx(() => {
      const branch = this.require("branches", branchId);
      this.run(
        "UPDATE branches SET taint_json = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(union(branch.taint, additionalTaint)),
        Date.now(),
        branchId,
      );
      return this.require("branches", branchId);
    });
  }

  cancelBranch(branchId: string, reason?: string) {
    return this.withImmediateTx(() => {
      const closedInvocations = this.stopRun(this.require("branches", branchId), "cancelled", reason);
      this.run("UPDATE inbox SET status = 'cancelled' WHERE target_branch_id = ? AND status = 'queued'", branchId);
      return { branch: this.require("branches", branchId), closedInvocations };
    });
  }

  archiveBranch(branchId: string) {
    return this.withImmediateTx(() => {
      const branch = this.require("branches", branchId);
      const surface = this.require("surfaces", branch.surfaceId);
      if (surface.foregroundBranchId === branchId) {
        throw new RequestConflictError(`Cannot archive foreground branch ${branchId}`);
      }
      if (branch.runStatus === "running" || branch.runStatus === "suspended") {
        throw new RequestConflictError(`Cannot archive active branch ${branchId} in status ${branch.runStatus}`);
      }
      if (this.listOpenToolInvocations(branchId).length > 0) {
        throw new RequestConflictError(`Cannot archive branch ${branchId} with open tool invocations`);
      }
      if (this.ownReservedTokens(branch) > 0) {
        throw new RequestConflictError(`Cannot archive branch ${branchId} with reserved budget`);
      }
      this.run(
        `UPDATE branches SET lifecycle_status = 'archived', active_run_id = NULL,
        execution_generation = execution_generation + 1, updated_at = ? WHERE id = ?`,
        Date.now(),
        branchId,
      );
      return this.require("branches", branchId);
    });
  }

  recoverInterruptedRuns(identityId: string) {
    this.reconcileJoins(identityId);
    return this.withImmediateTx(() => {
      const branches = this.rows(
        "branches",
        `identity_id = ? AND (run_status IN ('running', 'suspended', 'queued') OR
          (run_status = 'interrupted' AND EXISTS (
            SELECT 1 FROM tool_invocations WHERE branch_id = branches.id AND result_event_id IS NULL
          ))) ORDER BY depth DESC`,
        identityId,
      ).filter(branch => {
        const owner = branch.activeRunId?.split(":").slice(1).join(":");
        if (branch.runStatus === "queued") {
          const row = this.db.prepare("SELECT worktree_owner FROM branches WHERE id = ?").get(branch.id);
          const wtOwner = row?.worktree_owner ? String(row.worktree_owner) : null;
          const effectiveOwner = owner || wtOwner;
          return !effectiveOwner || !ownerAlive(effectiveOwner);
        }
        // An explicit recover on the owning connection can abandon its own
        // suspended tool group. Startup on another connection cannot.
        if (owner === this.owner && branch.runStatus === "suspended") {
          return this.listOpenToolInvocations(branch.id).length > 0;
        }
        return !owner || !ownerAlive(owner);
      });
      const closedInvocations = branches.flatMap((branch) => this.stopRun(branch, "interrupted"));
      return {
        interruptedBranches: branches.map((branch) => this.require("branches", branch.id)),
        closedInvocations,
      };
    });
  }

  private stopRun(branch: BranchRecord, status: "cancelled" | "interrupted", reason?: string) {
    const closed = this.listOpenToolInvocations(branch.id).map((invocation) => {
      // The normal next turn has no replay executor. Every call needs a
      // terminal result before the group can cross an anchor/inbox boundary.
      const assistant = this.require("events", invocation.assistantEventId);
      return this.finishInvocation(invocation, {
        invocationId: invocation.id,
        runId: invocation.runId,
        executionGeneration: invocation.executionGeneration,
        status,
        synthetic: true,
        reason: status,
        secrecy: assistant.secrecy,
        audience: assistant.audience,
        resultMessage: {
          role: "toolResult",
          toolCallId: invocation.toolCallId,
          toolName: invocation.toolName,
          content: [{ type: "text", text: reason ?? `Tool execution ${status}` }],
          isError: true,
          timestamp: Date.now(),
        },
      }).invocation;
    });
    // Only release this branch's own reservation (never strip active descendants' reservations).
    const current = this.require("branches", branch.id);
    const ownReserved = this.ownReservedTokens(current);
    if (ownReserved > 0) this.adjustBudget(current, -ownReserved, emptyUsage);
    this.run(
      `UPDATE branches SET lifecycle_status = ?, run_status = ?, execution_generation = execution_generation + 1,
      active_run_id = NULL, updated_at = ? WHERE id = ?`,
      status === "cancelled" ? "cancelled" : branch.lifecycleStatus,
      status === "cancelled" ? "idle" : "interrupted",
      Date.now(),
      branch.id,
    );
    return closed;
  }

  private ownReservedTokens(branch: BranchRecord): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(budget_reserved_tokens), 0) AS child_reserved FROM branches WHERE parent_branch_id = ?")
      .get(branch.id);
    const childReserved = Number(row?.child_reserved ?? 0);
    return Math.max(0, branch.budgetReservedTokens - childReserved);
  }

  createAnchor(branchId: string, recoverability: AnchorRecoverability = "conversation") {
    return this.withImmediateTx(() => {
      const branch = this.require("branches", branchId);
      if (!branch.headEventId || this.listOpenToolInvocations(branchId).length) {
        throw new AnchorBoundaryError(`Branch ${branchId} requires a non-empty head and closed tool group`);
      }
      const id = newId("an");
      const cards = this.branchCards(branch, this.listMemoryCards(branch.identityId, { status: ["active"] }));
      this.insert("anchors", {
        id,
        identity_id: branch.identityId,
        surface_id: branch.surfaceId,
        branch_id: branchId,
        event_id: branch.headEventId,
        checkpoint_event_id: branch.activeCheckpointEventId,
        overlay_snapshot_json: JSON.stringify(branch.overlay),
        capabilities_snapshot_json: JSON.stringify(branch.capabilities),
        active_card_ids_json: JSON.stringify(cards.map((card) => card.id)),
        policy_version: this.require("identities", branch.identityId).policyVersion,
        recoverability,
        created_at: Date.now(),
      });
      return this.require("anchors", id);
    });
  }

  appendEvent(input: AppendEventInput) {
    return this.withImmediateTx(() => this.append(input));
  }

  eventByKey(identityId: string, key?: string | null) {
    if (key == null) return null;
    return this.rows("events", "identity_id = ? AND idempotency_key = ?", identityId, key)[0] ?? null;
  }

  private append(input: AppendEventInput) {
    const { identityId, surfaceId, branchId, payload } = input;
    const branch = this.branchFor(identityId, branchId, surfaceId);
    checkFence(branch, input.fencing);
    const prior = this.eventByKey(identityId, input.idempotencyKey);
    if (prior) {
      if (prior.branchId !== branchId || prior.kind !== input.kind) {
        throw new RequestConflictError(`Idempotency key ${input.idempotencyKey} belongs to another branch or event kind`);
      }
      return prior;
    }
    if (input.sourceEventId != null) assertOwner(identityId, this.require("events", input.sourceEventId));
    for (const ref of input.artifactRefs ?? []) assertOwner(identityId, this.require("artifacts", ref));
    if ("sourceBranchId" in payload && payload.sourceBranchId) this.branchFor(identityId, payload.sourceBranchId);
    if ("branchId" in payload) this.branchFor(identityId, payload.branchId);
    if ("originalBranchId" in payload) this.branchFor(identityId, payload.originalBranchId);
    if ("invocationId" in payload) this.checkRefs(identityId, [payload.invocationId]);
    if ("receiptId" in payload) {
      this.checkRefs(identityId, [payload.receiptId, payload.proposalId, ...payload.acceptedCardIds]);
    }
    if ("recalledCardIds" in payload && payload.recalledCardIds) this.checkRefs(identityId, payload.recalledCardIds);
    if ("recentUntrustedTokens" in payload && (payload.recentUntrustedTokens?.length ?? 0) > 64) {
      throw new RequestConflictError("Too many recent untrusted tokens");
    }
    if ("injectedCardIds" in payload) {
      this.checkRefs(identityId, [
        ...payload.injectedCardIds,
        ...payload.injectedCardSnippets.flatMap((card) => [card.cardId, ...card.evidenceRefs]),
      ]);
    }
    if ("inputHeadEventId" in payload) {
      this.checkRefs(identityId, [
        payload.inputHeadEventId,
        payload.coveredThroughEventId,
        ...payload.derivedFromEventIds,
        ...payload.derivedFromCardIds,
      ]);
    }
    const now = Date.now();
    const seq = this.db
      .prepare(
        `UPDATE identities SET next_event_seq = next_event_seq + 1, updated_at = ?
      WHERE id = ? RETURNING next_event_seq - 1 AS seq`,
      )
      .get(now, identityId);
    const id = input.id ?? newId("ev");
    const json = JSON.stringify(payload);
    this.insert("events", {
      id,
      identity_id: identityId,
      surface_id: surfaceId,
      branch_id: branchId,
      parent_event_id: branch.headEventId,
      seq: Number(seq?.seq),
      kind: input.kind,
      payload_json: json,
      source_event_id: input.sourceEventId,
      secrecy_json: JSON.stringify(input.secrecy),
      audience_json: JSON.stringify(input.audience),
      evidence_kind: input.evidenceKind,
      artifact_refs_json: JSON.stringify(input.artifactRefs ?? []),
      token_estimate: input.tokenEstimate ?? estimateTokens(json),
      idempotency_key: input.idempotencyKey,
      created_at: now,
    });
    this.run(
      `UPDATE branches SET head_event_id = ?, head_version = head_version + 1,
      taint_json = ?, updated_at = ? WHERE id = ?`,
      id,
      JSON.stringify(union(branch.taint, input.secrecy)),
      now,
      branchId,
    );
    return this.require("events", id);
  }

  getAncestry(headEventId: string) {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE path AS (
      SELECT * FROM events WHERE id = ?
      UNION ALL SELECT e.* FROM events e JOIN path p ON e.id = p.parent_event_id
    ) SELECT * FROM path ORDER BY seq`,
      )
      .all(headEventId);
    return rows.map(decode<EventRecord>);
  }

  isAncestor(ancestorEventId: string, descendantEventId: string) {
    return !!this.db
      .prepare(
        `WITH RECURSIVE path(id, parent_event_id) AS (
      SELECT id, parent_event_id FROM events WHERE id = ?
      UNION ALL SELECT e.id, e.parent_event_id FROM events e JOIN path p ON e.id = p.parent_event_id
    ) SELECT 1 FROM path WHERE id = ? LIMIT 1`,
      )
      .get(descendantEventId, ancestorEventId);
  }

  listOpenToolInvocations(branchId: string) {
    return this.rows(
      "tool_invocations",
      "branch_id = ? AND result_event_id IS NULL AND status IN ('pending','running','interrupted') ORDER BY call_index",
      branchId,
    );
  }

  reclaimInterruptedToolInvocations(
    branchId: string,
    fencing: { runId: string; executionGeneration: number },
  ) {
    return this.withImmediateTx(() => {
      const branch = this.require("branches", branchId);
      checkFence(branch, fencing);
      const interrupted = this.rows(
        "tool_invocations",
        "branch_id = ? AND status = 'interrupted' AND result_event_id IS NULL ORDER BY call_index",
        branchId,
      );
      const now = Date.now();
      for (const inv of interrupted) {
        this.run(
          `UPDATE tool_invocations SET status = 'pending', run_id = ?, execution_generation = ?,
          updated_at = ? WHERE id = ?`,
          fencing.runId,
          fencing.executionGeneration,
          now,
          inv.id,
        );
      }
      return interrupted.map((inv) => this.require("tool_invocations", inv.id));
    });
  }

  private requireBoundary(branchId: string) {
    if (this.listOpenToolInvocations(branchId).length) {
      throw new ToolGroupError(`Branch ${branchId} has an open tool group`);
    }
  }

  getToolInvocationsForEvents(assistantEventIds: string[]) {
    const grouped: Record<string, ToolInvocationRecord[]> = {};
    if (assistantEventIds.length) {
      const invocations = this.rows(
        "tool_invocations",
        "assistant_event_id IN (SELECT value FROM json_each(?)) ORDER BY assistant_event_id, call_index",
        JSON.stringify(assistantEventIds),
      );
      for (const invocation of invocations) {
        (grouped[invocation.assistantEventId] ??= []).push(invocation);
      }
    }
    return grouped;
  }

  openToolGroup(input: OpenToolGroupInput) {
    return this.withImmediateTx(() => {
      const { identityId, surfaceId, branchId, assistantMessage } = input;
      checkFence(this.branchFor(identityId, branchId, surfaceId), input);
      const prior = this.eventByKey(identityId, input.idempotencyKey);
      if (prior) {
        const invocations = this.getToolInvocationsForEvents([prior.id])[prior.id];
        if (prior.branchId !== branchId || !invocations || invocations[0]?.runId !== input.runId) {
          throw new RequestConflictError("Idempotency key belongs to another event or run");
        }
        return { assistantEvent: prior, invocations };
      }
      this.requireBoundary(branchId);
      const calls = assistantMessage.content.filter((block) => block.type === "toolCall");
      if (!calls.length) throw new ToolGroupError("Assistant message has no tool calls");
      const assistantEvent = this.append({
        identityId,
        surfaceId,
        branchId,
        kind: "assistant",
        payload: { message: assistantMessage, recalledCardIds: input.recalledCardIds },
        audience: input.audience,
        secrecy: input.secrecy,
        evidenceKind: "model_inference",
        idempotencyKey: input.idempotencyKey,
      });
      const invocations = calls.map((call, index) => {
        const id = newId("ti");
        const now = Date.now();
        this.insert("tool_invocations", {
          id,
          identity_id: identityId,
          branch_id: branchId,
          assistant_event_id: assistantEvent.id,
          tool_call_id: call.id,
          call_index: index,
          tool_name: call.name,
          arguments_json: JSON.stringify(call.arguments),
          run_id: input.runId,
          execution_generation: input.executionGeneration,
          replay_safe: input.replaySafeByToolName?.[call.name] === true,
          status: "pending",
          created_at: now,
          updated_at: now,
        });
        return this.require("tool_invocations", id);
      });
      return { assistantEvent, invocations };
    });
  }

  completeToolInvocation(input: CompleteToolInvocationInput) {
    return this.withImmediateTx(() => {
      const invocation = this.find("tool_invocations", input.invocationId);
      if (
        !invocation ||
        invocation.runId !== input.runId ||
        invocation.executionGeneration !== input.executionGeneration ||
        !["pending", "running"].includes(invocation.status) ||
        input.resultMessage.toolCallId !== invocation.toolCallId ||
        input.resultMessage.toolName !== invocation.toolName
      ) {
        throw new ToolGroupError(`Invalid or closed invocation ${input.invocationId}`);
      }
      checkFence(this.require("branches", invocation.branchId), input);
      return this.finishInvocation(invocation, input);
    });
  }

  private finishInvocation(invocation: ToolInvocationRecord, input: CompleteToolInvocationInput) {
    const { identityId, branchId, assistantEventId } = invocation;
    const resultEvent = this.append({
      identityId,
      branchId,
      surfaceId: this.require("branches", branchId).surfaceId,
      kind: "tool_result",
      payload: {
        message: input.resultMessage,
        invocationId: invocation.id,
        synthetic: input.synthetic,
        reason: input.reason,
      },
      secrecy: input.secrecy,
      audience: input.audience,
      evidenceKind: "tool_observation",
      artifactRefs: input.artifactRefs,
    });
    this.run(
      "UPDATE tool_invocations SET status = ?, result_event_id = ?, updated_at = ? WHERE id = ?",
      input.status,
      resultEvent.id,
      Date.now(),
      invocation.id,
    );
    const groupClosed = !this.listOpenToolInvocations(branchId).some(
      (row) => row.assistantEventId === assistantEventId,
    );
    return { invocation: this.require("tool_invocations", invocation.id), resultEvent, groupClosed };
  }

  private inheritedOverlay(anchor: AnchorRecord) {
    const overlay = { ...anchor.overlaySnapshot };
    if (!Object.values(overlay).some(entry => entry.stagedArtifactId || entry.deleted)) return overlay;
    // Anchors are immutable. A decision made after the anchor was created
    // retires that exact staged revision, including one proposed by a child.
    const rows = this.db.prepare(`
      SELECT json_extract(item.value, '$.patchDraft') AS draft
      FROM proposals p, json_each(p.items_json) item
      WHERE (p.branch_id = ? OR p.branch_id IN (SELECT id FROM branches WHERE parent_branch_id = ?))
        AND json_extract(item.value, '$.kind') = 'patch'
        AND json_extract(item.value, '$.decision') IN ('accepted', 'already_satisfied', 'rejected')
        AND json_extract(item.value, '$.patchDraft') IS NOT NULL
    `).all(anchor.branchId, anchor.branchId);
    removeResolvedPatches(overlay, rows.map(row => JSON.parse(String(row.draft))));
    return overlay;
  }

  forkFromAnchor(input: CreateBranchFromAnchorInput) {
    return this.withImmediateTx(() => {
      const { identityId, surfaceId } = input;
      const anchor = assertOwner(identityId, this.require("anchors", input.anchorId));
      if (anchor.surfaceId !== surfaceId && (!input.declassifiedStart || input.capabilities.length > 0)) {
        throw new RequestConflictError(`Anchor ${anchor.id} belongs to surface ${anchor.surfaceId}`);
      }
      const surface = assertOwner(identityId, this.require("surfaces", surfaceId));
      const parent = this.branchFor(identityId, anchor.branchId);
      let overlay: WorkspaceOverlayMap = {};
      if (!input.declassifiedStart) {
        overlay = input.worldSource === "parent_live" ? parent.overlay : this.inheritedOverlay(anchor);
      }
      const child = this.insertBranch({
        ...input,
        runStatus: input.initialRunStatus ?? "idle",
        parentBranchId: parent.id,
        originAnchorId: anchor.id,
        depth: parent.depth + 1,
        workspaceRef: input.workspaceRef === undefined && !input.declassifiedStart ? parent.workspaceRef : input.workspaceRef,
        overlay,
        taint: input.declassifiedStart ? input.taint : union(parent.taint, input.taint),
        secrecyCeiling: input.declassifiedStart ? input.secrecyCeiling
          : input.secrecyCeiling.filter(tag => parent.secrecyCeiling.includes(tag)),
        headEventId: input.declassifiedStart || input.contextMode === "fresh" ? null : anchor.eventId,
        activeCheckpointEventId: input.declassifiedStart || input.contextMode === "fresh" ? null : anchor.checkpointEventId,
      });
      if (isIsolatedWorktree(input.workspaceMode) && input.workspaceRef) {
        this.run("UPDATE branches SET worktree_owner = ? WHERE id = ?", this.owner, child.id);
      }
      if (input.forkContext) {
        this.append({
          identityId,
          surfaceId,
          branchId: child.id,
          kind: "fork_context",
          payload: input.forkContext,
          secrecy: child.taint,
          audience: surface.allowedScopes,
          evidenceKind: "execution_receipt",
        });
      }
      return this.require("branches", child.id);
    });
  }

  splitForeground(input: SplitForegroundInput): SplitForegroundResult {
    return this.withImmediateTx(() => {
      const { surfaceId, oldBranchId } = input;
      const surface = this.require("surfaces", surfaceId);
      const { identityId, allowedScopes } = surface;
      const old = this.branchFor(identityId, oldBranchId, surfaceId);
      if (
        surface.foregroundBranchId !== old.id ||
        (input.expectedHeadVersion !== undefined && input.expectedHeadVersion !== old.headVersion)
      ) {
        throw new RequestConflictError("Foreground branch or head version changed");
      }
      const anchor = assertOwner(identityId, this.require("anchors", input.anchorId));
      if (anchor.surfaceId !== surfaceId) {
        throw new RequestConflictError(`Anchor ${anchor.id} belongs to surface ${anchor.surfaceId}`);
      }
      const path = old.headEventId ? this.getAncestry(old.headEventId) : [];
      const cut = path.findIndex((event) => event.id === anchor.eventId);
      if (cut < 0) throw new AnchorBoundaryError("Split anchor is outside the foreground ancestry");
      const suffix = path.slice(cut + 1);
      const keep = new Set(input.keepEventIds);
      const ids = new Set(suffix.map((event) => event.id));
      for (const id of keep) {
        if (!ids.has(id)) {
          const event = this.getEvent(id);
          if (event) assertOwner(identityId, event);
          throw new AnchorBoundaryError(`Event ${id} is outside the split suffix`);
        }
      }
      const main = this.insertBranch({
        identityId,
        surfaceId,
        role: "main",
        originAnchorId: anchor.id,
        headEventId: anchor.eventId,
        activeCheckpointEventId: anchor.checkpointEventId,
        overlay: this.inheritedOverlay(anchor),
        capabilities: anchor.capabilitiesSnapshot,
        workspaceMode: old.workspaceMode,
        workspaceRef: old.workspaceRef,
        secrecyCeiling: old.secrecyCeiling,
        budgetLimit: old.budgetLimit,
        taint: union(path.slice(0, cut + 1).flatMap((event) => event.secrecy)),
      });
      const workerGoal = input.workerGoal === undefined ? old.goal : input.workerGoal;
      this.run(
        "UPDATE branches SET role = 'work', goal = ?, updated_at = ? WHERE id = ?",
        workerGoal,
        Date.now(),
        old.id,
      );
      const workerBranch = this.require("branches", old.id);
      const target = { identityId, surfaceId, branchId: main.id, audience: allowedScopes };
      const carriedEvents: EventRecord[] = [];
      for (const event of suffix) {
        const isCarriedStructural =
          event.kind === "carry" &&
          ((event.payload as CarryEventPayload).originalKind === "receipt_note" ||
            (event.payload as CarryEventPayload).originalKind === "revocation");
        if (
          event.kind !== "receipt_note" &&
          event.kind !== "revocation" &&
          !isCarriedStructural &&
          !keep.has(event.id)
        ) {
          continue;
        }
        const source = event.branchId === old.id ? old : this.branchFor(identityId, event.branchId);
        const origPayload = event.kind === "carry" ? (event.payload as CarryEventPayload) : null;
        const payload: CarryEventPayload = {
          text: eventText(eventForSurface(surface, event).payload),
          ...("appliedPatchPaths" in event.payload ? { appliedPatchPaths: event.payload.appliedPatchPaths } : {}),
          originalKind: origPayload ? origPayload.originalKind : event.kind,
          originalBranchId: origPayload ? origPayload.originalBranchId : event.branchId,
          originalGoal: origPayload ? origPayload.originalGoal : source.goal,
          originalActorId: origPayload
            ? origPayload.originalActorId
            : "actorId" in event.payload
              ? event.payload.actorId
              : undefined,
        };
        carriedEvents.push(
          this.append({
            ...target,
            kind: "carry",
            payload,
            sourceEventId: event.sourceEventId ?? event.id,
            secrecy: event.secrecy,
            evidenceKind: event.evidenceKind,
            artifactRefs: event.artifactRefs,
          }),
        );
      }
      for (const item of this.listQueuedInbox(old.id)) {
        const isDeferredReceipt =
          item.deliveryKind === "fault_result" &&
          typeof item.payload.receiptId === "string" &&
          item.idempotencyKey === `receipt:${item.payload.receiptId}`;
        if (isDeferredReceipt) {
          this.run("UPDATE receipts SET target_branch_id = ? WHERE id = ?", main.id, String(item.payload.receiptId));
          this.deliver(item, main, surface);
        } else if (item.deliveryKind === "user_input") {
          this.deliver(item, main, surface);
        }
      }
      if (input.workerStatusNote !== undefined) {
        this.append({
          ...target,
          kind: "status",
          secrecy: [],
          evidenceKind: "execution_receipt",
          payload: { branchId: old.id, goal: workerGoal, status: old.runStatus, note: input.workerStatusNote },
        });
      }
      let newUserEvent: EventRecord | null = null;
      if (input.newUserMessage) {
        const { text, channel, actorId, idempotencyKey, workspaceKey } = input.newUserMessage;
        newUserEvent = this.append({
          ...target,
          kind: "user",
          payload: { text, channel, actorId, workspaceKey },
          idempotencyKey,
          secrecy: allowedScopes,
          evidenceKind: "user_statement",
        });
      }
      this.run(
        "UPDATE surfaces SET foreground_branch_id = ?, updated_at = ? WHERE id = ?",
        main.id,
        Date.now(),
        surfaceId,
      );
      return { newForegroundBranch: this.require("branches", main.id), workerBranch, carriedEvents, newUserEvent };
    });
  }

  commitCheckpoint(input: CommitCheckpointInput) {
    return this.withImmediateTx(() => {
      const { branchId, payload } = input;
      const branch = this.require("branches", branchId);
      if (branch.lifecycleStatus !== "active") {
        throw new RequestConflictError(`Cannot commit checkpoint on ${branch.lifecycleStatus} branch ${branchId}`);
      }
      const { identityId, surfaceId } = branch;
      const { inputHeadEventId, coveredThroughEventId } = payload;
      this.checkRefs(identityId, [inputHeadEventId, coveredThroughEventId]);
      const ancestry = branch.headEventId ? this.getAncestry(branch.headEventId) : [];
      const inputIdx = ancestry.findIndex((e) => e.id === inputHeadEventId);
      const cutIdx = ancestry.findIndex((e) => e.id === coveredThroughEventId);
      if (inputIdx < 0 || cutIdx < 0 || cutIdx > inputIdx) {
        throw new StaleEpochError("Checkpoint boundaries are outside the current ancestry");
      }
      const eventIndex = new Map(ancestry.map((e, idx) => [e.id, idx]));
      const assistantIds = ancestry
        .slice(0, cutIdx + 1)
        .filter((e) => e.kind === "assistant")
        .map((e) => e.id);
      const grouped = this.getToolInvocationsForEvents(assistantIds);
      for (const invocations of Object.values(grouped)) {
        for (const inv of invocations) {
          const resultIdx = inv.resultEventId ? eventIndex.get(inv.resultEventId) : undefined;
          if (resultIdx === undefined || resultIdx > cutIdx) {
            throw new ToolGroupError(
              `Checkpoint cut ${coveredThroughEventId} splits tool group for ${inv.assistantEventId}`,
            );
          }
        }
      }
      const identity = this.require("identities", identityId);
      if (
        payload.policyVersion !== identity.policyVersion ||
        (input.expectedPolicyVersion !== undefined && input.expectedPolicyVersion !== identity.policyVersion)
      ) {
        throw new StaleEpochError("Checkpoint policy changed");
      }
      const expectedCheckpoint = ancestry.slice(0, inputIdx + 1).findLast(event => event.kind === "checkpoint");
      if ((expectedCheckpoint?.id ?? null) !== branch.activeCheckpointEventId) {
        throw new StaleEpochError("Active checkpoint changed since compaction started");
      }
      if (payload.view) {
        const { v, baseCheckpointEventId, folds } = payload.view;
        if (v !== 1 || !Array.isArray(folds)) {
          throw new RequestConflictError("Invalid ContextView structure");
        }
        if (baseCheckpointEventId !== null && baseCheckpointEventId !== branch.activeCheckpointEventId) {
          throw new StaleEpochError("Context view must extend the active checkpoint");
        }
        const baseStartIdx = baseCheckpointEventId
          ? (eventIndex.get((this.require("events", baseCheckpointEventId).payload as CheckpointEventPayload).coveredThroughEventId) ?? -1) + 1
          : 0;
        const sources = new Set(payload.derivedFromEventIds);
        let foldCursor = baseStartIdx;
        for (const fold of folds) {
          if (!fold || typeof fold !== "object" ||
              typeof fold.fromEventId !== "string" || typeof fold.toEventId !== "string" ||
              typeof fold.summary !== "string" || !fold.summary.trim()) {
            throw new RequestConflictError("Invalid ContextView fold entry");
          }
          if (!sources.has(fold.fromEventId) || !sources.has(fold.toEventId)) {
            throw new RequestConflictError("Context fold outside the compaction manifest");
          }
          const fromIdx = eventIndex.get(fold.fromEventId);
          const toIdx = eventIndex.get(fold.toEventId);
          if (fromIdx === undefined || toIdx === undefined || fromIdx < foldCursor || toIdx < fromIdx || toIdx > cutIdx) {
            throw new RequestConflictError("ContextView folds must be ordered, disjoint, and within epoch bounds");
          }
          for (const [assistantId, invocations] of Object.entries(grouped)) {
            if (!invocations.length) continue;
            const aIdx = eventIndex.get(assistantId);
            if (aIdx === undefined) continue;
            let gEnd = aIdx;
            for (const inv of invocations) {
              const rIdx = inv.resultEventId ? eventIndex.get(inv.resultEventId) : undefined;
              if (rIdx !== undefined && rIdx > gEnd) gEnd = rIdx;
            }
            if (fromIdx <= gEnd && toIdx >= aIdx && (fromIdx > aIdx || toIdx < gEnd)) {
              throw new ToolGroupError(`Context fold ${fold.fromEventId}..${fold.toEventId} splits tool group for ${assistantId}`);
            }
          }
          foldCursor = toIdx + 1;
        }
      }
      const previousEpoch = (expectedCheckpoint?.payload as CheckpointEventPayload | undefined)?.epochNo ?? 0;
      if (!Number.isSafeInteger(payload.epochNo) || payload.epochNo !== previousEpoch + 1) {
        throw new StaleEpochError("Checkpoint epoch must advance by one");
      }
      if (branch.activeCheckpointEventId) {
        const current = this.require("events", branch.activeCheckpointEventId).payload as CheckpointEventPayload;
        const sameCut = current.coveredThroughEventId === coveredThroughEventId;
        // Same-cut replacements are opt-in, independent, nonempty views, never
        // incremental or legacy summaries. Fence them to the exact input head.
        const independentMajor = input.major === true && payload.view?.baseCheckpointEventId === null &&
          payload.view.folds.length > 0 && inputHeadEventId === branch.headEventId;
        if (sameCut ? !independentMajor : !this.isAncestor(current.coveredThroughEventId, coveredThroughEventId)) {
          throw new StaleEpochError("Checkpoint cut must advance");
        }
      }
      this.requireBoundary(branchId);
      const createdFacts: MemoryCardRecord[] = [];
      for (const fact of input.autoFacts ?? []) {
        if (fact.identityId !== identityId ||
            (fact.audienceId !== surfaceId && fact.audienceId !== canonicalAudienceId(this.require("surfaces", surfaceId)))) continue;
        // Only a newer owner statement can revise a live preference. Keep
        // tombstones and curated cards intact if compaction finishes late.
        const latest = this.rows("memory_cards",
          "identity_id = ? AND canonical_key = ? ORDER BY rowid DESC LIMIT 1", identityId, fact.canonicalKey)[0];
        if (latest && (latest.status !== "active" || latest.memoryTier !== "auto_fact" ||
            latest.evidenceKind !== "user_statement" || fact.evidenceKind !== "user_statement")) continue;
        const { card, changed } = this.upsertFact(fact);
        if (changed) createdFacts.push(card);
      }
      const checkpointEvent = this.append({
        identityId,
        surfaceId,
        branchId,
        kind: "checkpoint",
        payload: {
          ...payload,
          derivedFromCardIds: union(payload.derivedFromCardIds, createdFacts.map(card => card.id)),
        },
        audience: input.audience,
        secrecy: input.secrecy,
        evidenceKind: "model_inference",
      });
      const updated = this.db.prepare(
        "UPDATE branches SET active_checkpoint_event_id = ? WHERE id = ? AND active_checkpoint_event_id IS ?",
      ).run(checkpointEvent.id, branchId, branch.activeCheckpointEventId);
      if (!updated.changes) throw new StaleEpochError("Active checkpoint changed");
      return { branch: this.require("branches", branchId), checkpointEvent, createdFacts };
    });
  }

  enqueueInbox(input: EnqueueInboxInput) {
    return this.withImmediateTx(() => this.enqueue(input));
  }

  private enqueue(input: EnqueueInboxInput) {
    const { identityId, targetBranchId, deliveryKind, sourceEventId } = input;
    this.branchFor(identityId, targetBranchId);
    if (sourceEventId != null) {
      assertOwner(identityId, this.require("events", sourceEventId));
      const prior = this.rows(
        "inbox",
        "target_branch_id = ? AND delivery_kind = ? AND source_event_id = ?",
        targetBranchId,
        deliveryKind,
        sourceEventId,
      )[0];
      if (prior) return prior;
    } else if (input.idempotencyKey != null) {
      const prior = this.rows(
        "inbox",
        "identity_id = ? AND target_branch_id = ? AND idempotency_key = ?",
        identityId,
        targetBranchId,
        input.idempotencyKey,
      )[0];
      if (prior) return prior;
    }
    const id = newId("ib");
    this.insert("inbox", {
      id,
      identity_id: identityId,
      target_branch_id: targetBranchId,
      delivery_kind: deliveryKind,
      source_event_id: sourceEventId,
      payload_json: JSON.stringify(input.payload),
      secrecy_json: JSON.stringify(input.secrecy),
      idempotency_key: input.idempotencyKey,
      created_at: Date.now(),
    });
    return this.require("inbox", id);
  }

  listQueuedInbox(branchId: string) {
    return this.rows("inbox", "target_branch_id = ? AND status = 'queued' ORDER BY created_at, rowid", branchId);
  }

  cancelQueuedInboxByPrefix(targetBranchId: string, idempotencyPrefix: string): number {
    const result = this.db.prepare(
      "UPDATE inbox SET status = 'cancelled' WHERE target_branch_id = ? AND status = 'queued' AND idempotency_key IS NOT NULL AND substr(idempotency_key, 1, ?) = ?",
    ).run(targetBranchId, idempotencyPrefix.length, idempotencyPrefix);
    return Number(result.changes ?? 0);
  }

  drainInboxAtBoundary(branchId: string, kinds?: InboxDeliveryKind[]) {
    return this.withImmediateTx(() => {
      this.requireBoundary(branchId);
      const branch = this.require("branches", branchId);
      const surface = this.require("surfaces", branch.surfaceId);
      const items = this.listQueuedInbox(branchId).filter((item) => !kinds || kinds.includes(item.deliveryKind));
      const events = items.map((item) => this.deliver(item, branch, surface));
      return { deliveredItems: items.map((item) => this.require("inbox", item.id)), events };
    });
  }

  private deliver(item: InboxItemRecord, branch: BranchRecord, surface: SurfaceRecord) {
    assertOwner(branch.identityId, item);
    const { deliveryKind, payload } = item;
    const target = {
      identityId: branch.identityId,
      branchId: branch.id,
      surfaceId: surface.id,
      audience: surface.allowedScopes,
      secrecy: item.secrecy,
      sourceEventId: item.sourceEventId,
      idempotencyKey: item.idempotencyKey,
    };
    let event: EventRecord;
    if (
      deliveryKind === "fault_result" &&
      typeof payload.receiptId === "string" &&
      item.idempotencyKey === `receipt:${payload.receiptId}`
    ) {
      const receipt = assertOwner(branch.identityId, this.require("receipts", payload.receiptId));
      if (receipt.targetBranchId !== branch.id) throw new RequestConflictError("Receipt delivery target changed");
      event = this.append({
        ...target,
        kind: "receipt_note",
        payload: payload as unknown as ReceiptNotePayload,
        evidenceKind: "execution_receipt",
      });
      this.run("UPDATE receipts SET applied_event_id = ? WHERE id = ?", event.id, receipt.id);
    } else if (deliveryKind === "fault_result") {
      event = this.append({
        ...target,
        kind: "status",
        evidenceKind: "execution_receipt",
        payload: typeof payload.detail === "string" ? {
          status: String(payload.status ?? "fault_result"), detail: payload.detail,
        } : {
          branchId: branch.id,
          goal: branch.goal,
          status: String(payload.status ?? "fault_result"),
          note: String(payload.note ?? payload.text ?? JSON.stringify(payload)),
        },
      });
    } else {
      const text = String(payload.text ?? "");
      if (deliveryKind === "steer") {
        const sourceBranchId = typeof payload.sourceBranchId === "string" ? payload.sourceBranchId : undefined;
        event = this.append({
          ...target,
          kind: "steer",
          payload: { text, sourceBranchId },
          evidenceKind: "user_statement",
        });
      } else {
        const actorId = typeof payload.actorId === "string" ? payload.actorId : undefined;
        event = this.append({
          ...target,
          kind: "user",
          payload: { text, actorId },
          evidenceKind: "user_statement",
        });
      }
    }
    this.run("UPDATE inbox SET status = 'delivered', delivered_event_id = ? WHERE id = ?", event.id, item.id);
    return event;
  }

  createArtifact(input: CreateArtifactInput) {
    return this.withImmediateTx(() => {
      const { identityId, branchId, content } = input;
      this.branchFor(identityId, branchId);
      if (input.eventId != null) assertOwner(identityId, this.require("events", input.eventId));
      const { config } = this.require("identities", identityId);
      const id = input.id ?? newId("ar");
      const byteLength = Buffer.byteLength(content);
      const sha256 = sha256Hex(content);
      let blobPath: string | null = null;
      if (typeof content !== "string" || content.includes("\0") || byteLength > (config.artifactInlineMaxBytes ?? 65_536)) {
        const dir = resolve(this.blobDir ?? config.blobDir);
        mkdirSync(dir, { recursive: true });
        blobPath = join(dir, `${sha256}.blob`);
        const temporary = join(dir, `${newId("ar")}.tmp`);
        try {
          writeFileSync(temporary, content, { flag: "wx" });
          renameSync(temporary, blobPath);
        } finally {
          rmSync(temporary, { force: true });
        }
      }
      this.insert("artifacts", {
        id,
        identity_id: identityId,
        branch_id: branchId,
        event_id: input.eventId,
        kind: input.kind,
        path: input.path,
        inline_text: !blobPath && typeof content === "string" ? content : null,
        blob_path: blobPath,
        byte_length: byteLength,
        sha256,
        secrecy_json: JSON.stringify(input.secrecy),
        evidence_kind: input.evidenceKind,
        created_at: Date.now(),
      });
      return this.require("artifacts", id);
    });
  }

  readArtifactBytes(id: string) {
    const artifact = this.getArtifact(id);
    if (!artifact) return null;
    const bytes = artifact.blobPath ? readFileSync(artifact.blobPath)
      : artifact.inlineText === null ? null : Buffer.from(artifact.inlineText, "utf8");
    if (bytes && sha256Hex(bytes) !== artifact.sha256) throw new Error("Artifact hash mismatch: " + id);
    return bytes;
  }

  readArtifactContent(id: string) {
    return this.readArtifactBytes(id)?.toString("utf8") ?? null;
  }

  createProposal(input: CreateProposalInput) {
    return this.withImmediateTx(() => {
      const { identityId, surfaceId, branchId, sourceHeadEventId, items } = input;
      this.branchFor(identityId, branchId, surfaceId);
      assertOwner(identityId, this.require("events", sourceHeadEventId));
      if (new Set(items.map((item) => item.itemId)).size !== items.length) {
        throw new RequestConflictError("Duplicate proposal item ID");
      }
      if (items.some(item => item.decision === "applying" || "joinIntent" in item)) {
        throw new RequestConflictError("Only a join can prepare a patch");
      }
      if (this.listProposals(identityId, { branchId, status: "open" }).some(pendingJoin)) {
        throw new RequestConflictError("Cannot supersede a proposal while applying patches");
      }
      for (const item of items) {
        this.checkRefs(identityId, [...item.evidenceRefs, ...(item.cardDraft?.derivedFrom ?? [])]);
        const artifactId = item.patchDraft?.stagedArtifactId;
        if (artifactId) this.checkRefs(identityId, [artifactId]);
        const cardId = item.cardDraft?.supersedesCardId;
        if (cardId) assertOwner(identityId, this.require("memory_cards", cardId));
      }
      const prior = this.db
        .prepare("SELECT MAX(revision) AS revision FROM proposals WHERE branch_id = ?")
        .get(branchId);
      this.run("UPDATE proposals SET status = 'superseded' WHERE branch_id = ? AND status = 'open'", branchId);
      const id = newId("pr");
      this.insert("proposals", {
        id,
        identity_id: identityId,
        surface_id: surfaceId,
        branch_id: branchId,
        revision: Number(prior?.revision ?? 0) + 1,
        source_head_event_id: sourceHeadEventId,
        policy_version: input.policyVersion,
        summary: input.summary,
        items_json: JSON.stringify(items),
        secrecy_json: JSON.stringify(input.secrecy),
        created_at: Date.now(),
      });
      return this.require("proposals", id);
    });
  }

  listProposals(identityId: string, filter: Parameters<IthacaStore["listProposals"]>[1] = {}) {
    return this.rows(
      "proposals",
      `identity_id = ? AND (? IS NULL OR surface_id = ?) AND
      (? IS NULL OR status = ?) AND (? IS NULL OR branch_id = ?) ORDER BY rowid`,
      identityId,
      filter.surfaceId,
      filter.surfaceId,
      filter.status,
      filter.status,
      filter.branchId,
      filter.branchId,
    );
  }

  getReceiptByRequestId(requestId: string) {
    return this.rows("receipts", "request_id = ?", requestId)[0] ?? null;
  }

  joinProposal(request: JoinRequest, options: JoinOptions = {}) {
    const { requestId, proposalId, selections, expectedHeadVersion, targetBranchId } = request;
    const fingerprint = requestFingerprint({ proposalId, selections, expectedHeadVersion, targetBranchId });
    const owner = newOwner();
    const prepared = this.withImmediateTx(() => {
      const previous = this.getReceiptByRequestId(requestId);
      if (previous) {
        if (previous.requestFingerprint !== fingerprint) {
          throw new RequestConflictError(`Request ${requestId} was already used with different selections or target`);
        }
        return { receipt: previous, proposal: this.require("proposals", proposalId), replay: true };
      }
      const proposal = this.require("proposals", proposalId);
      const targetId = targetBranchId ?? this.require("surfaces", proposal.surfaceId).foregroundBranchId;
      const policyVersion = this.require("identities", proposal.identityId).policyVersion;
      const pending = pendingJoin(proposal);
      if (pending) {
        if (pending.requestId !== requestId || pending.fingerprint !== fingerprint || ownerAlive(pending.owner)) {
          throw new RequestConflictError("Proposal already has a join in progress");
        }
        pending.owner = owner;
        this.saveJoin(proposal);
        const canRetry = pending.targetBranchId === targetId && pending.policyVersion === policyVersion &&
          (!("workspaceKey" in options) || pending.targetWorkspaceRoot === (options.workspaceKey ?? null));
        return { proposal, intent: pending, retry: true, canRetry };
      }
      // Reserve request IDs across proposals until the final receipt exists.
      const reserved = this.db.prepare(`
        SELECT 1 FROM proposals, json_each(items_json) item
        WHERE status = 'open' AND json_extract(item.value, '$.joinIntent.requestId') = ? LIMIT 1
      `).get(requestId);
      if (reserved) throw new RequestConflictError(`Request ${requestId} is already in progress`);
      if (!targetId) throw new RequestConflictError("Missing foreground branch");
      const target = this.branchFor(proposal.identityId, targetId);
      if (expectedHeadVersion !== undefined && target.headVersion !== expectedHeadVersion) {
        throw new RequestConflictError("Join target head changed");
      }
      if (proposal.status === "superseded" || proposal.status === "withdrawn") {
        throw new RequestConflictError(`Proposal is ${proposal.status}`);
      }
      const intent: JoinIntent = {
        automatic: options.automatic,
        keepConflictsPending: options.keepConflictsPending,
        requestId, fingerprint, owner, receiptId: newId("rc"), targetBranchId: targetId,
        targetWorkspaceRoot: "workspaceKey" in options ? options.workspaceKey ?? null :
          target.workspaceRef ? resolve(target.workspaceRef) : null,
        policyVersion, selections, decisions: [],
      };
      this.prepareItems(proposal, intent, options);
      const firstPatch: StoredItem | undefined = proposal.items.find(item => item.decision === "applying");
      if (!firstPatch) return this.finishJoin(proposal, intent, new Map());
      firstPatch.joinIntent = intent;
      this.saveJoin(proposal);
      return { proposal, intent, retry: false, canRetry: true };
    });
    if (prepared.receipt) return prepared;

    // No SQLite transaction spans patch application. A failed Tx2
    // leaves the entire intent available to retry, including committed card IDs.
    localOwners.add(owner);
    try {
      const { proposal, intent, retry } = prepared;
      const results = this.applyPatches(proposal, intent, retry, prepared.canRetry ? options.patchApplicator : undefined);
      return this.withImmediateTx(() => {
        const current = this.require("proposals", proposalId);
        const saved = pendingJoin(current);
        if (saved?.owner !== owner) throw new RequestConflictError("Join ownership changed");
        return this.finishJoin(current, saved, results);
      });
    } finally {
      localOwners.delete(owner);
    }
  }

  private saveJoin(proposal: ProposalRecord) {
    this.run("UPDATE proposals SET items_json = ? WHERE id = ?", JSON.stringify(proposal.items), proposal.id);
  }

  private prepareItems(proposal: ProposalRecord, intent: JoinIntent, options: JoinOptions) {
    const selected = new Set<string>();
    for (const selection of intent.selections) {
      const item = proposal.items.find(row => row.itemId === selection.itemId);
      if (!item || selected.has(selection.itemId)) {
        throw new RequestConflictError(`Unknown or duplicate proposal item ${selection.itemId}`);
      }
      selected.add(item.itemId);
      const decision: ReceiptItemOutcome = {
        itemId: item.itemId, requestedAction: selection.action, outcome: "already_adopted",
      };
      intent.decisions.push(decision);
      if (item.decision !== "pending") continue;
      if (selection.action === "reject") {
        item.decision = decision.outcome = "rejected";
        continue;
      }
      if (item.kind === "patch") {
        if (!item.patchDraft || !options.patchApplicator) {
          decision.outcome = "error";
          item.errorText = decision.errorText = item.patchDraft ? "No patch applicator provided" : "Missing patch draft";
        } else {
          item.decision = "applying";
        }
        continue;
      }
      if (item.kind === "memory_card") {
        const draft = item.cardDraft;
        if (!draft) throw new RequestConflictError("Missing card draft");
        const evidenceKind = selection.endorseAsUserConfirmation ? "user_confirmation" : item.evidenceKind;
        options.validatePersonalEvidence?.({ ...item, evidenceKind }, proposal);
        // Claim the lineage now. The nullable receipt FK is linked in Tx2.
        const card = this.insertCard({
          ...draft,
          workspaceKey: draft.scope === "project" || draft.scope === "working"
            ? options.workspaceKey ?? draft.workspaceKey : undefined,
          memoryTier: "explicit",
          canonicalKey: null,
          identityId: proposal.identityId,
          lineageId: draft.lineageId ?? undefined,
          status: "active",
          evidenceKind,
          evidenceRefs: item.evidenceRefs,
          secrecy: selection.declassifyTo ?? union(proposal.secrecy, item.scopeTags),
          originProposalId: proposal.id,
        });
        decision.createdCardId = card.id;
      }
      item.decision = decision.outcome = "accepted";
    }
  }

  private applyPatches(proposal: ProposalRecord, intent: JoinIntent, retry: boolean, applicator?: PatchApplicator) {
    const results = new Map<string, PatchResult>();
    for (const selection of intent.selections) {
      const item = proposal.items.find(row => row.itemId === selection.itemId)!;
      if (item.decision !== "applying") continue;
      const patch = item.patchDraft!;
      try {
        const observed = retry && intent.targetWorkspaceRoot
          ? this.inspectPatch(intent.targetWorkspaceRoot, patch)
          : undefined;
        const result = observed ?? applicator?.applyPatch(patch, item) ?? {
          outcome: "error", errorText: "Interrupted before patch application, retry required",
        };
        results.set(item.itemId, result);
      } catch (error) {
        results.set(item.itemId, { outcome: "error", errorText: error instanceof Error ? error.message : String(error) });
      }
    }
    return results;
  }

  private inspectPatch(rootDir: string, patch: ProposalPatchDraft): PatchResult | undefined {
    const workspace = createWorkspaceView({ mode: "direct", rootDir });
    const { hash, satisfied, conflict } = workspace.inspectPatch(patch);
    const hashes = { beforeSha256: hash, afterSha256: hash };
    if (satisfied) return { ...hashes, outcome: "already_satisfied" };
    if (!conflict) return undefined;
    return { ...hashes, outcome: "conflict", errorText: "File changed on disk since baseline" };
  }

  private reconcileJoins(identityId: string) {
    for (const proposal of this.listProposals(identityId, { status: "open" })) {
      const intent = pendingJoin(proposal);
      if (!intent || ownerAlive(intent.owner)) continue;
      const results = this.applyPatches(proposal, intent, true);
      this.withImmediateTx(() => {
        const current = this.require("proposals", proposal.id);
        if (pendingJoin(current)?.owner !== intent.owner) return;
        // With no committed decisions or observed disk changes, release the
        // request ID too. A caller can safely repeat the original request.
        if (intent.decisions.every(decision => results.get(decision.itemId)?.outcome === "error")) {
          for (const item of current.items as StoredItem[]) {
            if (item.decision === "applying") item.decision = "pending";
            delete item.joinIntent;
          }
          this.saveJoin(current);
          return;
        }
        this.finishJoin(current, intent, results);
      });
    }
  }

  private finishJoin(proposal: ProposalRecord, intent: JoinIntent, results: Map<string, PatchResult>) {
    const { receiptId, requestId, fingerprint, targetBranchId, decisions, selections } = intent;
    const { identityId, id: proposalId } = proposal;
    const target = this.branchFor(identityId, targetBranchId);
    const summaries: string[] = [];
    const acceptedCardIds: string[] = [];
    const appliedPatchPaths: string[] = [];
    const resolved: ProposalPatchDraft[] = [];
    const scopes = new Set<string>();
    for (const [index, decision] of decisions.entries()) {
      const selection = selections[index]!;
      const item: StoredItem = proposal.items.find(row => row.itemId === decision.itemId)!;
      delete item.joinIntent;
      const result = results.get(item.itemId);
      if (result) {
        Object.assign(decision, result);
        item.errorText = result.errorText ?? null;
        item.decision = result.outcome === "error" ||
          ((intent.automatic || intent.keepConflictsPending) && result.outcome === "conflict")
          ? "pending" : result.outcome;
      }
      const adopted = decision.outcome === "accepted" || decision.outcome === "already_satisfied";
      if (item.kind === "patch" && item.patchDraft && (adopted || decision.outcome === "rejected")) {
        resolved.push(item.patchDraft);
      }
      if (!adopted) continue;
      if (item.kind === "patch") appliedPatchPaths.push(item.patchDraft!.relativePath);
      else if (decision.createdCardId) acceptedCardIds.push(decision.createdCardId);
      else summaries.push(selection.editedSummary ?? item.summary);
      item.adoptedReceiptId = receiptId;
      for (const scope of selection.declassifyTo ?? union(proposal.secrecy, item.scopeTags)) scopes.add(scope);
    }
    this.insert("receipts", {
      id: receiptId,
      identity_id: identityId,
      surface_id: target.surfaceId,
      request_id: requestId,
      request_fingerprint: fingerprint,
      proposal_id: proposalId,
      proposal_revision: proposal.revision,
      target_branch_id: targetBranchId,
      decisions_json: JSON.stringify(decisions),
      created_at: Date.now(),
    });
    for (const id of acceptedCardIds) {
      this.run("UPDATE memory_cards SET origin_receipt_id = ? WHERE id = ?", receiptId, id);
    }
    if (resolved.length) this.resolveOverlay(proposal, targetBranchId, resolved, appliedPatchPaths);
    const status = proposal.items.some(item => item.decision === "pending") ? "open" : "resolved";
    this.run(
      "UPDATE proposals SET items_json = ?, status = ? WHERE id = ?",
      JSON.stringify(proposal.items), status, proposalId,
    );
    let receiptEventId: string | undefined;
    if (summaries.length || acceptedCardIds.length || appliedPatchPaths.length) {
      const note: ReceiptNotePayload = {
        receiptId, proposalId, sourceBranchId: proposal.branchId,
        acceptedSummary: summaries.length ? summaries.join("\n") : null,
        acceptedCardIds, appliedPatchPaths,
        rejectedCount: decisions.filter(decision => decision.outcome === "rejected").length,
      };
      if (this.listOpenToolInvocations(targetBranchId).length) {
        this.enqueue({
          identityId, targetBranchId, deliveryKind: "fault_result", payload: { ...note },
          secrecy: [...scopes], idempotencyKey: `receipt:${receiptId}`,
        });
      } else {
        const event = this.append({
          identityId, surfaceId: target.surfaceId, branchId: targetBranchId, kind: "receipt_note",
          payload: note, secrecy: [...scopes], audience: this.require("surfaces", target.surfaceId).allowedScopes,
          evidenceKind: "execution_receipt",
        });
        receiptEventId = event.id;
        this.run("UPDATE receipts SET applied_event_id = ? WHERE id = ?", event.id, receiptId);
      }
    }
    // Index accepted work as a scoped receipt, never as a user preference.
    // This also runs on recovery, in the same transaction as the receipt.
    const workspaceKey = intent.targetWorkspaceRoot;
    const source = this.branchFor(identityId, proposal.branchId);
    if (source.role === "work" && workspaceKey && appliedPatchPaths.length > 0) {
      const body = [...summaries, ...appliedPatchPaths].join(" · ").replace(/\s+/g, " ").trim();
      if (body && !forbiddenMemoryDomain(body) && !/用户偏好|user prefers|user preference/i.test(body)) {
        this.upsertFact({
          identityId, audienceId: canonicalAudienceId(this.require("surfaces", target.surfaceId)), scope: "project", workspaceKey,
          canonicalKey: canonicalJson([target.surfaceId, workspaceKey, "receipt", receiptId]),
          title: "Accepted work · " + body.slice(0, 56).toWellFormed(),
          body: body.slice(0, 240).toWellFormed(), cues: appliedPatchPaths, secrecy: [...scopes],
          evidenceKind: "execution_receipt", evidenceRefs: [receiptEventId ?? receiptId],
          originProposalId: proposalId, originReceiptId: receiptId,
        });
      }
    }
    return {
      receipt: this.require("receipts", receiptId),
      proposal: this.require("proposals", proposalId),
      replay: false,
    };
  }

  private resolveOverlay(proposal: ProposalRecord, targetId: string, patches: ProposalPatchDraft[], appliedPaths: string[]) {
    const source = this.branchFor(proposal.identityId, proposal.branchId);
    for (const id of new Set([source.id, source.parentBranchId, targetId])) {
      if (!id) continue;
      const branch = id === source.id ? source : this.branchFor(proposal.identityId, id);
      const inherited = id === source.id || id === source.parentBranchId;
      if (removeResolvedPatches(branch.overlay, inherited ? patches : [], appliedPaths)) {
        this.run("UPDATE branches SET overlay_json = ?, updated_at = ? WHERE id = ?",
          JSON.stringify(branch.overlay), Date.now(), branch.id);
      }
    }
  }

  createMemoryCard(input: CreateMemoryCardInput) {
    return this.withImmediateTx(() => this.insertCard(input));
  }

  upsertAutoFactCard(input: AutoFactInput) {
    return this.withImmediateTx(() => this.upsertFact(input));
  }

  private cardWorkspaceKey(input: CreateMemoryCardInput | AutoFactInput) {
    let key = input.workspaceKey;
    if (key === undefined && (input.scope === "project" || input.scope === "working")) {
      const surface = this.getSurface(input.audienceId);
      if (surface?.identityId === input.identityId) key = surface.workspaceRoot;
    }
    return key ? resolve(key) : null;
  }

  private upsertFact(input: AutoFactInput) {
    if (input.scope === "personal" && isPrivateAudience(input.audienceId)) {
      input = { ...input, audienceId: "audience:private" };
    }
    const { identityId, canonicalKey } = input;
    const workspaceKey = this.cardWorkspaceKey(input);
    if (!canonicalKey.trim()) throw new RequestConflictError("Missing canonical key");
    const active = this.rows("memory_cards",
      "identity_id = ? AND canonical_key = ? AND status = 'active'", identityId, canonicalKey)[0];
    const previous = input.supersedesCardId
      ? assertOwner(identityId, this.require("memory_cards", input.supersedesCardId)) : active;
    const sameAudience = previous && (previous.audienceId.replace(/^audience:/, "") === input.audienceId.replace(/^audience:/, "") ||
      (input.audienceId === "audience:private" && isPrivateAudience(previous.audienceId)));
    if (previous && (previous.status !== "active" || previous.memoryTier !== "auto_fact" || !sameAudience ||
        previous.workspaceKey !== workspaceKey ||
        (active && active.id !== previous.id))) {
      throw new RequestConflictError("Invalid auto-fact supersession");
    }
    if (previous && previous.body === input.body && previous.title === input.title &&
        previous.canonicalKey === canonicalKey && previous.expiresAt === (input.expiresAt ?? null) &&
        canonicalJson(previous.secrecy) === canonicalJson(input.secrecy) &&
        canonicalJson(previous.validUnder) === canonicalJson(input.validUnder ?? {}) &&
        canonicalJson(previous.cues) === canonicalJson(boundedCues(input.cues)) &&
        canonicalJson(previous.tags) === canonicalJson(input.tags ?? [])) {
      return { card: previous, changed: false };
    }
    // Compare evidence inside the write transaction, including late callbacks
    // that arrive after a newer decision or a retraction.
    if (previous || input.evidenceKind === "user_statement") {
      const [rootId] = input.evidenceRefs;
      if (!rootId) throw new RequestConflictError("Missing auto-fact evidence event");
      const root = assertOwner(identityId, this.require("events", rootId));
      const latest = previous ?? this.rows("memory_cards",
        "identity_id = ? AND canonical_key = ? ORDER BY rowid DESC LIMIT 1", identityId, canonicalKey)[0];
      if (latest) {
        const prior = latest.evidenceRefs[0] && this.getEvent(latest.evidenceRefs[0]);
        if (!prior || prior.seq >= root.seq || latest.evidenceKind !== input.evidenceKind ||
            !sharesAutoFactTopic(latest, input)) return { card: latest, changed: false };
      }
    }
    const card = this.insertCard({
      ...input, supersedesCardId: previous?.id, status: "active", memoryTier: "auto_fact", pinned: false,
    });
    return { card, changed: true };
  }

  retractMemoryCard(identityId: string, cardId: string) {
    return this.withImmediateTx(() => {
      const card = assertOwner(identityId, this.require("memory_cards", cardId));
      if (card.status !== "active") return null;
      this.run("UPDATE memory_cards SET status = 'revoked' WHERE id = ?", cardId);
      return this.require("memory_cards", cardId);
    });
  }

  private insertCard(input: CreateMemoryCardInput) {
    const { identityId, supersedesCardId, originProposalId, originReceiptId } = input;
    if (originProposalId) assertOwner(identityId, this.require("proposals", originProposalId));
    if (originReceiptId) assertOwner(identityId, this.require("receipts", originReceiptId));
    this.checkRefs(identityId, [...input.evidenceRefs, ...(input.derivedFrom ?? [])]);
    const previous = supersedesCardId
      ? assertOwner(identityId, this.require("memory_cards", supersedesCardId))
      : null;
    const lineageId = previous?.lineageId ?? input.lineageId ?? newId("ln");
    if (previous) {
      const latest = this.db
        .prepare("SELECT MAX(version_no) AS max_ver FROM memory_cards WHERE lineage_id = ?")
        .get(lineageId);
      if (Number(latest?.max_ver ?? 0) !== previous.versionNo) {
        throw new RequestConflictError(`Card ${previous.id} is already superseded in lineage ${lineageId}`);
      }
      if (input.status === "active") {
        this.run("UPDATE memory_cards SET status = 'superseded' WHERE id = ?", previous.id);
      }
    } else if (input.lineageId) {
      const existing = this.rows("memory_cards", "lineage_id = ? LIMIT 1", lineageId)[0];
      if (existing) assertOwner(identityId, existing);
    }
    if (input.status === "active") {
      const activeInLineage = this.rows(
        "memory_cards",
        "identity_id = ? AND lineage_id = ? AND status = 'active' LIMIT 1",
        identityId,
        lineageId,
      )[0];
      if (activeInLineage) {
        throw new RequestConflictError(`Lineage ${lineageId} already has active card ${activeInLineage.id}`);
      }
    }
    const id = input.id ?? newId("mc");
    this.insert("memory_cards", {
      id,
      identity_id: identityId,
      lineage_id: lineageId,
      version_no: (previous?.versionNo ?? 0) + 1,
      supersedes_card_id: supersedesCardId,
      scope: input.scope,
      audience_id: input.audienceId,
      title: input.title,
      body: input.body,
      pinned: input.pinned ?? false,
      memory_tier: input.memoryTier ?? "explicit",
      canonical_key: input.canonicalKey,
      workspace_key: this.cardWorkspaceKey(input),
      cues_json: JSON.stringify(boundedCues(input.cues)),
      expires_at: input.expiresAt,
      status: input.status,
      evidence_kind: input.evidenceKind,
      evidence_refs_json: JSON.stringify(input.evidenceRefs),
      derived_from_json: JSON.stringify(input.derivedFrom ?? []),
      valid_under_json: JSON.stringify(input.validUnder ?? {}),
      tags_json: JSON.stringify(input.tags ?? []),
      secrecy_json: JSON.stringify(input.secrecy),
      origin_proposal_id: originProposalId,
      origin_receipt_id: originReceiptId,
      created_at: Date.now(),
    });
    return this.require("memory_cards", id);
  }

  listMemoryCards(identityId: string, filter: Parameters<IthacaStore["listMemoryCards"]>[1] = {}) {
    const cards = this.rows(
      "memory_cards",
      "identity_id = ? AND (? IS NULL OR scope = ?) ORDER BY rowid",
      identityId,
      filter.scope,
      filter.scope,
    );
    return filter.status ? cards.filter((card) => filter.status?.includes(card.status)) : cards;
  }

  markCardStatus(cardId: string, status: MemoryCardRecord["status"]) {
    return this.withImmediateTx(() => {
      const card = this.require("memory_cards", cardId);
      if (status === "active") {
        const conflict = this.rows(
          "memory_cards",
          "identity_id = ? AND lineage_id = ? AND status = 'active' AND id <> ? LIMIT 1",
          card.identityId,
          card.lineageId,
          cardId,
        )[0];
        if (conflict) {
          throw new RequestConflictError(`Lineage ${card.lineageId} already has active card ${conflict.id}`);
        }
      }
      this.run("UPDATE memory_cards SET status = ? WHERE id = ?", status, cardId);
      return this.require("memory_cards", cardId);
    });
  }

  reserveBudget(branchId: string, estimatedTokens: number, housekeeping = false) {
    this.withImmediateTx(() => {
      this.validateUsage(estimatedTokens);
      this.adjustBudget(this.require("branches", branchId), estimatedTokens, undefined, housekeeping);
    });
  }

  settleBudget(branchId: string, reservedTokens: number, actual: BudgetUsage) {
    this.withImmediateTx(() => {
      this.validateUsage(reservedTokens);
      for (const key of Object.keys(emptyUsage) as (keyof BudgetUsage)[]) this.validateUsage(actual[key]);
      const branch = this.require("branches", branchId);
      const release = Math.min(reservedTokens, this.ownReservedTokens(branch));
      this.adjustBudget(branch, -release, actual);
    });
  }

  private validateUsage(amount: number) {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new BudgetExceededError("Invalid budget amount");
  }

  private adjustBudget(branch: BranchRecord, delta: number, actual?: BudgetUsage, housekeeping = false) {
    const chain: (BranchRecord | IdentityRecord)[] = [branch];
    let parentId = branch.parentBranchId;
    while (parentId) {
      const parent = this.branchFor(branch.identityId, parentId);
      chain.push(parent);
      parentId = parent.parentBranchId;
    }
    chain.push(this.require("identities", branch.identityId));
    const now = Date.now();
    for (const row of chain) {
      const { budgetLimit: limit, budgetUsed: used, budgetReservedTokens: reserved } = row;
      if (
        !actual &&
        (used.inputTokens + used.outputTokens + reserved + delta > limit.maxTokens ||
          (!housekeeping && used.turns >= limit.maxTurns) ||
          (limit.deadlineAt != null && limit.deadlineAt <= now))
      ) {
        throw new BudgetExceededError(`Budget exceeded for ${row.id}`);
      }
      if (actual) {
        for (const key of Object.keys(emptyUsage) as (keyof BudgetUsage)[]) used[key] += actual[key];
      }
      const table = "identityId" in row ? "branches" : "identities";
      this.run(
        `UPDATE ${table} SET budget_reserved_tokens = ?, budget_used_json = ?, updated_at = ? WHERE id = ?`,
        Math.max(0, reserved + delta),
        JSON.stringify(used),
        now,
        row.id,
      );
    }
  }

  private branchCards(branch: BranchRecord, cards: MemoryCardRecord[]) {
    if (branch.role !== "work" || !branch.originAnchorId) return cards;
    const anchor = assertOwner(branch.identityId, this.require("anchors", branch.originAnchorId));
    const frozen = new Set(anchor.activeCardIds);
    return cards.filter(card => card.memoryTier === "auto_fact" || (card.status === "active" && frozen.has(card.id)));
  }

  getBranchProjectionInput(
    branchId: string,
    options: Parameters<IthacaStore["getBranchProjectionInput"]>[1],
  ): BranchProjectionInput {
    this.db.exec("BEGIN");
    return this.finishTx(() => {
      const branch = this.require("branches", branchId);
      const identity = this.require("identities", branch.identityId);
      const surface = assertOwner(identity.id, this.require("surfaces", branch.surfaceId));
      const ancestryEvents = branch.headEventId
        ? this.getAncestry(branch.headEventId).map(event => eventForSurface(surface, event)) : [];
      const allCards = this.listMemoryCards(identity.id);
      const cards = this.branchCards(branch, allCards.filter(card => card.status === "active" || card.status === "stale"));
      const active = new Set(cards.filter(card => card.status === "active").map(card => card.id));
      const removed = allCards.filter(card => card.status === "revoked" || card.status === "superseded");
      // Only redact the projection snapshot. The immutable event remains an audit record.
      for (const { kind, payload } of ancestryEvents) {
        if (kind !== "fork_context" || !("injectedCardIds" in payload)) continue;
        payload.injectedCardIds = payload.injectedCardIds.filter(id => active.has(id));
        payload.injectedCardSnippets = payload.injectedCardSnippets.filter(card => active.has(card.cardId));
        payload.staleWarnings = payload.staleWarnings.filter(warning =>
          !removed.some(card => warning.startsWith(`Stale card ${card.id} (`)),
        );
      }
      const assistantIds = ancestryEvents.filter((event) => event.kind === "assistant").map((event) => event.id);
      const activeBackgroundBranches = this.rows(
        "branches",
        `surface_id = ? AND identity_id = ? AND id <> ?
        AND role = 'work' AND lifecycle_status = 'active' AND run_status IN ('running','suspended') ORDER BY rowid`,
        surface.id,
        identity.id,
        branchId,
      );
      return {
        ...options,
        nowMs: Date.now(),
        removedCardIds: removed.map(card => card.id),
        removedCards: removed,
        identity,
        surface,
        branch,
        ancestryEvents,
        activeCheckpoint: branch.activeCheckpointEventId
          ? this.require("events", branch.activeCheckpointEventId)
          : null,
        toolInvocationsByAssistantEvent: this.getToolInvocationsForEvents(assistantIds),
        cards,
        activeBackgroundBranches: activeBackgroundBranches.map((work) => ({
          branchId: work.id,
          secrecy: branchSecrecy(work),
          goal: work.goal,
          runStatus: work.runStatus,
          startedAt: work.createdAt,
        })),
      };
    });
  }
}
