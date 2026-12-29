import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  assistantText, assistantToolCalls, createHarness, createPolicyEngine, createProjector, createToolRegistry,
  ensureIthacaHome, loadIthacaConfig, openSqliteStore, resolveIthacaPaths, ScriptedModelDriver, sha256Hex,
} from "../src/index.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "ithaca-bench-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project");
  mkdirSync(root);
  const env = { ITHACA_HOME: join(base, "home"), HOME: base, PATH: process.env.PATH };
  const paths = resolveIthacaPaths({ env, workspaceRoot: root });
  ensureIthacaHome(paths);
  const cli = (...args: string[]) => spawnSync(process.execPath,
    ["src/cli/main.ts", "--workspace", root, ...args], { env, encoding: "utf8", timeout: 15000 });
  return { root, paths, base, cli };
}

function fixture(workWorkspaceMode: "worktree_copy" | "direct") {
  const { root, paths } = sandbox();
  const config = loadIthacaConfig({ paths, env: {} });
  const store = openSqliteStore(paths.dbPath, { blobDir: paths.blobDir });
  cleanups.push(() => store.close());
  const { identity, privateSurface } = store.bootstrapIdentity({
    name: "Test", systemPrompt: config.systemPrompt, workspaceRoot: root,
    config: { ...config.identityConfigBase, defaultModel: { provider: "test", modelId: "scripted" }, blobDir: paths.blobDir },
    defaultCapabilities: config.defaultCapabilities, budgetLimit: config.budgetLimit,
  });
  const model = new ScriptedModelDriver(() => assistantText("Done"));
  model.enqueueForRole("main", assistantToolCalls([{ name: "fork", arguments: { goal: "Build" } }]));
  const policy = createPolicyEngine();
  const harness = createHarness({
    identityId: identity.id, workspaceRoot: root, store, model, policy, projector: createProjector(policy),
    tools: createToolRegistry({ foregroundWriteMode: "fork_only" }),
    workWorkspaceMode, proposalJoinMode: "auto_clean", autoProposeBackground: true,
  });
  async function run(command: string) {
    model.enqueueForRole("work", assistantToolCalls([{ name: "bash", arguments: { command } }]));
    await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Build" });
    await harness.waitForBackgroundWork();
    const worker = store.listBranches(identity.id, { role: "work" })[0]!;
    assert.equal(worker.workspaceMode, workWorkspaceMode);
    const proposal = store.listProposals(identity.id, { branchId: worker.id })[0]!;
    assert.equal(proposal.status, "resolved");
    return proposal.items.flatMap(item => item.patchDraft ? [item.patchDraft] : []);
  }
  return { root, store, run, model };
}

test("auto_clean merges binary creates, edits, deletes and executable changes", async () => {
  const { root, store, run } = fixture("worktree_copy");
  const png = Buffer.from([137, 80, 78, 71, 0, 255]);
  const elf = Buffer.from([127, 69, 76, 70, 0, 128]);
  writeFileSync(join(root, "plot.png"), elf);
  writeFileSync(join(root, "old"), png);
  writeFileSync(join(root, "script"), "echo hello\n", { mode: 0o644 });
  writeFileSync(join(root, "private"), "before", { mode: 0o700 });
  writeFileSync(join(root, "disable"), "data", { mode: 0o755 });
  const drafts = await run([
    "printf '\\211PNG\\000\\377' > plot.png", "printf '\\177ELF\\000\\200' > app",
    "chmod +x app script", "chmod -x disable", "echo changed > private", "rm old",
  ].join(" && "));
  for (const [path, bytes] of [["plot.png", png], ["app", elf]] as const) {
    const draft = drafts.find(p => p.relativePath === path)!;
    assert.equal(draft.binary, true);
    assert.match(draft.diffPreview, /^binary (modify|create) .+ \(6 bytes, sha256 /);
    assert.equal(draft.targetSha256, sha256Hex(bytes));
    assert.deepEqual(readFileSync(join(root, path)), bytes);
    const id = draft.stagedArtifactId!;
    assert.deepEqual(store.readArtifactBytes(id), bytes);
    const artifact = store.getArtifact(id)!;
    assert.equal(artifact.inlineText, null);
    writeFileSync(artifact.blobPath!, "corrupt");
    assert.throws(() => store.readArtifactBytes(id), /hash mismatch/);
  }
  assert.equal(existsSync(join(root, "old")), false);
  assert.equal(statSync(join(root, "app")).mode & 0o777, 0o755);
  assert.equal(statSync(join(root, "script")).mode & 0o777, 0o755);
  assert.equal(statSync(join(root, "private")).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, "disable")).mode & 0o111, 0);
});

test("direct fork tools write through and auto-join only the conclusion", async () => {
  const { run, model, root } = fixture("direct");
  model.enqueueForRole("work",
    assistantToolCalls([{ name: "write", arguments: { path: "out", content: "before" } }]),
    assistantToolCalls([{ name: "edit", arguments: { path: "out", oldText: "before", newText: "after" } }]),
  );
  assert.deepEqual(await run("echo '!' >> out"), []);
  assert.equal(readFileSync(join(root, "out"), "utf8"), "after!\n");
});

test("single task preserves multiline input, waits for its fork, and writes usage", () => {
  const { cli, base, root, paths } = sandbox();
  const task = join(base, "task.md");
  const result = join(base, "out.json");
  const prompt = "Benchmark queue.json\n\n```sh\necho test\n```\n";
  writeFileSync(task, prompt);
  const child = cli("--demo", "--task-file", task, "--result-json", result,
    "--work-mode", "worktree_copy", "--foreground-write", "fork_only", "--join-mode", "auto_clean");
  assert.equal(child.status, 0, child.stderr);
  const report = JSON.parse(readFileSync(result, "utf8"));
  assert.equal(report.ok, true);
  assert.equal(report.workWorkspaceMode, "worktree_copy");
  assert.equal(report.activity.splits, 0);
  assert.equal(report.activity.forks, 1);
  assert.equal(report.activity.proposalsCreated, 1);
  assert.equal(report.activity.receiptsApplied, 1);
  assert.deepEqual(report.activity.branchErrors, []);
  assert.equal(report.usage.modelCalls, report.calls.length);
  assert.ok(report.usage.modelCalls >= 5);
  assert.equal(JSON.parse(readFileSync(join(root, "queue.json"), "utf8")).concurrency, 4);
  const db = openSqliteStore(join(paths.dataDir, "demo.sqlite"));
  cleanups.push(() => db.close());
  const main = db.listBranches("id_self", { role: "main" })[0]!;
  const users = db.getAncestry(main.headEventId!).filter(event => event.kind === "user");
  assert.deepEqual(users.map(event => "text" in event.payload && event.payload.text), [prompt]);
});

test("headless runs require credentials or explicit --demo", () => {
  const { cli, root } = sandbox();
  const child = cli("--task", "hello");
  assert.equal(child.status, 2, child.stderr);
  assert.match(child.stderr, /No live model credentials configured/);
  assert.equal(existsSync(join(root, "queue.json")), false);
});
