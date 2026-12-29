import assert from "node:assert/strict";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, test } from "node:test";
import {
  assistantText, assistantToolCalls, createHarness, createPolicyEngine, createProjector, createToolRegistry,
  createWorkspaceView, ensureIthacaHome, loadIthacaConfig, openSqliteStore, resolveIthacaPaths, sha256Hex,
  ScriptedModelDriver, type BranchRecord, type Capability, type HarnessEvent, type ProposalRecord,
} from "../src/index.ts";
import { executeSlashCommand } from "../src/cli/commands.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(options: { network?: boolean; legacy?: boolean; commitRoots?: string[] } = {}) {
  const base = mkdtempSync(join(tmpdir(), "ithaca-lifecycle-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project");
  mkdirSync(root);
  const paths = resolveIthacaPaths({ workspaceRoot: root, env: { ITHACA_HOME: join(base, "home") } });
  ensureIthacaHome(paths);
  writeFileSync(paths.configPath, JSON.stringify({ extraDeny: ["credentials/**"] }));
  const config = loadIthacaConfig({ paths, env: {} });
  const store = openSqliteStore(paths.dbPath);
  const capabilities = config.defaultCapabilities.filter(cap => !options.legacy || cap.kind !== "exec.bash");
  for (const cap of capabilities) {
    if (cap.kind === "exec.bash") cap.network = options.network ?? true;
    if (cap.kind === "commit.workspace" && options.commitRoots) cap.roots = options.commitRoots;
  }
  const { identity, mainBranch: main, privateSurface: surface } = store.bootstrapIdentity({
    id: "id_self", name: "Test", systemPrompt: config.systemPrompt, workspaceRoot: root,
    config: { ...config.identityConfigBase, defaultModel: { provider: "test", modelId: "scripted" },
      blobDir: join(root, ".ithaca", "blobs") },
    defaultCapabilities: capabilities, budgetLimit: config.budgetLimit,
  });
  const identityId = identity.id;
  const model = new ScriptedModelDriver(() => assistantText("Done"));
  const policy = createPolicyEngine();
  const makeHarness = (db = store) => createHarness({
    identityId, workspaceRoot: root, store: db, model, policy, projector: createProjector(policy),
    tools: createToolRegistry({ foregroundWriteMode: "fork_only" }),
    workWorkspaceMode: config.workWorkspaceMode, proposalJoinMode: config.proposalJoinMode, autoProposeBackground: true,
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

test("physical deny, revocation, links, file modes and binary filtering cover shell writes and deletes", async () => {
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
  assert.deepEqual(readdirSync(dir).sort(), ["node_modules", "other", "raw", "safe", "script"]);
  assert.ok(lstatSync(join(dir, "safe")).isSymbolicLink());
  assert.ok(statSync(join(dir, "script")).mode & 0o100);
  assert.equal(realpathSync(join(dir, "node_modules")), join(root, "node_modules"));
  model.enqueue(bash(`ls -la; cat .env 2>&1 || true; ./safe
    mkdir .ithaca secrets; echo x > .env; echo x > .ithaca/evil.json; echo x > secrets/new
    printf '\\0' > binary; rm raw other; ln -s /dev/null other; echo yes > allowed`));
  await harness.runBranch(worker.id);
  const calls = JSON.stringify(model.capturedCalls.at(-1)!.projected.context.messages);
  assert.match(calls, /No such file/);
  assert.doesNotMatch(calls, /hidden/);
  const result = harness.finalizeWorkProposal(worker.id)!;
  assert.deepEqual(patches(result).map(p => p.relativePath), ["allowed"]);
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
  assert.ok(!existsSync(first.workspaceRef!) && !existsSync(second.workspaceRef!));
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
