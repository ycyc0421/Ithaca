import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { JsonObject } from "@earendil-works/pi-ai";
import { ensureIthacaHome, loadIthacaConfig, resolveIthacaPaths } from "../src/config/index.ts";
import { estimateTokens } from "../src/contracts/ids.ts";
import type { Capability, ForkContextPayload, ShellSessionAuthSnapshot } from "../src/contracts/types.ts";
import { createPolicyEngine } from "../src/policy/index.ts";
import { hasStaleShellAccess, intersectCapability, isIsolatedWorktree } from "../src/policy/capabilities.ts";
import { createProjector } from "../src/projector/index.ts";
import { openSqliteStore } from "../src/store/index.ts";
import { SCHEMA_DDL } from "../src/store/schema.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "ithaca-v24-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveIthacaPaths({ workspaceRoot: root, env: { ITHACA_HOME: join(root, "home") } });
  ensureIthacaHome(paths);
  const config = loadIthacaConfig({ paths, env: {} });
  const store = openSqliteStore(paths.dbPath);
  cleanup.push(() => store.close());
  const boot = store.bootstrapIdentity({
    name: "Foundation", systemPrompt: config.systemPrompt, workspaceRoot: root,
    config: { ...config.identityConfigBase, defaultModel: { provider: "test", modelId: "fixture" } },
    defaultCapabilities: config.defaultCapabilities, budgetLimit: config.budgetLimit,
  });
  return { root, paths, config, store, ...boot };
}

const forkContext: ForkContextPayload = {
  goal: "Complete the task", injectedCardIds: [], injectedCardSnippets: [], staleWarnings: [],
};

test("v1 branch migration preserves rows, indexes and foreign keys and accepts git_worktree on reopen", () => {
  const { paths, store, identity, mainBranch, privateSurface } = setup();
  const original = store.appendEvent({
    identityId: identity.id, branchId: mainBranch.id, surfaceId: privateSurface.id,
    kind: "user", payload: { text: "Original task" }, secrecy: [], audience: privateSurface.allowedScopes,
    evidenceKind: "user_statement",
  });
  const anchor = store.createAnchor(mainBranch.id);
  const beforeMigration = store.getBranch(mainBranch.id);
  store.close();
  cleanup.pop();
  const db = new DatabaseSync(paths.dbPath);
  db.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON; BEGIN IMMEDIATE;");
  const branchDdl = SCHEMA_DDL.match(/CREATE TABLE IF NOT EXISTS branches \([\s\S]*?\) STRICT;/)![0]
    .replace("branches (", "branches_legacy (").replace("'worktree_copy', 'git_worktree'", "'worktree_copy'");
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'branches' AND type = 'index' AND sql IS NOT NULL").all();
  db.exec(branchDdl);
  db.exec("INSERT INTO branches_legacy SELECT * FROM branches; DROP TABLE branches; ALTER TABLE branches_legacy RENAME TO branches;");
  for (const index of indexes) db.exec(String(index.sql));
  db.exec("CREATE INDEX custom_branch_goal ON branches(goal); COMMIT;");
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  db.close();
  const migrated = openSqliteStore(paths.dbPath);
  cleanup.push(() => migrated.close());
  assert.deepEqual(migrated.getBranch(mainBranch.id), beforeMigration);
  assert.equal(migrated.getAnchor(anchor.id)?.eventId, original.id);
  assert.deepEqual(migrated.getAncestry(original.id).map(event => event.id), [original.id]);
  const child = migrated.forkFromAnchor({
    identityId: identity.id, surfaceId: privateSurface.id, anchorId: anchor.id, role: "work",
    goal: "Isolated work", capabilities: mainBranch.capabilities, workspaceMode: "git_worktree",
    secrecyCeiling: mainBranch.secrecyCeiling, taint: [], budgetLimit: mainBranch.budgetLimit, forkContext,
  });
  assert.equal(child.workspaceMode, "git_worktree");
  const inspect = new DatabaseSync(paths.dbPath);
  try {
    assert.equal(inspect.prepare("PRAGMA foreign_key_check").all().length, 0);
    assert.ok(inspect.prepare("SELECT 1 FROM sqlite_master WHERE name = 'custom_branch_goal'").get());
    assert.ok(inspect.prepare("SELECT sql FROM sqlite_master WHERE name = 'events'").get()?.sql?.toString().includes("REFERENCES branches(id)"));
    assert.throws(() => inspect.exec("UPDATE branches SET workspace_mode = 'unknown'"));
  } finally {
    inspect.close();
  }
  const reopened = openSqliteStore(paths.dbPath);
  try {
    assert.equal(reopened.getBranch(child.id)?.workspaceMode, "git_worktree");
  } finally {
    reopened.close();
  }
});

