import assert from "node:assert/strict";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, test } from "node:test";
import {
  assistantText, assistantToolCalls, createHarness, createPolicyEngine, createProjector, createToolRegistry,
  createWorkspaceView, ensureIthacaHome, loadIthacaConfig, openSqliteStore, resolveIthacaPaths, sha256Hex,
  PolicyDeniedError, ScriptedModelDriver, type BranchRecord, type Capability, type HarnessEvent, type ProposalRecord,
} from "../src/index.ts";
import { executeSlashCommand } from "../src/cli/commands.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(options: {
  workMode?: "virtual_overlay" | "worktree_copy" | "direct";
  foreground?: "auto_fold" | "fork_only";
  network?: boolean; legacy?: boolean; commitRoots?: string[]; autoApprove?: boolean;
} = {}) {
  const base = mkdtempSync(join(tmpdir(), "ithaca-lifecycle-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project");
  mkdirSync(root);
  const paths = resolveIthacaPaths({ workspaceRoot: root, env: { ITHACA_HOME: join(base, "home") } });
  ensureIthacaHome(paths);
  writeFileSync(paths.configPath, JSON.stringify({ extraDeny: ["credentials/**"] }));
  const config = loadIthacaConfig({ paths, env: {} });
  const store = openSqliteStore(paths.dbPath);
  const direct = options.foreground === "auto_fold" && options.workMode === "direct";
  const capabilities = config.defaultCapabilities.filter(cap => !options.legacy || cap.kind !== "exec.bash");
  for (const cap of capabilities) {
    if (direct && cap.kind === "fs.write") cap.mode = "direct";
    if (cap.kind === "commit.memory") cap.autoApprove = options.autoApprove ?? false;
    if (cap.kind === "exec.bash") cap.network = options.network ?? true;
    if (cap.kind === "commit.workspace" && options.commitRoots) cap.roots = options.commitRoots;
  }
  const { identity, mainBranch: main, privateSurface: surface } = store.bootstrapIdentity({
    id: "id_self", name: "Test", systemPrompt: config.systemPrompt, workspaceRoot: root,
    config: { ...config.identityConfigBase, defaultModel: { provider: "test", modelId: "scripted" },
      blobDir: join(root, ".ithaca", "blobs") },
    defaultCapabilities: capabilities, budgetLimit: config.budgetLimit,
    workspaceMode: direct ? "direct" : "virtual_overlay",
  });
  const identityId = identity.id;
  const model = new ScriptedModelDriver(() => assistantText("Done"));
  const policy = createPolicyEngine();
  const makeHarness = (db = store, workspaceRoot = root) => createHarness({
    identityId, workspaceRoot, store: db, model, policy, projector: createProjector(policy),
    tools: createToolRegistry({
      foregroundWriteMode: options.foreground ?? "fork_only",
      workWorkspaceMode: options.workMode ?? config.workWorkspaceMode,
    }),
    workWorkspaceMode: options.workMode ?? config.workWorkspaceMode, proposalJoinMode: config.proposalJoinMode, autoProposeBackground: true,
  });
  const harness = makeHarness();
  const events: HarnessEvent[] = [];
  harness.onEvent(event => {
    events.push(event);
    if (event.type === "branch_forked") {
      const branch = store.getBranch(event.branchId)!;
      if (branch.workspaceMode === "worktree_copy") {
        cleanups.push(() => rmSync(branch.workspaceRef!, { recursive: true, force: true }));
      }
    }
  });
  store.appendEvent({
    identityId, surfaceId: surface.id, branchId: main.id, kind: "user", evidenceKind: "user_statement",
    payload: { text: "Update the project" }, audience: surface.allowedScopes, secrecy: [],
  });
  const fork = (requestedCapabilities?: Capability[]) => harness.fork(harness.anchor(main.id).id, {
    goal: "Run nebula unit tests", workspaceMode: "worktree_copy", requestedCapabilities,
  });
  const state = { identityId, activeSurfaceId: surface.id, workspaceRoot: root, dbPath: paths.dbPath,
    modeLabel: "test", paths, config };
  const command = (line: string) => executeSlashCommand(line, harness, state);
  let closed = false;
  const close = () => {
    if (!closed) store.close();
    closed = true;
  };
  cleanups.push(close);
  return { root, main, store, harness, fork, makeHarness, identityId, model, events, paths, config, command, close };
}

function write(root: string, path: string, value: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), value);
}

function patches(proposal: ProposalRecord) {
  return proposal.items.flatMap(item => item.patchDraft ? [item.patchDraft] : []);
}

function bash(command: string) {
  return assistantToolCalls([{ name: "bash", arguments: { command } }]);
}

test("fork tool runs edits and real Node checks in a copy, then joins one net proposal and receipt", async () => {
  const { root, main, harness, store, model, events, identityId } = fixture();
  write(root, "src/lib.js", "module.exports = 1");
  write(root, "src/obsolete", "old");
  write(root, "src/same", "original");
  write(root, "outside", "untouched");
  assert.ok(!harness.project(main.id).context.tools?.some(tool => ["bash", "write", "edit"].includes(tool.name)));
  model.enqueueForRole("main", assistantToolCalls([{
    name: "fork", arguments: { goal: "Test lib", scopePaths: ["src"], mode: "foreground" },
  }]));
  model.enqueueForRole("work",
    assistantToolCalls([{ name: "edit", arguments: { path: "src/lib.js", oldText: "1", newText: "2" } }]),
    bash(`node -e 'const fs = require("node:fs"); if (require("./src/lib.js") !== 2) process.exit(1);
      fs.writeFileSync("src/result", "passed"); fs.unlinkSync("src/obsolete");
      fs.writeFileSync("src/same", "temp"); fs.writeFileSync("src/same", "original");
      fs.writeFileSync("outside", "ignored")'`),
    ({ branch }) => {
      assert.equal(branch.workspaceMode, "worktree_copy");
      assert.ok(relative(root, branch.workspaceRef!).startsWith("../"));
      assert.equal(readFileSync(join(branch.workspaceRef!, "src/result"), "utf8"), "passed");
      assert.equal(readFileSync(join(root, "src/lib.js"), "utf8"), "module.exports = 1");
      assert.deepEqual(readdirSync(join(root, "src")).sort(), ["lib.js", "obsolete", "same"]);
      return assistantText("Tests passed");
    },
  );
  await harness.submitUserMessage({ surfaceId: main.surfaceId, text: "Test lib" });
  const worker = store.listBranches(identityId, { role: "work" })[0]!;
  assert.ok(!existsSync(worker.workspaceRef!));
  const proposal = store.listProposals(identityId, { branchId: worker.id })[0]!;
  assert.equal(proposal.status, "resolved");
  const drafts = patches(proposal);
  assert.deepEqual(drafts.map(p => [p.relativePath, p.operation]),
    [["src/lib.js", "modify"], ["src/obsolete", "delete"], ["src/result", "create"]]);
  assert.match(drafts[0]!.diffPreview, /-module.exports = 1\n\+module.exports = 2/);
  assert.equal(drafts[1]!.targetSha256, null);
  assert.equal(drafts[1]!.stagedArtifactId, null);
  assert.equal(store.readArtifactContent(drafts[2]!.stagedArtifactId!), "passed");
  assert.equal(readFileSync(join(root, "src/lib.js"), "utf8"), "module.exports = 2");
  assert.ok(!existsSync(join(root, "src/obsolete")));
  assert.equal(readFileSync(join(root, "src/result"), "utf8"), "passed");
  assert.equal(readFileSync(join(root, "outside"), "utf8"), "untouched");
  const receipt = store.getReceiptByRequestId("auto-join:" + proposal.id)!;
  assert.equal(receipt.targetBranchId, main.id);
  assert.ok(store.getAncestry(store.getBranch(main.id)!.headEventId!).some(event => event.kind === "receipt_note"));
  assert.ok(events.some(event => event.type === "receipt_applied" && event.automatic));
  assert.equal(harness.finalizeWorkProposal(worker.id)?.id, proposal.id);
  assert.ok(harness.inspect(proposal.id, main.surfaceId).allowed);
});

