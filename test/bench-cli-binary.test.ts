import { CompactionFixtureDriver } from "./compaction-fixtures.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  assistantText, assistantToolCalls, createHarness, createPolicyEngine, createProjector, createToolRegistry,
  ensureIthacaHome, loadIthacaConfig, openSqliteStore, resolveIthacaPaths, sha256Hex,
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
    ["src/cli/main.ts", "--fork-surface", "v1", "--workspace", root, ...args], { env, encoding: "utf8", timeout: 15000 });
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
  const model = new CompactionFixtureDriver(() => assistantText("Done"));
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
    if (workWorkspaceMode === "direct") {
      assert.equal(proposal, undefined);
      return [];
    }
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

test("direct fork tools write through and return the conclusion once", async () => {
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
  assert.equal(report.terminalReason, "completed");
  assert.equal(report.calls[0].stopReason, "toolUse");
  assert.match(report.finalReply, /^Started background work/);
  assert.ok(child.stdout.includes(report.finalReply));
  assert.equal(report.workWorkspaceMode, "worktree_copy");
  assert.equal(report.activity.splits, 0);
  assert.equal(report.activity.forks, 1);
  assert.equal(report.forkTrace.length, 1);
  assert.equal(report.forkTrace[0].role, "work");
  assert.match(report.forkTrace[0].goal, /queue.json/);
  assert.equal(report.toolTrace[0].toolName, "fork");
  assert.ok(report.toolTrace.some((tool: { branchId: string }) => tool.branchId === report.forkTrace[0].branchId));
  for (const tool of report.toolTrace) {
    assert.deepEqual(Object.keys(tool).sort(), ["branchId", "durationMs", "isError", "toolName"]);
    assert.ok(tool.durationMs >= 0);
    assert.equal(tool.isError, false);
  }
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

test("headless completion skips idle compaction and reports turn exhaustion on restart", () => {
  const { cli, base, paths } = sandbox();
  const result = join(base, "report.json");
  const compaction = { softLimitTokens: 200, keepRecentTokens: 1, hardReserveTokens: 5000 };
  writeFileSync(paths.configPath, JSON.stringify({ compaction, autoCompactBackground: true }));
  const done = cli("--demo", "--task", "Hello", "--result-json", result);
  assert.equal(done.status, 0, done.stderr);
  const first = JSON.parse(readFileSync(result, "utf8"));
  assert.equal(first.activity.compactions, 0);
  assert.equal(first.activity.compactionsCommitted, 0);
  assert.deepEqual(first.activity.compactionDiscarded, {});
  assert.equal(first.usage.modelCalls, 1);
  writeFileSync(paths.configPath, JSON.stringify({ budgetLimit: { maxTurns: 1 } }));
  const failed = cli("--demo", "--task", "bench queue", "--foreground-write", "auto_fold",
    "--work-mode", "direct", "--result-json", result);
  assert.equal(failed.status, 1, failed.stderr);
  const last = JSON.parse(readFileSync(result, "utf8"));
  assert.equal(last.ok, false);
  assert.equal(last.terminalReason, "budget_exceeded");
  assert.match(last.error, /Turn limit \(1\) exceeded/);
  const db = openSqliteStore(join(paths.dataDir, "demo.sqlite"));
  cleanups.push(() => db.close());
  const main = db.listBranches("id_self", { role: "main" })[0]!;
  assert.equal(main.workspaceMode, "direct");
  assert.equal(main.budgetLimit.maxTurns, 1);
  assert.equal(db.getIdentity("id_self")!.budgetLimit.maxTurns, 1);
});

test("headless compaction telemetry counts actual commits and buckets branch-specific no-cut errors", () => {
  const { cli, base, paths } = sandbox();
  const result = join(base, "report.json");
  const compaction = { softLimitTokens: 200, keepRecentTokens: 1, hardReserveTokens: 100 };
  writeFileSync(paths.configPath, JSON.stringify({ compaction, autoCompactBackground: true }));
  const run = (text: string) => {
    const child = cli("--demo", "--task", text, "--result-json", result);
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(readFileSync(result, "utf8")).activity;
  };
  const first = run("Hello");
  assert.deepEqual(first.compactionDiscarded, { no_safe_cut: 1 });
  assert.equal(first.compactions, 0);
  assert.equal(first.compactionsCommitted, 0);
  const second = run("Hello again");
  assert.equal(second.compactions, 1);
  assert.equal(second.compactionsCommitted, 1);
  assert.deepEqual(second.compactionDiscarded, {});
});

test("headless runs require credentials or explicit --demo", () => {
  const { cli, root } = sandbox();
  const child = cli("--task", "hello");
  assert.equal(child.status, 2, child.stderr);
  assert.match(child.stderr, /No live model credentials configured/);
  assert.equal(existsSync(join(root, "queue.json")), false);
});

test("review regressions: chmod +x respects 0600->0700 privacy, binary overlay never hash-mismatches read/grep, and headless fails on worker error", async () => {
  const { root, paths, base, cli } = sandbox();
  const config = loadIthacaConfig({ paths, env: {} });
  const store = openSqliteStore(paths.dbPath, { blobDir: paths.blobDir });
  cleanups.push(() => store.close());
  const { identity, mainBranch, privateSurface } = store.bootstrapIdentity({
    name: "Test", systemPrompt: config.systemPrompt, workspaceRoot: root,
    config: { ...config.identityConfigBase, defaultModel: { provider: "test", modelId: "scripted" }, blobDir: paths.blobDir },
    defaultCapabilities: config.defaultCapabilities, budgetLimit: config.budgetLimit,
  });
  const model = new CompactionFixtureDriver(() => assistantText("Done"));
  const policy = createPolicyEngine();
  const harness = createHarness({
    identityId: identity.id, workspaceRoot: root, store, model, policy, projector: createProjector(policy),
    tools: createToolRegistry({ foregroundWriteMode: "fork_only" }),
    workWorkspaceMode: "worktree_copy", proposalJoinMode: "auto_clean", autoProposeBackground: true,
  });

  // 1. 0o600 file made executable becomes 0o700 (NOT world-readable 0o755)
  const rawBin = Buffer.from([0xff, 0xfe, 0x00, 0x42]);
  writeFileSync(join(root, "owner_only.sh"), "#!/bin/sh\necho secret\n", { mode: 0o600 });
  writeFileSync(join(root, "bad_utf8.bin"), rawBin);
  writeFileSync(join(root, "note.txt"), "needle_here\n");

  // Main reads invalid-UTF8 binary file twice + greps workspace without Artifact hash mismatch!
  model.enqueueForRole("main",
    assistantToolCalls([{ name: "read", arguments: { path: "bad_utf8.bin" } }]),
    assistantToolCalls([
      { name: "read", arguments: { path: "bad_utf8.bin" } },
      { name: "grep", arguments: { pattern: "needle_here" } },
      { name: "fork", arguments: { goal: "chmod and stage binary" } },
    ]),
  );
  model.enqueueForRole("work",
    assistantToolCalls([{ name: "bash", arguments: { command: "chmod u+x owner_only.sh && printf '\\377\\376\\000\\077' > staged.bin" } }]),
  );
  await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Check binary and chmod" });
  await harness.waitForBackgroundWork();
  assert.equal(statSync(join(root, "owner_only.sh")).mode & 0o777, 0o700);

  // Nested copyToOverlay with binary staged file also survives read/grep and inspect() returns binary metadata
  const wtParent = harness.fork(harness.anchor(mainBranch.id).id, { goal: "wt", workspaceMode: "worktree_copy" });
  writeFileSync(join(wtParent.workspaceRef!, "child.bin"), rawBin);
  const vChild = harness.fork(harness.anchor(wtParent.id).id, { goal: "vo", workspaceMode: "virtual_overlay" });
  model.enqueueForBranch(vChild.id,
    assistantToolCalls([
      { name: "grep", arguments: { pattern: "needle_here" } },
      { name: "read", arguments: { path: "child.bin" } },
    ]),
    assistantText("Virtual child read binary safely"),
  );
  await harness.runBranch(vChild.id);
  const binArtifactId = vChild.overlay["child.bin"]?.stagedArtifactId!;
  const inspected = harness.inspect(binArtifactId, privateSurface.id);
  assert.equal(inspected.allowed, true);
  assert.match(String((inspected.data as { content: string }).content), /^\[binary artifact: 4 bytes/);
  harness.cancel(vChild.id);
  harness.cancel(wtParent.id);

  // 2. Headless CLI exits non-zero (1) with ok: false when background worker hits an upstream API error!
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  let mainCalls = 0;
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (body.includes("fork_context")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Upstream worker API boom" } }));
        return;
      }
      mainCalls++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (mainCalls === 1) {
        res.end([
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "fork", arguments: JSON.stringify({ goal: "fail in bg", mode: "background" }) } }] }, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}`,
          "data: [DONE]",
          "",
        ].join("\n\n"));
      } else {
        res.end([
          `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Started worker" }, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } })}`,
          "data: [DONE]",
          "",
        ].join("\n\n"));
      }
    });
  });
  await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => srv.close());
  const port = (srv.address() as { port: number }).port;
  writeFileSync(paths.configPath, JSON.stringify({
    defaultModel: "mock/mock-model",
    providers: { mock: { api: "openai-completions", baseUrl: `http://127.0.0.1:${port}/v1`, allowKeyless: true, models: ["mock-model"] } },
  }));
  const errOut = join(base, "err-result.json");
  const exitCode = await new Promise<number | null>((resolve) => {
    const proc = spawn(process.execPath, ["src/cli/main.ts", "--fork-surface", "v1", "--workspace", root, "--task", "Trigger background failure", "--result-json", errOut], {
      env: { ITHACA_HOME: paths.homeDir, HOME: base, PATH: process.env.PATH },
      stdio: "ignore",
    });
    proc.on("exit", (code) => resolve(code));
  });
  assert.equal(exitCode, 1);
  const errReport = JSON.parse(readFileSync(errOut, "utf8"));
  assert.equal(errReport.ok, false);
  assert.equal(errReport.terminalReason, "error");
  assert.equal(errReport.finalReply, "Started worker");
  assert.equal(errReport.activity.branchErrors.length, 1);
  assert.ok(typeof errReport.error === "string" && errReport.error.length > 0);
});