test("fresh context severs inherited event history and checkpoint while preserving overlay, taint and clearance", () => {
  const { store, identity, mainBranch, privateSurface } = setup();
  const event = store.appendEvent({
    identityId: identity.id, branchId: mainBranch.id, surfaceId: privateSurface.id,
    kind: "user", payload: { text: "Original task" }, secrecy: ["audience:private"],
    audience: privateSurface.allowedScopes, evidenceKind: "user_statement",
  });
  const checkpoint = store.commitCheckpoint({
    branchId: mainBranch.id, expectedPolicyVersion: identity.policyVersion,
    payload: {
      epochNo: 1, inputHeadEventId: event.id, coveredThroughEventId: event.id, summary: "Prior summary",
      rescuedConstraints: [], openQuestions: [], derivedFromEventIds: [event.id], derivedFromCardIds: [],
      taintCeiling: ["audience:private"], policyVersion: identity.policyVersion,
    }, secrecy: ["audience:private"], audience: privateSurface.allowedScopes,
  }).checkpointEvent;
  const overlay = { "new.txt": {
    baseSha256: null, baseArtifactId: null, stagedArtifactId: null, stagedSha256: null, deleted: true,
  } };
  store.updateBranchOverlay(mainBranch.id, overlay);
  store.updateBranchTaint(mainBranch.id, ["audience:private"]);
  const anchor = store.createAnchor(mainBranch.id);
  assert.equal(anchor.checkpointEventId, checkpoint.id);
  for (const declassifiedStart of [undefined, false]) {
    const fresh = store.forkFromAnchor({
      identityId: identity.id, surfaceId: privateSurface.id, anchorId: anchor.id, role: "work",
      goal: "Fresh work", capabilities: mainBranch.capabilities, workspaceMode: "virtual_overlay",
      secrecyCeiling: [...mainBranch.secrecyCeiling, "ungranted"], taint: ["public"],
      budgetLimit: mainBranch.budgetLimit, contextMode: "fresh", declassifiedStart,
      forkContext: { ...forkContext, contextMode: "fresh" },
    });
    assert.equal(fresh.activeCheckpointEventId, null);
    assert.deepEqual(fresh.overlay, overlay);
    assert.deepEqual(fresh.taint, ["audience:private", "public"]);
    assert.deepEqual(fresh.secrecyCeiling, mainBranch.secrecyCeiling);
    const history = store.getAncestry(fresh.headEventId!);
    assert.deepEqual(history.map(event => event.kind), ["fork_context"]);
    assert.equal(history[0]?.parentEventId, null);
    assert.deepEqual(history[0]?.secrecy, fresh.taint);
  }
});

test("shell continuation authorization binds owner, surface, branch, generation and command with strict XOR", () => {
  const { identity, mainBranch, privateSurface: surface } = setup();
  const policy = createPolicyEngine();
  const branch = { ...mainBranch, workspaceMode: "git_worktree" as const };
  const shellSession: ShellSessionAuthSnapshot = {
    sessionId: "session", identityId: identity.id, surfaceId: surface.id, branchId: branch.id,
    executionGeneration: branch.executionGeneration, command: "pwd", stdinMode: "closed",
  };
  const authorize = (args: JsonObject, session = shellSession, toolName = "bash", current = identity) =>
    policy.authorizeToolCall({ identity: current, branch, surface, toolName, arguments: args, shellSession: session });
  assert.equal(authorize({ command: "pwd" }).kind, "allow");
  assert.equal(authorize({ sessionId: "session" }).kind, "allow");
  assert.equal(authorize({ sessionId: "session" }, shellSession, "bash_session").kind, "allow");
  const invalidArgs: JsonObject[] = [{}, { command: "pwd", sessionId: "session" }, { command: 1 }, { sessionId: 1 }, { sessionId: "other" }];
  for (const args of invalidArgs) {
    assert.equal(authorize(args).kind, "block");
  }
  assert.equal(authorize({ command: "pwd" }, shellSession, "bash_session").kind, "block");
  assert.equal(policy.authorizeToolCall({ identity, branch, surface, toolName: "bash", arguments: { sessionId: "session" } }).kind, "block");
  for (const change of [{ identityId: "other" }, { surfaceId: "other" }, { branchId: "other" }, { executionGeneration: 1 }]) {
    assert.equal(authorize({ sessionId: "session" }, { ...shellSession, ...change }).kind, "block");
  }
  for (const scope of ["cap:bash", "path:new-secret"]) {
    const revoked = { ...identity, revokedScopes: [scope] };
    assert.equal(authorize({ sessionId: "session" }, shellSession, "bash", revoked).kind, "block");
  }
  assert.equal(policy.authorizeToolCall({ identity, branch: { ...branch, workspaceMode: "virtual_overlay" }, surface,
    toolName: "bash", arguments: { sessionId: "session" }, shellSession }).kind, "block");
});