test("physical deny, revocation, links, file modes and binary patches cover shell writes and deletes", async () => {
  const { root, store, harness, fork, model, identityId } = fixture();
  const denied = [".private/secret.md", ".ithaca/config.json", ".env", "nested/.env.test", "secrets/file",
    "credentials/token", ".git/config"];
  for (const path of denied) write(root, path, "hidden");
  write(root, "node_modules/test/index.js", "module.exports = 42");
  writeFileSync(join(root, "script"), "#!/bin/sh\necho OK", { mode: 0o755 });
  write(root, "raw", "binary\0data");
  write(root, "other", "old");
  symlinkSync("script", join(root, "safe"));
  symlinkSync(".env", join(root, "unsafe"));
  symlinkSync("../home/config.json", join(root, "outside"));
  store.revokeScopes(identityId, ["path:secrets/**"]);
  const worker = fork();
  const dir = worker.workspaceRef!;
  assert.deepEqual(readdirSync(dir).sort(), ["other", "raw", "safe", "script"]);
  assert.ok(lstatSync(join(dir, "safe")).isSymbolicLink());
  assert.ok(statSync(join(dir, "script")).mode & 0o100);
  model.enqueue(bash(`ls -la; test ! -e .env && echo MISSING_ENV; ./safe
    mkdir .ithaca secrets; echo x > .env; echo x > .ithaca/evil.json; echo x > secrets/new
    printf '\\0' > binary; rm raw other; ln -s /dev/null other; echo yes > allowed`));
  await harness.runBranch(worker.id);
  const calls = JSON.stringify(model.capturedCalls.at(-1)!.projected.context.messages);
  assert.match(calls, /MISSING_ENV/);
  assert.doesNotMatch(calls, /hidden/);
  const result = harness.finalizeWorkProposal(worker.id)!;
  assert.deepEqual(patches(result).map(p => p.relativePath), ["allowed", "binary", "raw"]);
  assert.equal(result.status, "resolved");
  for (const path of denied) assert.equal(readFileSync(join(root, path), "utf8"), "hidden");
  assert.equal(readFileSync(join(root, "other"), "utf8"), "old");
  assert.ok(!existsSync(dir));
});

test("project recall uses logical workspace, unsandboxed workers omit personal memory", () => {
  const { root, store, harness, fork, identityId, main } = fixture();
  const evidence = store.createArtifact({
    identityId, branchId: main.id, kind: "diagnostic", content: "Prior test result",
    secrecy: ["public"], evidenceKind: "execution_receipt",
  });
  const fact = {
    identityId, title: "nebula unit tests", cues: ["nebula"], evidenceKind: "execution_receipt" as const,
    evidenceRefs: [evidence.id], secrecy: ["public"], audienceId: "public",
  };
  const project = store.upsertAutoFactCard({ ...fact, scope: "project", canonicalKey: "project",
    workspaceKey: root, body: "nebula unit tests use node:test" }).card;
  store.upsertAutoFactCard({ ...fact, scope: "personal", canonicalKey: "personal", workspaceKey: null,
    audienceId: "private", body: "personal nebula preference" });
  const worker = fork();
  const projected = harness.project(worker.id);
  assert.deepEqual(projected.recalledCardIds, [project.id]);
  assert.doesNotMatch(JSON.stringify(projected.context), /personal nebula preference/);
  harness.archive(worker.id);
  assert.ok(!existsSync(worker.workspaceRef!));
});

test("a late conflict holds every item even when an earlier path would apply cleanly", () => {
  const { root, harness, fork, store, events } = fixture();
  write(root, "shared.txt", "initial");
  write(root, "other.txt", "initial");
  const first = fork();
  const second = fork();
  write(first.workspaceRef!, "shared.txt", "first");
  write(first.workspaceRef!, "other.txt", "updated");
  write(second.workspaceRef!, "shared.txt", "second");
  write(second.workspaceRef!, "other.txt", "second");
  write(second.workspaceRef!, "a-clean.txt", "second");
  assert.equal(harness.finalizeWorkProposal(first.id)!.status, "resolved");
  const held = harness.finalizeWorkProposal(second.id)!;
  assert.equal(held.status, "open");
  assert.ok(held.items.every(item => item.decision === "pending"));
  assert.ok(events.some(event => event.type === "proposal_held" && /concurrent/.test(event.reason)));
  assert.ok(!store.getReceiptByRequestId("auto-join:" + held.id));
  assert.equal(readFileSync(join(root, "shared.txt"), "utf8"), "first");
  assert.equal(readFileSync(join(root, "other.txt"), "utf8"), "updated");
  assert.ok(!existsSync(join(root, "a-clean.txt")));
  assert.ok(!existsSync(first.workspaceRef!) && existsSync(second.workspaceRef!));
});