test("hotfix: reasoningEffort wire forwarding, absolute scopePaths normalization, direct foreground fork summary, and work-branch compaction", async () => {
  const { root, paths, base } = sandbox();
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(root, "sub", "target.txt"), "initial\n");

  // 1. Custom openai-responses provider honors --reasoning-effort xhigh (enabling reasoning + encrypted_content)
  const { buildConfiguredModels, FileCredentialStore } = await import("../src/config/index.ts");
  const { PiAiModelDriver } = await import("../src/model/index.ts");
  const models = buildConfiguredModels({
    credentials: new FileCredentialStore(paths.authPath),
    providers: {
      magpie: {
        api: "openai-responses",
        baseUrl: "http://127.0.0.1:9/v1",
        allowKeyless: true,
        models: ["chatgpt-api/gpt-6-astra", { id: "chatgpt-api/gpt-6-astra-explicit", reasoning: true }],
      },
    },
    defaultReasoning: true,
  });
  const registered = models.getModel("magpie", "chatgpt-api/gpt-6-astra");
  assert.ok(registered);
  assert.equal(registered.reasoning, true);

  let capturedWire: Record<string, unknown> | undefined;
  const driver = new PiAiModelDriver(models, "xhigh");
  const abort = new AbortController();
  const abortedRes = await driver.complete({
    branch: {} as never,
    modelRef: { provider: "magpie", modelId: "chatgpt-api/gpt-6-astra" },
    projected: {
      context: { systemPrompt: "Test", messages: [{ role: "user", content: "hi", timestamp: 0 }], tools: [] },
      toolChoice: "auto",
      prefixDigest: "p",
      tokenEstimate: 10,
      activeCardIds: [],
      suffixOnly: false,
      omittedByAudienceCount: 0,
      omittedOpenToolGroupsCount: 0,
      checkpointBypassedForTaint: false,
    },
    signal: abort.signal,
    onPayload(payload) {
      capturedWire = payload as Record<string, unknown>;
      abort.abort();
    },
  });
  assert.equal(abortedRes.message.stopReason, "aborted");
  assert.deepEqual(capturedWire?.reasoning, { effort: "xhigh", summary: "auto" });
  assert.ok(Array.isArray(capturedWire?.include) && (capturedWire.include as string[]).includes("reasoning.encrypted_content"));

  let capturedMaxWire: Record<string, unknown> | undefined;
  const maxDriver = new PiAiModelDriver(models, "max");
  const maxAbort = new AbortController();
  await maxDriver.complete({
    branch: {} as never,
    modelRef: { provider: "magpie", modelId: "chatgpt-api/gpt-6-astra-explicit" },
    projected: {
      context: { systemPrompt: "Test", messages: [{ role: "user", content: "hi", timestamp: 0 }], tools: [] },
      toolChoice: "auto",
      prefixDigest: "p",
      tokenEstimate: 10,
      activeCardIds: [],
      suffixOnly: false,
      omittedByAudienceCount: 0,
      omittedOpenToolGroupsCount: 0,
      checkpointBypassedForTaint: false,
    },
    signal: maxAbort.signal,
    onPayload(payload) {
      capturedMaxWire = payload as Record<string, unknown>;
      maxAbort.abort();
    },
  });
  assert.deepEqual(capturedMaxWire?.reasoning, { effort: "max", summary: "auto" });

  // 2. Absolute workspace-contained scopePaths normalize to relative paths; external paths don't strip fs.read/fs.write;
  //    direct-mode foreground fork returns worker summary + in-place marker; work branch runs ContextView compaction at hard limit.
  const store = openSqliteStore(paths.dbPath, { blobDir: paths.blobDir, durability: "normal" });
  cleanups.push(() => store.close());
  const policy = createPolicyEngine();
  const projector = createProjector(policy);
  const tools = createToolRegistry({ foregroundWriteMode: "fork_only" });
  const boot = store.bootstrapIdentity({
    id: "id_self",
    name: "Ithaca",
    systemPrompt: "Test",
    config: {
      forkMode: "model_assisted",
      defaultModel: { provider: "demo", modelId: "scripted" },
      reasoningEffort: "high",
      compaction: { softLimitTokens: 900, keepRecentTokens: 150, hardReserveTokens: 200 },
      zone0MemoryBudgetTokens: 600,
      forkContextBudgetTokens: 800,
      maxConcurrentWork: 4,
      inlineReadMaxRounds: 1,
      inlineReadMaxBytes: 4096,
      artifactInlineMaxBytes: 32_768,
      blobDir: paths.blobDir,
      durability: "normal",
    },
    defaultCapabilities: [
      { kind: "fs.read", roots: ["."] },
      { kind: "fs.write", roots: ["."], mode: "stage_patch" },
      { kind: "exec.bash", network: true },
      { kind: "branch.fork", allowedRoles: ["work"], maxDepth: 2 },
      { kind: "commit.workspace", roots: ["."] },
    ],
    budgetLimit: { maxTokens: 500_000, maxTurns: 100, maxDepth: 3 },
    workspaceRoot: root,
  });

  let sawForkToolResult = "";
  let workStep = 0;
  const scripted = new CompactionFixtureDriver((input) => {
    assert.equal(input.reasoningEffort, "high");
    if (input.projected.suffixOnly) {
      return assistantText(JSON.stringify({
        summary: "Compacted long work branch context.",
        activeConstraints: ["finish direct edit"],
        openQuestions: [],
      }));
    }
    if (input.branch.role === "main") {
      const forkResult = input.projected.context.messages.findLast((m) => m.role === "toolResult");
      if (forkResult) {
        sawForkToolResult = forkResult.content.map((c) => ("text" in c ? c.text : "")).join("\n");
        return assistantText("Main confirmed direct work completion.");
      }
      return assistantToolCalls([{
        name: "fork",
        arguments: {
          goal: "Edit sub/target.txt and verify",
          scopePaths: [join(root, "sub")],
          mode: "background",
        },
      }]);
    }
    workStep++;
    if (workStep === 1) {
      // Check absolute workspace paths on a shell-enabled worker.
      return assistantToolCalls([
        { name: "read", arguments: { path: join(root, "sub", "target.txt") } },
        {
          name: "edit",
          arguments: { path: join(root, "sub", "target.txt"), oldText: "initial", newText: "updated-" + "x".repeat(3200) },
        },
      ]);
    }
    if (workStep === 2) {
      return assistantToolCalls([
        { name: "read", arguments: { path: join(root, "sub", "target.txt") } },
        { name: "read", arguments: { path: join(base, "external-results") } },
      ]);
    }
    return assistantText("Root cause fixed in sub/target.txt and verified with 12/12 passing checks.");
  });

  const harness = createHarness({
    identityId: boot.identity.id,
    workspaceRoot: root,
    store,
    policy,
    projector,
    tools,
    model: scripted,
    workWorkspaceMode: "direct",
    proposalJoinMode: "auto_clean",
    autoProposeBackground: true,
    autoCompactBackground: true,
  });

  const privateSurface = store.listSurfaces(boot.identity.id)[0]!;
  await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Run task in container paths" });
  await harness.waitForBackgroundWork();

  assert.match(readFileSync(join(root, "sub", "target.txt"), "utf8"), /^updated-x+/);
  assert.match(sawForkToolResult, /\[direct workspace: file edits and shell outputs applied in-place\]/);
  assert.match(sawForkToolResult, /Root cause fixed in sub\/target\.txt and verified with 12\/12 passing checks\./);

  const workBranches = store.listBranches(boot.identity.id, { role: "work" });
  assert.equal(workBranches.length, 1);
  const wb = workBranches[0]!;
  assert.ok(wb.capabilities.some((c) => c.kind === "fs.read" && c.roots.includes("sub")));
  assert.ok(wb.capabilities.some((c) => c.kind === "fs.write" && c.roots.includes("sub")));
  assert.ok(wb.activeCheckpointEventId, "Expected long work branch to trigger ContextView compaction");
  const wbEvents = store.getAncestry(wb.headEventId!);
  const extErr = wbEvents
    .filter((e) => e.kind === "tool_result")
    .map((e) => JSON.stringify(e.payload))
    .find((s) => s.includes("external-results"));
  assert.ok(extErr && extErr.includes("Use bash for paths outside"), `Expected bash guidance for external path, got: ${extErr}`);

  // External scopePaths (e.g. ["/results"]) fall back cleanly to workspace root "." instead of wiping fs.read/fs.write
  scripted.enqueueForRole("main",
    assistantToolCalls([{
      name: "fork",
      arguments: { goal: "Write external /results", scopePaths: [join(base, "external-results")], mode: "foreground" },
    }]),
    assistantText("Done external"),
  );
  scripted.enqueueForRole("work", assistantText("Wrote external output via bash."));
  await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Second task with /results path" });
  const wb2 = store.listBranches(boot.identity.id, { role: "work" }).find((b) => b.id !== wb.id)!;
  assert.ok(wb2.capabilities.some((c) => c.kind === "fs.read" && c.roots.includes(".")));
  assert.ok(wb2.capabilities.some((c) => c.kind === "fs.write" && c.roots.includes(".")));
});