test("stdin requires an open session and an unrestricted command capability that also permits the input", () => {
  const { identity, mainBranch, privateSurface: surface } = setup();
  const policy = createPolicyEngine();
  const shellSession: ShellSessionAuthSnapshot = {
    sessionId: "session", identityId: identity.id, surfaceId: surface.id, branchId: mainBranch.id,
    executionGeneration: 0, command: "bash", stdinMode: "pipe",
  };
  const check = (cap: Extract<Capability, { kind: "exec.bash" }>, stdin: string, stdinMode = shellSession.stdinMode) => {
    const capabilities = [cap];
    return policy.authorizeToolCall({
      identity: { ...identity, defaultCapabilities: capabilities },
      branch: { ...mainBranch, workspaceMode: "direct", capabilities }, surface, toolName: "bash_session",
      arguments: { sessionId: "session", stdin }, shellSession: { ...shellSession, stdinMode },
    }).kind;
  };
  assert.equal(check({ kind: "exec.bash", allow: ["bash"], network: false }, "touch escaped"), "block");
  assert.equal(check({ kind: "exec.bash", allow: ["bash"], network: false }, ""), "allow");
  assert.equal(check({ kind: "exec.bash", network: false }, "echo allowed", "closed"), "block");
  assert.equal(check({ kind: "exec.bash", network: false }, "echo allowed"), "allow");
  assert.equal(check({ kind: "exec.bash", deny: ["forbidden"], network: false }, "forbidden"), "block");
  assert.equal(check({ kind: "exec.bash", deny: ["forbidden"], network: false }, "echo allowed", "tty"), "allow");
});

test("git_worktree and worktree_copy have matching write attenuation and live path-revocation behavior", () => {
  const { mainBranch } = setup();
  const write: Capability = { kind: "fs.write", roots: ["."], mode: "direct" };
  assert.equal(isIsolatedWorktree("direct"), false);
  assert.equal(isIsolatedWorktree("virtual_overlay"), false);
  for (const workspaceMode of ["worktree_copy", "git_worktree"] as const) {
    assert.equal(isIsolatedWorktree(workspaceMode), true);
    assert.deepEqual(intersectCapability(write, write, workspaceMode, ["secret"]), write);
    assert.equal(hasStaleShellAccess({ ...mainBranch, workspaceMode }, ["path:new-secret"]), true);
    assert.equal(hasStaleShellAccess({ ...mainBranch, workspaceMode, capabilities: [
      { kind: "fs.read", roots: ["."], deny: ["new-secret"] },
    ] }, ["path:new-secret"]), false);
  }
});