test("staged overlay inheritance, persisted baseline, and already-satisfied distillation survive reopen", async () => {
  const { root, main, harness, store, makeHarness, identityId, paths, model, close } = fixture();
  write(root, "file", "base");
  write(root, "obsolete", "old");
  const overlay = createWorkspaceView({ mode: "virtual_overlay", rootDir: root, artifactStore: store,
    identityId, branchId: main.id });
  overlay.writeFile("file", "staged");
  overlay.readFile("obsolete");
  const entries = overlay.getOverlay();
  entries.obsolete!.deleted = true;
  store.updateBranchOverlay(main.id, entries);
  const worker = harness.fork(harness.anchor(main.id).id, { goal: "distill", workspaceMode: "worktree_copy" });
  assert.equal(readFileSync(join(worker.workspaceRef!, "file"), "utf8"), "staged");
  assert.ok(!existsSync(join(worker.workspaceRef!, "obsolete")));
  write(worker.workspaceRef!, "match", "same");
  write(root, "match", "same");
  close();
  const reopened = openSqliteStore(paths.dbPath);
  cleanups.push(() => reopened.close());
  model.enqueue(assistantText(JSON.stringify({ conclusion: "done" })));
  const proposal = await makeHarness(reopened).distill(worker.id);
  assert.equal(patches(proposal)[0]!.baseSha256, sha256Hex("base"));
  assert.equal(readFileSync(join(root, "file"), "utf8"), "staged");
  assert.deepEqual(reopened.getBranch(main.id)!.overlay, {});
  assert.ok(!existsSync(join(root, "obsolete")));
  assert.equal(proposal.items.find(item => item.patchDraft?.relativePath === "match")?.decision, "already_satisfied");
  assert.ok(!existsSync(worker.workspaceRef!));
});

test("cancel, recover a crashed lease and idle orphan, preserve a second connection's live copy", () => {
  const { harness, fork, store, paths, makeHarness, close } = fixture();
  const cancelled = fork();
  store.acquireRunLease(cancelled.id);
  harness.cancel(cancelled.id);
  assert.ok(!existsSync(cancelled.workspaceRef!));
  const running = fork();
  store.acquireRunLease(running.id);
  const idle = fork();
  const other = openSqliteStore(paths.dbPath);
  cleanups.push(() => other.close());
  const restarted = makeHarness(other);
  restarted.recover();
  assert.ok(existsSync(running.workspaceRef!) && existsSync(idle.workspaceRef!));
  close();
  assert.deepEqual(restarted.recover().interruptedBranches.map(b => b.id), [running.id]);
  assert.ok(!existsSync(running.workspaceRef!) && !existsSync(idle.workspaceRef!));
  restarted.recover();
});

test("live path revocation fences the old shell and filters late changes without blocking safe patches", async () => {
  const { root, store, identityId, fork, harness, model } = fixture();
  write(root, "secret/file", "private data");
  const worker = fork();
  write(worker.workspaceRef!, "secret/file", "uncommitted");
  write(worker.workspaceRef!, "public", "safe");
  store.revokeScopes(identityId, ["path:secret/**"]);
  const available = harness.project(worker.id).context.tools!.map(tool => tool.name);
  assert.ok(!available.includes("bash"));
  assert.ok(["ls", "find", "grep"].every(name => available.includes(name)));
  model.enqueue(bash("cat secret/file > leak"));
  await harness.runBranch(worker.id);
  assert.ok(!existsSync(join(worker.workspaceRef!, "leak")));
  const proposal = harness.finalizeWorkProposal(worker.id)!;
  assert.deepEqual(patches(proposal).map(p => p.relativePath), ["public"]);
  assert.equal(readFileSync(join(root, "public"), "utf8"), "safe");
  assert.equal(readFileSync(join(root, "secret/file"), "utf8"), "private data");
});

test("network:false and live cap:bash revocation fail closed", async () => {
  const { harness, fork, model, store, identityId } = fixture({ network: false });
  const worker = fork();
  model.enqueue(bash("touch marker"));
  await harness.runBranch(worker.id);
  assert.match(JSON.stringify(model.capturedCalls.at(-1)!.projected.context), /network:false requires an isolated network sandbox/);
  assert.ok(!existsSync(join(worker.workspaceRef!, "marker")));
  store.revokeScopes(identityId, ["cap:bash"]);
  assert.ok(!harness.project(worker.id).context.tools?.some(tool => tool.name === "bash"));
  harness.cancel(worker.id);
});

test("CLI toggles review and launches copied work on an upgraded main branch", async () => {
  const { root, main, harness, command, store, model, identityId, config } = fixture({ legacy: true });
  const identity = store.getIdentity(identityId)!;
  store.updateIdentityConfig(identityId, identity.config, config.defaultCapabilities);
  assert.ok(store.getBranch(main.id)!.capabilities.some(cap => cap.kind === "exec.bash"));
  assert.match((await command("/join-mode review")).output!, /review/);
  for (const name of ["/config", "/status"]) {
    assert.match((await command(name)).output!, /workWorkspaceMode=worktree_copy · proposalJoinMode=review/);
  }
  model.enqueue(bash("echo done > review.txt"));
  await command("/fork Check tests");
  await harness.waitForBackgroundWork();
  const proposal = store.listProposals(identityId)[0]!;
  assert.equal(proposal.status, "open");
  assert.equal(patches(proposal)[0]!.relativePath, "review.txt");
  assert.ok(!existsSync(join(root, "review.txt")));
  assert.match((await command("/join-mode auto_clean")).output!, /auto_clean/);
});

test("unverified personal card, commit root limits and redirected targets hold clean siblings", async () => {
  const { root, harness, fork, model, store, identityId } = fixture({ commitRoots: ["src"] });
  const run = async (setup: (branch: BranchRecord) => void, proposedCards: object[] = []) => {
    const branch = fork();
    write(branch.workspaceRef!, "src/clean", "candidate");
    setup(branch);
    model.enqueue(assistantText(JSON.stringify({ conclusion: "done", proposedCards })));
    const result = await harness.distill(branch.id);
    assert.equal(result.status, "open");
    assert.ok(result.items.every(item => item.decision === "pending"));
    assert.ok(!existsSync(join(root, "src/clean")));
  };
  await run(() => {}, [{ scope: "personal", title: "preference", body: "Use a special font" }]);
  assert.deepEqual(store.listMemoryCards(identityId), []);
  await run(branch => write(branch.workspaceRef!, "outside", "no"));
  await run(branch => {
    write(branch.workspaceRef!, "src/redirect/file", "no");
    mkdirSync(join(root, "src"));
    symlinkSync(tmpdir(), join(root, "src/redirect"));
  });
});

test("distilled cards require per-scope approval and retain their project binding on review", async () => {
  const { root, harness, store, identityId, model, fork } = fixture();
  for (const scope of ["project", "working", "public"]) {
    const worker = fork();
    write(worker.workspaceRef!, scope, "candidate");
    model.enqueue(assistantText(JSON.stringify({
      conclusion: "done", proposedCards: [{ scope, title: scope, body: "nebula tests" }],
    })));
    const proposal = await harness.distill(worker.id);
    assert.equal(proposal.status, "open");
    assert.ok(proposal.items.every(item => item.decision === "pending"));
    assert.ok(!existsSync(join(root, scope)));
    assert.ok(!store.getReceiptByRequestId("auto-join:" + proposal.id));
    const card = proposal.items.find(item => item.cardDraft)!;
    const review = () => harness.join({
      requestId: "review-" + scope, proposalId: proposal.id,
      selections: [{ itemId: card.itemId, action: "accept" }],
    });
    if (scope === "public") {
      assert.throws(review, PolicyDeniedError);
    } else {
      assert.equal(card.cardDraft!.workspaceKey, root);
      const receipt = review().receipt;
      assert.equal(store.getMemoryCard(receipt.decisions[0]!.createdCardId!)!.workspaceKey, root);
    }
    harness.cancel(worker.id);
  }
  assert.deepEqual(store.listMemoryCards(identityId).map(card => card.scope).sort(), ["project", "working"]);
});

test("automatic approval still requires evidence and live memory grants", async () => {
  const { harness, store, identityId, model, fork } = fixture({ autoApprove: true });
  const distill = async (scope: string) => {
    const worker = fork();
    model.enqueue(assistantText(JSON.stringify({
      conclusion: "done", proposedCards: [{ scope, title: scope, body: "nebula tests" }],
    })));
    return harness.distill(worker.id);
  };
  assert.equal((await distill("project")).status, "resolved");
  assert.equal((await distill("personal")).status, "open");
  store.revokeScopes(identityId, ["cap:commit.memory"]);
  assert.equal((await distill("working")).status, "open");
  assert.deepEqual(store.listMemoryCards(identityId).filter(c => c.memoryTier === "explicit").map(c => c.scope), ["project"]);
});

test("protected paths are denied by tool policy, workspace writes, patch application and review", () => {
  const { root, main, harness, store, identityId } = fixture();
  const worker = harness.fork(harness.anchor(main.id).id, { goal: "edit", workspaceMode: "virtual_overlay" });
  const view = createWorkspaceView({ mode: "virtual_overlay", rootDir: root, artifactStore: store,
    identityId, branchId: worker.id });
  const policy = createPolicyEngine();
  const safePatch = view.writeFile("safe", "data").patchDraft!;
  for (const path of [".git", ".git/hooks/pre-commit", "sub/.git/config", "sub/.git",
    "node_modules", "node_modules/pkg/index.js", "sub/node_modules", "sub/node_modules/pkg"]) {
    const decision = policy.authorizeToolCall({
      identity: store.getIdentity(identityId)!, branch: worker, surface: store.getSurface(main.surfaceId)!,
      toolName: "write", arguments: { path },
    });
    assert.notEqual(decision.kind, "allow");
    assert.throws(() => view.writeFile(path, "data"), PolicyDeniedError);
    const patchDraft = { ...safePatch, relativePath: path };
    assert.throws(() => view.applyPatchToDisk(patchDraft), PolicyDeniedError);
    const proposal = harness.propose(worker.id, { summary: path, items: [{
      itemId: "patch", kind: "patch", decision: "pending", adoptedReceiptId: null, patchDraft,
      evidenceRefs: [], evidenceKind: "tool_observation", scopeTags: [], summary: path,
    }] });
    assert.equal(proposal.status, "open");
    assert.throws(() => harness.join({
      requestId: path, proposalId: proposal.id, selections: [{ itemId: "patch", action: "accept" }],
    }), PolicyDeniedError);
  }
  assert.deepEqual(readdirSync(root), []);
});

test("joins evict foreground reads made after fork and on both sides of a split, retaining staged edits", () => {
  const { root, main, harness, store, fork, identityId } = fixture();
  for (const file of ["a", "b", "staged", "deleted"]) write(root, file, "v1");
  const first = fork();
  const view = createWorkspaceView({ mode: "virtual_overlay", rootDir: root, artifactStore: store,
    identityId, branchId: main.id });
  view.readFile("a");
  store.updateBranchOverlay(main.id, view.getOverlay());
  write(first.workspaceRef!, "a", "v2");
  harness.finalizeWorkProposal(first.id);
  assert.deepEqual(store.getBranch(main.id)!.overlay, {});

  const next = createWorkspaceView({ mode: "virtual_overlay", rootDir: root, artifactStore: store,
    identityId, branchId: main.id });
  next.readFile("deleted");
  store.updateBranchOverlay(main.id, next.getOverlay());
  const second = fork();
  next.readFile("b");
  next.writeFile("staged", "my edit");
  const overlay = next.getOverlay();
  overlay.deleted!.deleted = true;
  store.updateBranchOverlay(main.id, overlay);
  const { newForegroundBranch } = harness.split({
    surfaceId: main.surfaceId, oldBranchId: main.id, anchorId: harness.anchor(main.id).id,
    keepEventIds: [], workerGoal: "continue",
  });
  for (const file of ["b", "staged", "deleted"]) write(second.workspaceRef!, file, "v2");
  const held = harness.finalizeWorkProposal(second.id)!;
  assert.equal(held.status, "open");
  harness.join({
    proposalId: held.id, requestId: "review-after-split",
    selections: held.items.map(item => ({ itemId: item.itemId, action: "accept" })),
  });
  for (const id of [main.id, newForegroundBranch.id]) {
    const after = store.getBranch(id)!.overlay;
    assert.deepEqual(after, { staged: overlay.staged, deleted: overlay.deleted });
    const current = createWorkspaceView({ mode: "virtual_overlay", rootDir: root,
      artifactStore: store, identityId, branchId: id, overlay: after });
    assert.equal(current.readFile("b").content, "v2");
    assert.equal(current.readFile("staged").content, "my edit");
    assert.throws(() => current.readFile("deleted"), { code: "ENOENT" });
  }
});