test("workspace config modes are orthogonal, retain legacy defaults and reject repository escalation", () => {
  const { paths } = setup();
  const load = () => loadIthacaConfig({ paths, env: {} });
  assert.equal(load().foregroundWorkspaceMode, "virtual_overlay");
  assert.equal(load().shellSurface, "s1");
  assert.equal(load().defaultYieldMs, 30_000);
  assert.equal(load().enableScratch, false);
  assert.equal(load().bwrapMode, "off");
  assert.equal(load().unattendedExitPolicy, "none");
  writeFileSync(paths.configPath, JSON.stringify({ defaultYieldMs: 0 }));
  assert.equal(load().defaultYieldMs, 0);
  writeFileSync(paths.configPath, JSON.stringify({ defaultYieldMs: -1 }));
  assert.throws(load, /defaultYieldMs/);
  writeFileSync(paths.configPath, JSON.stringify({ workWorkspaceMode: "direct" }));
  assert.equal(load().foregroundWorkspaceMode, "direct");
  writeFileSync(paths.configPath, JSON.stringify({ foregroundWorkspaceMode: "direct", workWorkspaceMode: "git_worktree",
    budgetLimit: { deadlineAt: 5000 }, shellSurface: "s2", defaultYieldMs: 42, enableScratch: true,
    bwrapMode: "auto", unattendedExitPolicy: "verified_audit" }));
  assert.equal(load().foregroundWorkspaceMode, "direct");
  assert.equal(load().workWorkspaceMode, "git_worktree");
  assert.equal(load().shellSurface, "s2");
  assert.equal(load().defaultYieldMs, 42);
  assert.equal(load().enableScratch, true);
  assert.equal(load().bwrapMode, "auto");
  assert.equal(load().unattendedExitPolicy, "verified_audit");
  const cli = loadIthacaConfig({ paths, env: {}, cliForegroundWorkspaceMode: "virtual_overlay", cliWorkWorkspaceMode: "direct" });
  assert.equal(cli.foregroundWorkspaceMode, "virtual_overlay");
  assert.equal(cli.workWorkspaceMode, "direct");
  mkdirSync(join(paths.workspaceRoot, ".ithaca"));
  const forbidden = { foregroundWorkspaceMode: "direct", workWorkspaceMode: "direct", reasoningEffort: "max",
    shellSurface: "s3", defaultYieldMs: 1, enableScratch: false, bwrapMode: "off", unattendedExitPolicy: "none" };
  writeFileSync(paths.projectConfigPath, JSON.stringify({ ...forbidden, budgetLimit: { deadlineAt: null } }));
  assert.equal(load().workWorkspaceMode, "git_worktree");
  assert.equal(load().budgetLimit.deadlineAt, 5000);
  assert.deepEqual(load().ignoredProjectKeys.sort(), [...Object.keys(forbidden), "budgetLimit.deadlineAt"].sort());
  writeFileSync(paths.projectConfigPath, JSON.stringify({ budgetLimit: { deadlineAt: 6000 } }));
  assert.equal(load().budgetLimit.deadlineAt, 5000);
  writeFileSync(paths.projectConfigPath, JSON.stringify({ foregroundWorkspaceMode: "virtual_overlay", budgetLimit: { deadlineAt: 4000 } }));
  assert.equal(load().foregroundWorkspaceMode, "virtual_overlay");
  assert.equal(load().workWorkspaceMode, "git_worktree");
  assert.equal(load().budgetLimit.deadlineAt, 4000);
  assert.equal(loadIthacaConfig({ paths, globalOnly: true, env: {} }).foregroundWorkspaceMode, "direct");
});

test("projected isolated fork paths and delivery restrictions fit the system-prompt budget", () => {
  const { store, mainBranch, identity, privateSurface } = setup();
  store.appendEvent({ identityId: identity.id, surfaceId: privateSurface.id, branchId: mainBranch.id,
    kind: "fork_context", payload: { ...forkContext, worktreeIsolated: true, deliverPaths: [] }, secrecy: [],
    audience: privateSurface.allowedScopes, evidenceKind: "execution_receipt" });
  const input = store.getBranchProjectionInput(mainBranch.id, { modelTools: [] });
  const projector = createProjector(createPolicyEngine());
  const projected = projector.projectTurn(input);
  assert.ok(estimateTokens(projected.context.systemPrompt ?? "") < 500);
  assert.match(JSON.stringify(projected.context.messages), /relative paths or \$PWD\/\.\.\. in your isolated working directory.*file tools remap parent workspace paths here, but bash does not.*scratch-only/);
  const fork = input.ancestryEvents[0]!;
  fork.payload = { ...forkContext, worktreeIsolated: true, bwrapRemapped: true, deliverPaths: ["src/feature.ts"] };
  const remapped = JSON.stringify(projector.projectTurn(input).context.messages);
  assert.doesNotMatch(remapped, /parent absolute paths/i);
  assert.match(remapped, /Deliver changes only.*src\/feature.ts/);
});