test("session-only foreground caches also refresh after a worker commits", async () => {
  const { root, main, store, model, makeHarness } = fixture();
  const other = join(dirname(root), "other");
  write(other, "app", "v1");
  const harness = makeHarness(store, other);
  const worker = harness.fork(harness.anchor(main.id).id, { goal: "edit", workspaceMode: "worktree_copy" });
  cleanups.push(() => harness.cancel(worker.id));
  const read = async () => {
    model.enqueue(assistantToolCalls([{ name: "read", arguments: { path: "app" } }]));
    await harness.submitUserMessage({ surfaceId: main.surfaceId, text: "read app" });
    return JSON.stringify(model.capturedCalls.at(-1)!.projected.context.messages.findLast(m => m.role === "toolResult"));
  };
  assert.match(await read(), /v1/);
  write(worker.workspaceRef!, "app", "v2");
  assert.equal(harness.finalizeWorkProposal(worker.id)!.status, "resolved");
  assert.match(await read(), /v2/);
  assert.deepEqual(store.getBranch(main.id)!.overlay, {});
});

test("harvest, cancel and startup clean restricted copies without following worker links", () => {
  const { root, harness, store, paths, makeHarness, close, fork, identityId } = fixture();
  write(root, "node_modules/pkg/private.secret", "host");
  store.revokeScopes(identityId, ["path:./node_modules/pkg/**", "path:/node_modules/x", "path:**/*.secret"]);
  const modules = join(root, "node_modules");
  chmodSync(modules, 0o555);
  cleanups.push(() => chmodSync(modules, 0o755));
  const restricted = () => {
    const worker = fork();
    const dir = worker.workspaceRef!;
    assert.ok(!existsSync(join(dir, "node_modules")));
    symlinkSync(modules, join(dir, "node_modules"));
    write(dir, "cache/inaccessible", "skip this");
    chmodSync(join(dir, "cache/inaccessible"), 0);
    symlinkSync(modules, join(dir, "cache/link"));
    chmodSync(join(dir, "cache"), 0o500);
    write(dir, "kept", "ok");
    return worker;
  };
  const first = restricted();
  assert.equal(harness.finalizeWorkProposal(first.id)!.status, "resolved");
  assert.ok(!existsSync(first.workspaceRef!));
  const cancelled = restricted();
  harness.cancel(cancelled.id);
  assert.ok(!existsSync(cancelled.workspaceRef!));
  const orphan = restricted();
  close();
  const db = openSqliteStore(paths.dbPath);
  cleanups.push(() => db.close());
  makeHarness(db).recover();
  assert.ok(!existsSync(orphan.workspaceRef!));
  assert.equal(statSync(modules).mode & 0o777, 0o555);
  assert.equal(readFileSync(join(modules, "pkg/private.secret"), "utf8"), "host");
});

test("declassified workers start from the project, excluding parent files and hashes", () => {
  const { root, harness, store, fork, identityId } = fixture();
  write(root, "base", "v1");
  const parent = fork();
  write(parent.workspaceRef!, "secret", "tainted");
  write(root, "base", "v2");
  store.updateBranchTaint(parent.id, ["tag:restricted"]);
  store.revokeScopes(identityId, ["tag:restricted"]);
  const child = harness.fork(harness.anchor(parent.id).id, { goal: "clean", workspaceMode: "worktree_copy" });
  assert.ok(!existsSync(join(child.workspaceRef!, "secret")));
  assert.equal(readFileSync(join(child.workspaceRef!, "base"), "utf8"), "v2");
  assert.deepEqual(store.getWorktreeManifest(child.id)!.hashes, { base: sha256Hex("v2") });
});

for (const interruption of ["child", "parent", "tool limit"]) {
  test(`foreground fork interrupted by ${interruption} never proposes unfinished edits`, async () => {
    const { root, harness, main, model, store, identityId } = fixture();
    if (interruption === "tool limit") {
      const run = harness.runBranch.bind(harness);
      harness.runBranch = (id, opts) => run(id, id === main.id ? opts : { maxRounds: 1 });
    }
    model.enqueueForRole("main", assistantToolCalls([{
      name: "fork", arguments: { goal: "refactor", mode: "foreground" },
    }]));
    let aborted = false;
    model.enqueueForRole("work",
      assistantToolCalls([{ name: "write", arguments: { path: "unfinished", content: "partial" } }]),
      ({ branch, signal }) => {
        harness.abortActiveTurn(interruption === "parent" ? main.id : branch.id);
        aborted = signal!.aborted;
        return assistantText("interrupted");
      },
    );
    await harness.submitUserMessage({ surfaceId: main.surfaceId, text: "Go" });
    const worker = store.listBranches(identityId, { role: "work" })[0]!;
    assert.equal(aborted, interruption !== "tool limit");
    assert.equal(readFileSync(join(worker.workspaceRef!, "unfinished"), "utf8"), "partial");
    assert.deepEqual(store.listProposals(identityId), []);
    assert.ok(!existsSync(join(root, "unfinished")));
    harness.cancel(worker.id);
  });
}

test("an unwritable patch parent holds the entire automatic join before any file is changed", () => {
  const { root, harness, store, fork } = fixture();
  write(root, "ro/b", "old");
  const worker = fork();
  write(worker.workspaceRef!, "a", "first");
  write(worker.workspaceRef!, "ro/b", "second");
  write(worker.workspaceRef!, "ro/new/c", "third");
  chmodSync(join(root, "ro"), 0o555);
  cleanups.push(() => chmodSync(join(root, "ro"), 0o755));
  const proposal = harness.finalizeWorkProposal(worker.id)!;
  assert.equal(proposal.status, "open");
  assert.ok(proposal.items.every(item => item.decision === "pending"));
  assert.ok(!store.getReceiptByRequestId("auto-join:" + proposal.id));
  assert.ok(!existsSync(join(root, "a")));
  assert.equal(readFileSync(join(root, "ro/b"), "utf8"), "old");
  assert.ok(!existsSync(join(root, "ro/new")));
});

test("a conflict after preflight leaves a pending item visible in review", async () => {
  const { root, harness, store, fork, events, command } = fixture();
  write(root, "b", "before");
  const worker = fork();
  write(worker.workspaceRef!, "b", "after");
  const read = store.readArtifactBytes.bind(store);
  store.readArtifactBytes = id => {
    const content = read(id);
    if (content?.toString() === "after") write(root, "b", "external");
    return content;
  };
  const proposal = harness.finalizeWorkProposal(worker.id)!;
  assert.equal(proposal.status, "open");
  assert.equal(proposal.items[0]!.decision, "pending");
  assert.equal(store.getReceiptByRequestId("auto-join:" + proposal.id)!.decisions[0]!.outcome, "conflict");
  assert.ok(events.some(e => e.type === "proposal_held"));
  assert.equal(readFileSync(join(root, "b"), "utf8"), "external");
  await command("/review");
});

test("a virtual child retains the copied parent's net edits and original baselines after cleanup", () => {
  const { root, harness, store, fork, identityId } = fixture();
  write(root, "modified", "v1");
  write(root, "deleted", "original");
  const parent = fork();
  write(parent.workspaceRef!, "modified", "v2");
  write(parent.workspaceRef!, "created", "new");
  rmSync(join(parent.workspaceRef!, "deleted"));
  const child = harness.fork(harness.anchor(parent.id).id, { goal: "continue", workspaceMode: "virtual_overlay" });
  assert.equal(child.workspaceRef, root);
  harness.archive(parent.id);
  assert.ok(!existsSync(parent.workspaceRef!));
  const view = createWorkspaceView({ mode: "virtual_overlay", rootDir: child.workspaceRef!,
    overlay: child.overlay, branchId: child.id, identityId, artifactStore: store });
  assert.equal(view.readFile("modified").content, "v2");
  assert.equal(view.readFile("created").content, "new");
  assert.throws(() => view.readFile("deleted"), { code: "ENOENT" });
  assert.equal(child.overlay.modified!.baseSha256, sha256Hex("v1"));
  const proposal = harness.finalizeWorkProposal(child.id)!;
  assert.equal(proposal.status, "open");
  assert.equal(readFileSync(join(root, "modified"), "utf8"), "v1");
  assert.ok(existsSync(join(root, "deleted")));
  harness.join({
    proposalId: proposal.id, requestId: "review-nested",
    selections: proposal.items.map(item => ({ itemId: item.itemId, action: "accept" })),
  });
  assert.equal(readFileSync(join(root, "modified"), "utf8"), "v2");
  assert.ok(!existsSync(join(root, "deleted")));
});

test("review retains a worker copy across text-only follow-up and removes it on resolution", async () => {
  const { root, harness, store, fork, model, main } = fixture();
  harness.setProposalJoinMode("review");
  const worker = fork();
  write(worker.workspaceRef!, "change", "pending");
  const first = harness.finalizeWorkProposal(worker.id)!;
  assert.ok(store.getWorktreeManifest(worker.id));
  harness.steer(worker.id, store.getBranch(main.id)!.headEventId!, "Explain the change");
  model.enqueue(assistantText("Here is the explanation."));
  await harness.runBranch(worker.id);
  const second = harness.finalizeWorkProposal(worker.id)!;
  assert.equal(store.getProposal(first.id)!.status, "superseded");
  assert.deepEqual(patches(second).map(p => p.relativePath), ["change"]);
  assert.ok(existsSync(worker.workspaceRef!));
  harness.join({ proposalId: second.id, requestId: "review",
    selections: second.items.map(item => ({ itemId: item.itemId, action: "accept" })) });
  assert.equal(readFileSync(join(root, "change"), "utf8"), "pending");
  assert.ok(!existsSync(worker.workspaceRef!));
  assert.equal(store.getWorktreeManifest(worker.id), null);
});

test("an inherited overlay directory takes precedence over a newly added source symlink", () => {
  const { root, main, store, fork, identityId } = fixture();
  write(root, "real/file", "original");
  const view = createWorkspaceView({ mode: "virtual_overlay", rootDir: root, identityId, branchId: main.id, artifactStore: store });
  store.updateBranchOverlay(main.id, view.writeFile("alias/new", "staged").overlay);
  symlinkSync("real", join(root, "alias"));
  const worker = fork();
  assert.ok(lstatSync(join(worker.workspaceRef!, "alias")).isDirectory());
  assert.equal(readFileSync(join(worker.workspaceRef!, "alias/new"), "utf8"), "staged");
  assert.ok(!existsSync(join(root, "real/new")));
});

for (const workMode of ["virtual_overlay", "worktree_copy"] as const) {
  test(`fork inherits closed history and live ${workMode} files, with large reports available as artifacts`, async () => {
    const { root, main, harness, store, model } = fixture({ workMode, foreground: "auto_fold" });
    write(root, "target", "original");
    const request = "Turn 2\ncheck this exact request — 原文";
    const report = "verification ".repeat(1500) + "\nreport end";
    model.enqueueForRole("main", assistantText("First reply"),
      assistantToolCalls([{ name: "read", arguments: { path: "target" } }]),
      assistantToolCalls([
        { name: "write", arguments: { path: "target", content: "live staged version" } },
        { name: "fork", arguments: { goal: "Build from target" } },
      ]),
      assistantText("Finished"));
    model.enqueueForRole("work", assistantToolCalls([
      { name: "read", arguments: { path: "target" } },
      { name: "write", arguments: { path: "output", content: "built" } },
    ]), assistantText(report));
    await harness.submitUserMessage({ surfaceId: main.surfaceId, text: "Turn 1" });
    await harness.submitUserMessage({ surfaceId: main.surfaceId, text: request });
    const workers = model.capturedCalls.filter(call => call.branch.role === "work");
    const first = workers[0]!;
    const messages = first.projected.context.messages;
    const parent = model.capturedCalls.filter(call => call.branch.id === main.id).at(-2)!;
    assert.deepEqual(messages.slice(0, -1), parent.projected.context.messages);
    assert.ok(messages.some(m => m.role === "user" && m.content === request));
    assert.match(JSON.stringify(messages), /First reply.*original/);
    assert.doesNotMatch(JSON.stringify(messages), /live staged version/);
    assert.match(
      String(messages.at(-1)!.content),
      workMode === "worktree_copy"
        ? /^Isolated work branch.*\nUse relative paths or \$PWD\/\.\.\. in your isolated working directory.*\n<fork_context>/
        : /^Isolated work branch.*\n<fork_context>/,
    );
    const results = workers[1]!.projected.context.messages.filter(m => m.role === "toolResult");
    assert.match(JSON.stringify(results.at(-2)), /live staged version/);
    assert.equal(results.at(-1)!.isError, false);
    assert.equal(readFileSync(join(root, "output"), "utf8"), "built");
    const forkResult = store.getAncestry(store.getBranch(main.id)!.headEventId!).findLast(e => e.kind === "tool_result")!;
    assert.match(JSON.stringify(forkResult.payload), /full report: artifact:ar_/);
    assert.equal(store.readArtifactContent(forkResult.artifactRefs[0]!), report);
    model.enqueueForRole("main", assistantToolCalls([{
      name: "read", arguments: { path: "artifact:" + forkResult.artifactRefs[0], offset: 2 },
    }]));
    await harness.submitUserMessage({ surfaceId: main.surfaceId, text: "Read the end" });
    assert.match(JSON.stringify(model.capturedCalls.at(-1)!.projected.context.messages.at(-1)), /report end/);
  });
}

test("each fork includes every closed observation, with stable main prefix during background work", async () => {
  const { root, main, harness, model, store } = fixture({ workMode: "virtual_overlay", foreground: "auto_fold" });
  write(root, "a", "early observation");
  write(root, "b", "late observation");
  const gate = Promise.withResolvers<void>();
  let parentStatusDuringBackgroundCall: BranchRecord["runStatus"] | undefined;
  model.enqueueForRole("main",
    assistantToolCalls([{ name: "read", arguments: { path: "a" } }]),
    assistantToolCalls([{ name: "fork", arguments: { goal: "first", mode: "background" } }]),
    assistantToolCalls([{ name: "read", arguments: { path: "b" } }]),
    assistantToolCalls([{ name: "fork", arguments: { goal: "second" } }]),
    assistantText("finished"));
  model.enqueueForRole("work", async () => {
    await gate.promise;
    return assistantToolCalls([{ name: "read", arguments: { path: "a" } }]);
  }, async () => {
    gate.resolve();
    await harness.waitForBackgroundWork();
    return assistantText("foreground report");
  }, () => {
    parentStatusDuringBackgroundCall = store.getBranch(main.id)!.runStatus;
    return assistantText("background report");
  });
  try {
    await harness.submitUserMessage({ surfaceId: main.surfaceId, text: "Observe" });
    const [first, second, backgroundNext] = model.capturedCalls.filter(c => c.branch.role === "work");
    assert.equal(parentStatusDuringBackgroundCall, "suspended");
    assert.equal(second!.sessionId, main.id);
    assert.equal(backgroundNext!.sessionId, first!.branch.id);
    assert.match(JSON.stringify(first!.projected.context.messages), /early observation/);
    assert.match(JSON.stringify(second!.projected.context.messages), /early observation.*late observation/);
    const calls = model.capturedCalls.filter(c => c.branch.id === main.id);
    for (const [i, call] of calls.entries()) {
      const previous = calls[i - 1]?.projected.context.messages ?? [];
      assert.deepEqual(call.projected.context.messages.slice(0, previous.length), previous);
      assert.doesNotMatch(JSON.stringify(call.projected.context.messages), /<active_work>/);
    }
    assert.match(JSON.stringify(calls.at(-1)!.projected.context.messages), /foreground report/);
  } finally {
    gate.resolve();
    await harness.waitForBackgroundWork();
  }
});

test("nested work inherits live files and taint but leaves its proposal open", async () => {
  const { root, harness, store, model, identityId, fork } = fixture();
  write(root, "note", "host");
  const parent = fork();
  assert.deepEqual(parent.taint, []);
  model.enqueueForBranch(parent.id, bash("echo changed > note"),
    assistantToolCalls([{ name: "fork", arguments: { goal: "nested edits" } }]),
    assistantText("outer done"));
  model.enqueueForRole("work", bash("cat note && touch nested"), assistantText("nested done"));
  await harness.runBranch(parent.id);
  const nested = store.listBranches(identityId).find(branch => branch.parentBranchId === parent.id)!;
  const [first, second] = model.capturedCalls.filter(call => call.branch.id === nested.id);
  assert.ok(first!.branch.taint.includes("audience:private"));
  assert.match(JSON.stringify(first!.projected.context.messages), /echo changed/);
  assert.match(JSON.stringify(second!.projected.context.messages.at(-1)), /changed/);
  assert.equal(store.listProposals(identityId, { branchId: nested.id })[0]!.status, "open");
  assert.equal(readFileSync(join(root, "note"), "utf8"), "host");
  assert.ok(!existsSync(join(root, "nested")));
  assert.ok(!existsSync(join(parent.workspaceRef!, "nested")));
});

test("direct auto_fold forks serialize with byte-identical tools and sticky foreground cache affinity", async () => {
  const { harness, model, main, store } = fixture({ workMode: "direct", foreground: "auto_fold" });
  model.enqueueForRole("main", assistantToolCalls([{
    name: "fork", arguments: { goal: "build" },
  }]), assistantText("Finished"));
  model.enqueueForRole("work", bash("echo built > output"),
    assistantToolCalls([{ name: "read", arguments: { path: "output" } }]), assistantText("direct report"));
  await harness.submitUserMessage({ surfaceId: main.surfaceId, text: "Build" });
  const [parent, resumed] = model.capturedCalls.filter(call => call.branch.id === main.id);
  const workers = model.capturedCalls.filter(call => call.branch.role === "work");
  assert.equal(workers.length, 3);
  assert.equal(workers[0]!.branch.depth, 1);
  const prefix = parent!.projected.context;
  assert.match(prefix.tools!.find(tool => tool.name === "fork")!.description, /edits this workspace in place/);
  assert.deepEqual(prefix.tools?.map(tool => tool.name), ["read", "write", "edit", "bash", "fork"]);
  for (const worker of workers) {
    assert.equal(worker.projected.context.systemPrompt, prefix.systemPrompt);
    assert.equal(JSON.stringify(worker.projected.context.tools), JSON.stringify(prefix.tools));
    assert.equal(worker.projected.prefixDigest, parent!.projected.prefixDigest);
    assert.equal(JSON.stringify(worker.projected.context.messages.slice(0, prefix.messages.length)), JSON.stringify(prefix.messages));
    assert.equal(worker.sessionId, main.id);
    assert.equal(worker.disableContinuation, true);
  }
  assert.equal(resumed!.sessionId, main.id);
  assert.equal(resumed!.disableContinuation, false);
  assert.match(JSON.stringify(resumed!.projected.context.messages), /direct report/);
  assert.equal(store.getBranch(main.id)!.runStatus, "idle");
});

test("large bash output finishes, paginates through read and stays private across surfaces", async () => {
  const { harness, model, main, store, identityId, fork } = fixture();
  const worker = fork();
  model.enqueueForBranch(worker.id,
    bash("node -e 'console.log((\"x\".repeat(100) + \"\\n\").repeat(20000) + \"terminal marker\")'"),
    assistantText("printed"));
  await harness.runBranch(worker.id);
  const output = store.getAncestry(store.getBranch(worker.id)!.headEventId!).findLast(e => e.kind === "tool_result")!;
  const id = output.artifactRefs[0]!;
  assert.ok(store.getArtifact(id)!.byteLength > 1.5 * 1024 * 1024);
  assert.match(JSON.stringify(output.payload), /"isError":false/);
  assert.match(store.readArtifactContent(id)!, /terminal marker\n$/);
  const page = assistantToolCalls([{ name: "read", arguments: { path: "artifact:" + id, offset: 20001, limit: 1 } }]);
  model.enqueueForRole("main", page, assistantText("read"), page, assistantText("denied"));
  await harness.submitUserMessage({ surfaceId: main.surfaceId, text: "Show the end" });
  assert.match(JSON.stringify(model.capturedCalls.at(-1)!.projected.context.messages.at(-1)), /terminal marker/);
  const { surface } = store.createSurface({
    identityId, id: "group:lab", audienceKind: "group", allowedScopes: ["public", "audience:group:lab"],
  });
  await harness.submitUserMessage({ surfaceId: surface.id, text: "Show the end" });
  const denied = JSON.stringify(model.capturedCalls.at(-1)!.projected.context.messages);
  assert.match(denied, /Artifact unavailable/);
  assert.doesNotMatch(denied, /terminal marker/);
  const group = harness.fork(harness.anchor(worker.id).id, {
    goal: "public review", targetSurfaceId: surface.id, workspaceMode: "worktree_copy", worldSource: "parent_live",
  });
  assert.deepEqual(group.capabilities, []);
  assert.deepEqual(group.overlay, {});
  assert.deepEqual(readdirSync(group.workspaceRef!), []);
  assert.doesNotMatch(JSON.stringify(harness.project(group.id).context), /terminal marker/);
});

test("artifact reads enforce UTF-8, identity ownership and live revocation", async () => {
  const { harness, model, main, store, identityId } = fixture();
  const identity = store.getIdentity(identityId)!;
  const other = store.bootstrapIdentity({
    name: "Other", systemPrompt: "Other", config: identity.config,
    defaultCapabilities: identity.defaultCapabilities, budgetLimit: identity.budgetLimit,
  });
  const artifact = (branch: BranchRecord, content: string | Buffer, secrecy: string[] = []) =>
    store.createArtifact({
      identityId: branch.identityId, branchId: branch.id, content, secrecy,
      kind: "tool_output", evidenceKind: "tool_observation",
    }).id;
  const foreign = artifact(other.mainBranch, "foreign data");
  const invalid = artifact(main, Buffer.from([0xff, 0xfe]));
  const revoked = artifact(main, "revoked data", ["audience:private"]);
  store.revokeScopes(identityId, ["audience:private"]);
  model.enqueueForBranch(main.id, assistantToolCalls([foreign, invalid, revoked].map(id => ({
    name: "read", arguments: { path: id },
  }))));
  await harness.runBranch(main.id);
  const results = store.getAncestry(store.getBranch(main.id)!.headEventId!)
    .filter(event => event.kind === "tool_result").map(event => JSON.stringify(event.payload));
  assert.equal(results.length, 3);
  assert.match(results[0]!, /Artifact unavailable/);
  assert.match(results[1]!, /Expected a UTF-8 text artifact/);
  assert.match(results[2]!, /Artifact unavailable/);
  assert.doesNotMatch(results.join(""), /foreign data|revoked data/);
});

test("a concurrent background fork uses its own session after the first matching prefix", async () => {
  const { main, model, harness, root } = fixture({ foreground: "auto_fold", workMode: "virtual_overlay" });
  write(root, "input", "source");
  const resumeChild = Promise.withResolvers<void>();
  model.enqueueForBranch(main.id, assistantToolCalls([{
    name: "fork", arguments: { goal: "process input", mode: "background" },
  }]), async () => {
    resumeChild.resolve();
    await harness.waitForBackgroundWork();
    return assistantText("parent complete");
  });
  model.enqueueForRole("work", async () => {
    await resumeChild.promise;
    return assistantToolCalls([{ name: "read", arguments: { path: "input" } }]);
  }, assistantText("child complete"));
  await harness.submitUserMessage({ surfaceId: main.surfaceId, text: "Process" });
  await harness.waitForBackgroundWork();
  const [first, second] = model.capturedCalls.filter(call => call.branch.role === "work");
  assert.equal(first!.sessionId, main.id);
  assert.equal(first!.disableContinuation, true);
  assert.equal(second!.sessionId, first!.branch.id);
  assert.equal(second!.disableContinuation, false);
});

test("unrestricted direct file tools handle external text and images while enforcing protected paths", async () => {
  const { harness, model, root, main, store, identityId } = fixture({ workMode: "direct", foreground: "auto_fold" });
  const base = dirname(root);
  const file = join(base, "results/out.csv");
  const png = join(base, "input.png");
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  writeFileSync(png, bytes);
  const denied = [".env", ".env.local", "auth.json", ".private/data", ".ithaca/file", ".git/config"];
  for (const name of denied) write(base, name, "protected");
  symlinkSync(join(base, ".env"), join(base, "alias"));
  const blocked = [...denied, "alias"].map(name => join(base, name));
  model.enqueue(assistantToolCalls([
    { name: "write", arguments: { path: file, content: "before" } },
    { name: "edit", arguments: { path: file, oldText: "before", newText: "after" } },
    { name: "read", arguments: { path: file } },
    { name: "read", arguments: { path: png } },
    ...blocked.flatMap(path => [
      { name: "read", arguments: { path } },
      { name: "write", arguments: { path, content: "discard" } },
      { name: "edit", arguments: { path, oldText: "protected", newText: "discard" } },
    ]),
  ]), assistantText("done"));
  await harness.submitUserMessage({ surfaceId: main.surfaceId, text: "process files" });
  const results = model.capturedCalls[1]!.projected.context.messages.filter(m => m.role === "toolResult");
  assert.equal(results.length, 4 + blocked.length * 3);
  assert.equal(readFileSync(file, "utf8"), "after");
  assert.deepEqual(results[2]!.content, [{ type: "text", text: "after" }]);
  assert.deepEqual(results[3]!.content.at(-1), { type: "image", mimeType: "image/png", data: bytes.toString("base64") });
  assert.ok(results.slice(4).every(m => m.isError));
  for (const path of blocked) assert.equal(readFileSync(path, "utf8"), "protected");
  store.revokeScopes(identityId, ["path:unrelated"]);
  model.enqueue(assistantToolCalls([{ name: "read", arguments: { path: file } }]), assistantText("done"));
  await harness.submitUserMessage({ surfaceId: main.surfaceId, text: "read again" });
  const last = model.capturedCalls.at(-1)!.projected.context.messages.at(-1);
  assert.ok(last?.role === "toolResult" && last.isError);
});
