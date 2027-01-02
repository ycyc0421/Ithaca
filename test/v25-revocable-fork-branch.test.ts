import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  assistantText,
  assistantToolCalls,
  BudgetExceededError,
  createHarness,
  createPolicyEngine,
  createProjector,
  createToolRegistry,
  ensureIthacaHome,
  LARGE_FILE_THRESHOLD_BYTES,
  loadIthacaConfig,
  openSqliteStore,
  resolveIthacaPaths,
  ScriptedModelDriver,
  type Capability,
  type ForkSurface,
  type ModelCallInput,
  type ProposalJoinMode,
  type SqliteIthacaStore,
  type ToolResultEventPayload,
  type WorkspaceMode,
} from "../src/index.ts";
import { DeskService } from "../src/server/desks.ts";
import { buildCompactInstruction, buildTurnManifest } from "../src/harness/compaction.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {
      // Best-effort test cleanup.
    }
  }
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface V2FixtureOptions {
  forkSurface?: ForkSurface;
  foregroundWorkspaceMode?: WorkspaceMode;
  workWorkspaceMode?: WorkspaceMode;
  proposalJoinMode?: ProposalJoinMode;
  foregroundWriteMode?: "fork_only" | "auto_fold";
  extraBashDeny?: string[];
  maxTurns?: number;
  branchWaitYieldMs?: number;
  softLimitTokens?: number;
  keepRecentTokens?: number;
  hardReserveTokens?: number;
  autoCompactBackground?: boolean;
  autoDistillBackground?: boolean;
  handler?: (input: ModelCallInput) => Promise<AssistantMessage> | AssistantMessage;
}

function createV2Fixture(opts: V2FixtureOptions = {}) {
  const baseDir = mkdtempSync(join(tmpdir(), "ithaca-v25-"));
  const root = join(baseDir, "workspace");
  const homeDir = join(baseDir, "home");
  mkdirSync(root, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const env = { ITHACA_HOME: homeDir, HOME: baseDir, PATH: process.env.PATH };
  const paths = resolveIthacaPaths({ workspaceRoot: root, env });
  ensureIthacaHome(paths);

  const config = loadIthacaConfig({
    paths,
    env,
    cliForkSurface: opts.forkSurface,
    cliForegroundWorkspaceMode: opts.foregroundWorkspaceMode ?? "direct",
    cliWorkWorkspaceMode: opts.workWorkspaceMode ?? "worktree_copy",
  });
  const store: SqliteIthacaStore = openSqliteStore(paths.dbPath, { blobDir: paths.blobDir });
  cleanups.push(() => {
    try {
      store.close();
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  const capabilities: Capability[] = config.defaultCapabilities.map(cap => {
    if (cap.kind === "exec.bash" && opts.extraBashDeny?.length) {
      return { ...cap, deny: [...(cap.deny ?? []), ...opts.extraBashDeny] };
    }
    return cap;
  });

  const budgetLimit = {
    ...config.budgetLimit,
    ...(opts.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
  };

  const { identity, privateSurface, mainBranch } = store.bootstrapIdentity({
    id: "id_self",
    name: "Ithaca",
    systemPrompt: config.systemPrompt,
    config: {
      ...config.identityConfigBase,
      defaultModel: { provider: "test", modelId: "scripted-v25" },
      compaction: {
        softLimitTokens: opts.softLimitTokens ?? config.identityConfigBase.compaction.softLimitTokens,
        keepRecentTokens: opts.keepRecentTokens ?? config.identityConfigBase.compaction.keepRecentTokens,
        hardReserveTokens: opts.hardReserveTokens ?? config.identityConfigBase.compaction.hardReserveTokens,
      },
      blobDir: paths.blobDir,
    },
    defaultCapabilities: capabilities,
    budgetLimit,
    workspaceMode: opts.foregroundWorkspaceMode ?? "direct",
    workspaceRoot: root,
  });

  const policy = createPolicyEngine();
  const projector = createProjector(policy);
  const forkSurface = opts.forkSurface ?? config.forkSurface;
  const workWorkspaceMode = opts.workWorkspaceMode ?? "worktree_copy";
  const proposalJoinMode = opts.proposalJoinMode ?? "auto_clean";
  const foregroundWriteMode = opts.foregroundWriteMode ?? "auto_fold";

  const tools = createToolRegistry({
    foregroundWriteMode,
    workWorkspaceMode,
    forkSurface,
    proposalJoinMode,
  });

  const model = new ScriptedModelDriver(opts.handler);
  const harness = createHarness({
    identityId: identity.id,
    workspaceRoot: root,
    homeDir,
    store,
    policy,
    projector,
    tools,
    model,
    workWorkspaceMode,
    forkSurface,
    proposalJoinMode,
    ...(opts.branchWaitYieldMs !== undefined ? { branchWaitYieldMs: opts.branchWaitYieldMs } : {}),
    runBudgetLimit: budgetLimit,
    autoProposeBackground: true,
    autoDistillBackground: opts.autoDistillBackground,
    autoCompactBackground: opts.autoCompactBackground ?? false,
  });

  return { baseDir, root, homeDir, paths, env, config, store, policy, projector, tools, model, harness, identity, privateSurface, mainBranch };
}

describe("Ithaca v2.5 Revocable Fork + Branch Architecture", () => {
  it("defaults loadIthacaConfig to forkSurface=v2, exposes static 6-tool surface, and enforces policy validation", () => {
    const fx = createV2Fixture();
    assert.equal(fx.config.forkSurface, "v2");

    // Repo-local .ithaca/config.json cannot override forkSurface
    mkdirSync(join(fx.root, ".ithaca"), { recursive: true });
    writeFileSync(join(fx.root, ".ithaca", "config.json"), JSON.stringify({ forkSurface: "v1" }), "utf8");
    const reloaded = loadIthacaConfig({ paths: fx.paths, env: fx.env });
    assert.equal(reloaded.forkSurface, "v2");
    assert.ok(reloaded.ignoredProjectKeys.includes("forkSurface"));

    const projected = fx.harness.project(fx.mainBranch.id);
    const toolNames = projected.context.tools?.map(t => t.name) ?? [];
    assert.deepEqual(toolNames, ["read", "write", "edit", "bash", "fork", "branch"]);

    const forkTool = projected.context.tools!.find(t => t.name === "fork")!;
    const forkSchema = forkTool.parameters as { properties: Record<string, unknown>; required: string[] };
    assert.deepEqual(Object.keys(forkSchema.properties), ["goal", "context"]);
    assert.deepEqual((forkSchema.properties.context as { enum: string[] }).enum, ["inherit", "fresh"]);
    assert.deepEqual(forkSchema.required, ["goal"]);
    assert.match(forkTool.description, /asynchronous.*workspace snapshot/);
    assert.match(forkTool.description, /inherits prior conversation by default.*fresh/);
    assert.match(forkTool.description, /separate tool transcript.*shares the run budget/);
    assert.match(forkTool.description, /caching may reduce input cost/);
    assert.match(forkTool.description, /only when applied/);
    assert.doesNotMatch(forkTool.description, /reuses cache|without dirtying/);

    // CLI variants retain their names without promising a cache hit or free work.
    const regC = createToolRegistry({
      forkSurface: "v2",
      workWorkspaceMode: "worktree_copy",
      forkPromptVariant: "c2_cost",
      forkPromptLocation: "tool",
    });
    const descC = regC.getToolsForBranch({
      role: "main",
      capabilities: fx.mainBranch.capabilities,
      forkMode: "model_assisted",
      depth: 0,
      workspaceMode: "direct",
    }).find(t => t.name === "fork")!.description;
    assert.match(descC, /shared run budget/);
    assert.match(descC, /caching may reduce input cost/);
    assert.doesNotMatch(descC, /reuses cache/);

    const regE = createToolRegistry({
      forkSurface: "v2",
      workWorkspaceMode: "worktree_copy",
      forkPromptVariant: "e_parallel",
      forkPromptLocation: "tool",
    });
    const descE = regE.getToolsForBranch({
      role: "main",
      capabilities: fx.mainBranch.capabilities,
      forkMode: "model_assisted",
      depth: 0,
      workspaceMode: "direct",
    }).find(t => t.name === "fork")!.description;
    assert.match(descE, /run concurrently/);
    assert.match(descE, /revoke a branch and collect partial work/);

    const branchTool = projected.context.tools!.find(t => t.name === "branch")!;
    const branchSchema = branchTool.parameters as { properties: Record<string, unknown>; required: string[] };
    assert.deepEqual(Object.keys(branchSchema.properties).sort(), ["action", "branchId", "paths"]);
    assert.deepEqual(branchSchema.required, ["action"]);
    assert.deepEqual((branchSchema.properties.action as { enum: string[] }).enum, ["wait", "revoke", "apply"]);

    // Policy checks for branch control calls
    type AuthInput = Parameters<typeof fx.policy.authorizeToolCall>[0];
    const check = (args: AuthInput["arguments"], targetBranch?: AuthInput["targetBranch"]) =>
      fx.policy.authorizeToolCall({
        branch: fx.mainBranch,
        identity: fx.store.getIdentity(fx.identity.id)!,
        surface: fx.privateSurface,
        toolName: "branch",
        arguments: args,
        ...(targetBranch ? { targetBranch } : {}),
      }).kind;

    assert.equal(check({ action: "wait" }), "allow");
    assert.equal(check({ action: "revoke" }), "block"); // missing branchId
    assert.equal(check({ action: "apply" }), "block"); // missing branchId
    assert.equal(check({ action: "wait", paths: ["a.ts"] }), "block"); // paths forbidden on wait
    assert.equal(check({ action: "revoke", branchId: "br_1", paths: ["a.ts"] }), "block"); // paths forbidden on revoke
    assert.equal(check({ action: "apply", branchId: "br_1", paths: [] }), "block"); // empty paths
    assert.equal(check({ action: "apply", branchId: "br_1", paths: ["a.ts", "a.ts"] }), "block"); // duplicate
    assert.equal(check({ action: "apply", branchId: "br_1", paths: ["src/*.ts"] }), "block"); // glob forbidden

    // Valid direct child target passes; non-child or tainted cross-scope fails
    assert.equal(
      check(
        { action: "apply", branchId: "br_child", paths: ["src/ok.ts"] },
        {
          branchId: "br_child",
          identityId: fx.identity.id,
          surfaceId: fx.privateSurface.id,
          parentBranchId: fx.mainBranch.id,
          secrecy: ["public"],
          lifecycleStatus: "completed",
          runStatus: "idle",
        },
      ),
      "allow",
    );
    assert.equal(
      check(
        { action: "apply", branchId: "br_other" },
        {
          branchId: "br_other",
          identityId: fx.identity.id,
          surfaceId: fx.privateSurface.id,
          parentBranchId: "br_someone_else",
          secrecy: ["public"],
          lifecycleStatus: "completed",
          runStatus: "idle",
        },
      ),
      "block",
    );
  });

  it("projects only supported actions for review-only, direct and overlay workspaces", () => {
    const fx = createV2Fixture({ proposalJoinMode: "review" });
    const tools = fx.harness.project(fx.mainBranch.id).context.tools!;
    const branch = tools.find(t => t.name === "branch")!;
    const schema = branch.parameters as { properties: { action: { enum: string[] }; paths?: unknown } };
    assert.deepEqual(schema.properties.action.enum, ["wait", "revoke"]);
    assert.equal(schema.properties.paths, undefined);
    assert.doesNotMatch(JSON.stringify(branch), /apply/i);
    assert.match(tools.find(t => t.name === "fork")!.description, /review only/);
    fx.harness.setProposalJoinMode("auto_clean");
    const unlocked = fx.harness.project(fx.mainBranch.id).context.tools!.find(t => t.name === "branch")!;
    assert.match(JSON.stringify(unlocked.parameters), /"apply"/);
    fx.harness.setProposalJoinMode("review");
    assert.doesNotMatch(JSON.stringify(fx.harness.project(fx.mainBranch.id).context.tools!.find(t => t.name === "branch")), /apply/i);

    const direct = createV2Fixture({ workWorkspaceMode: "direct" });
    const directTools = direct.harness.project(direct.mainBranch.id).context.tools!;
    assert.ok(!directTools.some(t => t.name === "branch"));
    const directDesc = directTools.find(t => t.name === "fork")!.description;
    assert.match(directDesc, /synchronously.*live workspace.*in place/);
    assert.doesNotMatch(directDesc, /staged|asynchronous|snapshot/);

    const overlay = createV2Fixture({ workWorkspaceMode: "virtual_overlay" });
    const overlayDesc = overlay.harness.project(overlay.mainBranch.id).context.tools!.find(t => t.name === "fork")!.description;
    assert.match(overlayDesc, /isolated file overlay without shell execution/);
  });

  it("fork(context: fresh) omits prior messages but inherits the live workspace snapshot and IFC taint", async () => {
    const fx = createV2Fixture({ foregroundWorkspaceMode: "virtual_overlay" });
    fx.model.enqueueForRole("main",
      assistantToolCalls([{ name: "write", arguments: { path: "draft.txt", content: "overlay revision" } }]),
      assistantToolCalls([
        { name: "fork", arguments: { goal: "Read the draft", context: "fresh" } },
        { name: "fork", arguments: { goal: "Compare the draft" } },
      ]),
      assistantText("Await reports."), assistantText("Received."), assistantText("Done."),
    );
    fx.model.enqueueForRole("work",
      assistantToolCalls([{ name: "read", arguments: { path: "draft.txt" } }]),
      assistantText("Read the draft."), assistantText("Compared."),
    );
    await fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "PARENT_HISTORY_SENTINEL", channel: "task" });
    const calls = fx.model.capturedCalls.filter(c => c.branch.role === "work");
    const fresh = calls.filter(c => c.branch.goal === "Read the draft");
    const inherited = calls.find(c => c.branch.goal === "Compare the draft")!;
    assert.match(JSON.stringify(inherited.projected.context.messages), /PARENT_HISTORY_SENTINEL/);
    assert.doesNotMatch(JSON.stringify(fresh.map(c => c.projected.context.messages)), /PARENT_HISTORY_SENTINEL/);
    assert.ok(fresh[0]!.branch.taint.length);
    assert.deepEqual(fresh[0]!.branch.taint, inherited.branch.taint);
    assert.deepEqual(fresh[0]!.branch.taint, fx.privateSurface.allowedScopes);
    assert.match(JSON.stringify(fresh[1]!.projected.context.messages.at(-1)), /overlay revision/);
  });

  for (const delivery of ["wait", "task"] as const) {
    it(`delivers B exactly once after a mixed A-completed/B-running ${delivery} card`, async () => {
      const allowA = deferred();
      const allowB = deferred();
      const fx = createV2Fixture();
      const waitOrFinish = () => delivery === "wait"
        ? assistantToolCalls([{ name: "branch", arguments: { action: "wait" } }])
        : assistantText("Provisional answer");
      fx.model.enqueueForRole("work",
        async () => { await allowA.promise; return assistantText("A_REPORT"); },
        async () => { await allowB.promise; return assistantText("B_REPORT"); },
      );
      fx.model.enqueueForRole("main",
        assistantToolCalls([
          { name: "fork", arguments: { goal: "Inspect A" } },
          { name: "fork", arguments: { goal: "Inspect B" } },
        ]),
        () => { allowA.resolve(); return waitOrFinish(); },
        input => {
          const first = JSON.stringify(input.projected.context.messages.at(-1));
          allowB.resolve();
          assert.match(first, /\[branch br_[\w-]+ completed .*goal: Inspect A.*A_REPORT.*\[branch br_[\w-]+ running/);
          return waitOrFinish();
        },
        assistantText("Both reports received"),
      );
      const result = await fx.harness.submitUserMessage({
        surfaceId: fx.privateSurface.id, text: "Inspect two branches",
        channel: delivery === "task" ? "task" : "interactive",
      });
      await fx.harness.waitForBackgroundWork();
      assert.match(JSON.stringify(result.assistantEvent?.payload), /Both reports received/);
      const events = fx.store.getAncestry(fx.store.getBranch(fx.mainBranch.id)!.headEventId!);
      const deliveries = events.filter(e => e.kind === (delivery === "task" ? "status" : "tool_result"));
      const text = JSON.stringify(deliveries.map(e => e.payload));
      assert.equal(text.match(/A_REPORT/g)?.length, 1);
      assert.equal(text.match(/B_REPORT/g)?.length, 1);
      assert.match(text, /completed .*goal: Inspect B.*B_REPORT/);
    });
  }

  it("wakes unattended waiters on failed publication and protects the only copy of child edits across recovery", async () => {
    const fx = createV2Fixture();
    const finish = deferred();
    let attempts = 0;
    fx.store.createProposal = () => {
      attempts++;
      throw new Error("Simulated publication failure");
    };
    fx.model.enqueueForRole("work",
      assistantToolCalls([{ name: "write", arguments: { path: "lost.txt", content: "not lost" } }]),
      async () => { await finish.promise; return assistantText("Edited."); },
    );
    fx.model.enqueueForRole("main",
      assistantToolCalls([{ name: "fork", arguments: { goal: "Edit lost.txt" } }]),
      () => { finish.resolve(); return assistantText("Waiting for edits."); },
      input => {
        const notice = JSON.stringify(input.projected.context.messages.at(-1));
        assert.match(notice, /\[branch br_[\w-]+ failed .*finalization failed/);
        return assistantToolCalls([{ name: "branch", arguments: { action: "wait", branchId: notice.match(/br_[\w-]+/)![0]! } }]);
      },
      input => {
        assert.match(JSON.stringify(input.projected.context.messages.at(-1)), /finalization failed/);
        return assistantText("Publication failed.");
      },
    );
    const result = await fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Edit", channel: "task" });
    assert.match(JSON.stringify(result.assistantEvent?.payload), /Publication failed/);
    await fx.harness.waitForBackgroundWork();
    const child = fx.store.listBranches(fx.identity.id, { role: "work" })[0]!;
    assert.equal(attempts, 1);
    assert.equal(child.lifecycleStatus, "cancelled");
    assert.equal(fx.store.listProposals(fx.identity.id).length, 0);
    assert.equal(readFileSync(join(child.workspaceRef!, "lost.txt"), "utf8"), "not lost");
    fx.store.close();
    const reopened = openSqliteStore(fx.paths.dbPath, { blobDir: fx.paths.blobDir });
    cleanups.push(() => reopened.close());
    assert.ok(!reopened.listAbandonedWorktrees(fx.identity.id).some(b => b.id === child.id));
  });

  for (const failure of ["error", "interrupt"] as const) {
    it(`stops and salvages active subtrees before returning from unattended parent ${failure}`, async () => {
      const started = deferred();
      const fx = createV2Fixture();
      const hold = async (input: ModelCallInput) => {
        if (input.branch.goal === "Nested edit") started.resolve();
        await new Promise<void>(resolve => input.signal!.addEventListener("abort", () => resolve(), { once: true }));
        return assistantText("Unexpected completion");
      };
      fx.model.enqueueForRole("work",
        assistantToolCalls([{ name: "fork", arguments: { goal: "Nested edit" } }]),
        assistantToolCalls([{ name: "write", arguments: { path: "partial", content: "nested" } }]),
        hold, hold,
      );
      fx.model.enqueueForRole("main",
        assistantToolCalls([{ name: "fork", arguments: { goal: "Outer work" } }]),
        async input => {
          await started.promise;
          if (failure === "error") throw new Error("Main model unavailable");
          fx.harness.abortActiveTurn(input.branch.id);
          return assistantText("Interrupted");
        },
      );
      const run = fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Delegate", channel: "task" });
      if (failure === "error") await assert.rejects(run, /Main model unavailable/);
      else assert.equal((await run).assistantEvent, null);
      const children = fx.store.listBranches(fx.identity.id, { role: "work" });
      assert.equal(children.length, 2);
      for (const child of children) {
        assert.equal(child.lifecycleStatus, "cancelled");
        assert.equal(child.runStatus, "idle");
        assert.equal(existsSync(child.workspaceRef!), false);
      }
      const nested = children.find(c => c.goal === "Nested edit")!;
      const proposals = fx.store.listProposals(fx.identity.id, { branchId: nested.id });
      assert.equal(proposals.length, 1);
      assert.equal(proposals[0]!.items[0]!.patchDraft?.relativePath, "partial");
      await fx.harness.waitForBackgroundWork();
    });
  }

  it("saves isolated foreground budget/deadline edits for review without auto-joining, even under auto_clean", async () => {
    for (const mode of ["git_worktree", "worktree_copy"] as const) {
      const fx = createV2Fixture({ foregroundWorkspaceMode: mode, maxTurns: mode === "git_worktree" ? 1 : 3 });
      fx.model.enqueueForRole("main",
        assistantToolCalls([{ name: "write", arguments: { path: "partial.txt", content: "foreground edits" } }]),
        input => {
          fx.harness.abortActiveTurn(input.branch.id, new BudgetExceededError("Identity deadline exceeded"));
          return assistantText("Too late.");
        },
      );
      await assert.rejects(
        fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Edit foreground", channel: "task" }),
        BudgetExceededError,
      );
      assert.equal(existsSync(join(fx.root, "partial.txt")), false);
      const proposals = fx.store.listProposals(fx.identity.id, { branchId: fx.mainBranch.id });
      assert.equal(proposals.length, 1);
      assert.equal(proposals[0]!.status, "open");
      const item = proposals[0]!.items[0]!;
      assert.equal(item.decision, "pending");
      assert.equal(item.patchDraft?.relativePath, "partial.txt");
      assert.equal(fx.store.readArtifactContent(item.patchDraft!.stagedArtifactId!), "foreground edits");
    }
  });

  it("does not turn a failed foreground salvage into an abandoned orphan or mask the budget error", async () => {
    const fx = createV2Fixture({ foregroundWorkspaceMode: "worktree_copy", maxTurns: 1 });
    fx.store.createProposal = () => { throw new Error("Publication unavailable"); };
    fx.model.enqueueForRole("main", assistantToolCalls([{ name: "write", arguments: { path: "partial.txt", content: "recover me" } }]));
    await assert.rejects(fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Edit" }), BudgetExceededError);
    const branch = fx.store.getBranch(fx.mainBranch.id)!;
    fx.store.close();
    const reopened = openSqliteStore(fx.paths.dbPath, { blobDir: fx.paths.blobDir });
    cleanups.push(() => reopened.close());
    assert.ok(!reopened.listAbandonedWorktrees(fx.identity.id).some(b => b.id === branch.id));
    assert.equal(readFileSync(join(branch.workspaceRef!, "partial.txt"), "utf8"), "recover me");
  });

  it("packages staged patches when review distillation fails, before deleting the worker copy", async () => {
    const fx = createV2Fixture({ proposalJoinMode: "review", autoDistillBackground: true });
    fx.model.enqueueForRole("work",
      assistantToolCalls([{ name: "write", arguments: { path: "review.txt", content: "proposal body" } }]),
      assistantText("Ready for review."),
    );
    fx.model.enqueueForRole("distill", assistantText("invalid distillation"));
    fx.model.enqueueForRole("main",
      assistantToolCalls([{ name: "fork", arguments: { goal: "Review change" } }]),
      assistantText("Provisional answer."), assistantText("Done."),
    );
    await fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Delegate", channel: "task" });
    await fx.harness.waitForBackgroundWork();
    assert.ok(fx.model.capturedCalls.some(call => call.role === "distill"));
    const child = fx.store.listBranches(fx.identity.id, { role: "work" })[0]!;
    const proposals = fx.store.listProposals(fx.identity.id, { branchId: child.id });
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0]!.status, "open");
    const patch = proposals[0]!.items.find(i => i.kind === "patch")!.patchDraft!;
    assert.equal(fx.store.readArtifactContent(patch.stagedArtifactId!), "proposal body");
    assert.equal(existsSync(child.workspaceRef!), false);
    assert.equal(existsSync(join(fx.root, "review.txt")), false);
  });

  it("processes a steer queued during a worker's final model call before publishing its report", async () => {
    const fx = createV2Fixture();
    fx.model.enqueueForRole("main",
      assistantToolCalls([{ name: "fork", arguments: { goal: "Report status" } }]),
      assistantText("Provisional."), assistantText("Done."),
    );
    fx.model.enqueueForRole("work",
      input => {
        const source = fx.store.getAncestry(input.branch.headEventId!).findLast(e => e.kind === "user")!;
        fx.harness.steer(input.branch.id, source.id, "Include the extra check");
        return assistantText("Too early.");
      },
      input => {
        assert.match(JSON.stringify(input.projected.context.messages.at(-1)), /Steer update.*extra check/);
        return assistantText("Extra check completed.");
      },
    );
    await fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Delegate", channel: "task" });
    const lastMain = fx.model.capturedCalls.findLast(call => call.branch.role === "main")!;
    const messages = JSON.stringify(lastMain.projected.context.messages);
    assert.match(messages, /report: Extra check completed/);
    assert.doesNotMatch(messages, /Too early/);
  });

  it("delivers a yielded command's late exit and unread output once before accepting a task answer", async () => {
    const fx = createV2Fixture();
    fx.model.enqueueForRole("main",
      assistantToolCalls([{ name: "bash", arguments: { command: "sleep 0.1; printf late-failure; exit 7", yieldMs: 0 } }]),
      async input => {
        assert.match(JSON.stringify(input.projected.context.messages.at(-1)), /sessionId: sh_/);
        await new Promise(resolve => setTimeout(resolve, 350));
        return assistantText("Checks passed.");
      },
      input => {
        assert.match(JSON.stringify(input.projected.context.messages.at(-1)), /session sh_.* exited 7.*artifact:ar_/i);
        return assistantText("Check failed.");
      },
    );
    const result = await fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Run checks", channel: "task" });
    assert.match(JSON.stringify(result.assistantEvent?.payload), /Check failed/);
    const notices = fx.store.getAncestry(result.assistantEvent!.id)
      .filter(e => e.kind === "status" && "status" in e.payload && e.payload.status === "shell_exit");
    assert.equal(notices.length, 1);
    assert.equal(fx.store.readArtifactContent(notices[0]!.artifactRefs[0]!), "late-failure");
  });

  it("provides complete text diffs, bounded binary/huge entries, and a short single-line goal label", async () => {
    for (const mode of ["worktree_copy", "virtual_overlay"] as const) {
      const fx = createV2Fixture({ workWorkspaceMode: mode });
      const before = Array.from({ length: 15 }, (_, i) => `old ${i}`).join("\n") + "\n";
      const longLine = "long".repeat(80);
      const after = before.replaceAll("old", "new") + longLine + "\n";
      writeFileSync(join(fx.root, "change.txt"), before);
      fx.model.enqueueForRole("work",
        input => {
          if (mode === "worktree_copy") {
            writeFileSync(join(input.branch.workspaceRef!, "data.bin"), Buffer.from([0, 255, 1]));
            writeFileSync(join(input.branch.workspaceRef!, "large.txt"), "huge".repeat(100_000));
          }
          return assistantToolCalls([{ name: "write", arguments: { path: "change.txt", content: after } }]);
        },
        assistantText("Finished edits."),
      );
      fx.model.enqueueForRole("main",
        assistantToolCalls([{ name: "fork", arguments: { goal: "Update\n  change.txt " + "word ".repeat(40) + "HIDDEN_TAIL" } }]),
        assistantText("Provisional."), assistantText("Done."),
      );
      await fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Edit", channel: "task" });
      const last = fx.model.capturedCalls.findLast(c => c.branch.role === "main")!;
      const card = JSON.stringify(last.projected.context.messages.at(-1));
      assert.match(card, /goal: Update change\.txt .{1,60}…/);
      assert.doesNotMatch(card, /HIDDEN_TAIL/);
      const diffId = card.match(/diff: artifact:(ar_[\w-]+)/)![1]!;
      const text = fx.store.readArtifactContent(diffId)!;
      assert.match(text, /--- a\/change\.txt\n\+\+\+ b\/change\.txt/);
      assert.match(text, /-old 14\n/);
      assert.ok(text.includes("+new 14\n+" + longLine));
      if (mode === "worktree_copy") {
        assert.match(text, /binary create data\.bin/);
        assert.match(text, /large\.txt.*\n.*too large/);
        assert.ok(text.length < 4096);
      }
    }
  });

  it("supports N thinking + M working with fast mid-flight revoke, visible-only stream delta salvage, zero disk leak, and selective file cherry-pick", async () => {
    const w2EditsDone = deferred<void>();
    const w2HoldStream = deferred<void>();
    let w2ExtraCallsAfterRevoke = 0;
    let w2StreamTurnStarted = false;

    const fx = createV2Fixture({
      workWorkspaceMode: "git_worktree",
      handler: async (input) => {
        if (input.branch.role === "work") {
          const goal = input.branch.goal ?? "";
          const toolResults = input.projected.context.messages.filter(m => m.role === "toolResult");
          if (goal.startsWith("THINK:")) {
            return assistantText("Derived bit-exact invariant: solver_v2 overflows; reuse verify.py and patch fast_path.c.");
          }
          if (goal.startsWith("WORK_SLOW:")) {
            if (toolResults.length === 0) {
              return assistantToolCalls([
                { name: "write", id: "w_ver", arguments: { path: "tests/verify.py", content: "assert 2 + 2 == 4\n" } },
                { name: "write", id: "w_bad", arguments: { path: "src/solver.c", content: "BROKEN_CODE();\n" } },
              ]);
            }
            if (!w2StreamTurnStarted) {
              w2StreamTurnStarted = true;
              input.onStreamEvent?.({ type: "text_delta", delta: "STALE_PRE_RESET_TEXT_MUST_NOT_APPEAR" });
              input.onStreamEvent?.({ type: "reset" });
              input.onStreamEvent?.({ type: "thinking_delta", delta: "SECRET_INTERNAL_THINKING_NEVER_SALVAGE" });
              input.onStreamEvent?.({ type: "text_delta", delta: "Partial visible observation: verify.py passed local sanity." });
              w2EditsDone.resolve();
              await new Promise<void>((res, rej) => {
                input.signal?.addEventListener("abort", () => rej(input.signal?.reason ?? new Error("aborted")), { once: true });
                void w2HoldStream.promise.then(res);
              });
              return assistantText("Should never finish");
            }
            w2ExtraCallsAfterRevoke++;
            return assistantText("Unexpected post-revoke call");
          }
        }

        // Main branch orchestration:
        // Turn 1: Spawn 1 Thinking + 1 Working branch in parallel
        const msgs = input.projected.context.messages;
        const lastTool = msgs.findLast(m => m.role === "toolResult");
        if (!lastTool) {
          return assistantToolCalls([
            { name: "fork", id: "f_think", arguments: { goal: "THINK: derive numerical invariant" } },
            { name: "fork", id: "f_work", arguments: { goal: "WORK_SLOW: build verifier and try solver_v2" } },
          ]);
        }
        const forkResults = msgs.filter(m => m.role === "toolResult" && m.toolName === "fork");
        const branchResults = msgs.filter(m => m.role === "toolResult" && m.toolName === "branch");
        const workIdMatch = JSON.stringify(forkResults[1]?.content ?? "").match(/br_[0-9a-zA-Z_-]+/);
        const workBranchId = workIdMatch?.[0]!;

        // Turn 2: Wait for first completed branch (t1 finishes while w2 is mid-stream after editing files)
        if (branchResults.length === 0) {
          await w2EditsDone.promise;
          return assistantToolCalls([{ name: "branch", id: "b_wait", arguments: { action: "wait" } }]);
        }
        // Turn 3: t1 returned! Main revokes w2 immediately to save tokens while keeping w2's partial work
        if (branchResults.length === 1) {
          return assistantToolCalls([
            { name: "branch", id: "b_rev", arguments: { action: "revoke", branchId: workBranchId } },
          ]);
        }
        // Turn 4: Inspect w2's salvaged diff artifact via read, and cherry-pick ONLY tests/verify.py!
        if (branchResults.length === 2) {
          const revText = JSON.stringify(branchResults[1]!.content);
          const diffMatch = revText.match(/diff: (artifact:ar_[0-9a-zA-Z_-]+)/);
          assert.ok(diffMatch, `Expected salvaged diff artifact in revoke output: ${revText}`);
          return assistantToolCalls([
            { name: "read", id: "r_diff", arguments: { path: diffMatch[1]! } },
            { name: "branch", id: "b_apply", arguments: { action: "apply", branchId: workBranchId, paths: ["tests/verify.py"] } },
          ]);
        }
        return assistantText("Completed speculative orchestration cleanly.");
      },
    });

    mkdirSync(join(fx.root, "src"), { recursive: true });
    writeFileSync(join(fx.root, "src", "solver.c"), "int ok(void) { return 1; }\n", "utf8");

    const turn = await fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Optimize solver" });
    assert.ok(turn.assistantEvent);
    assert.equal(w2ExtraCallsAfterRevoke, 0);

    // Cherry-picked tests/verify.py landed on disk; broken src/solver.c stayed untouched at LKG!
    assert.equal(readFileSync(join(fx.root, "tests", "verify.py"), "utf8"), "assert 2 + 2 == 4\n");
    assert.equal(readFileSync(join(fx.root, "src", "solver.c"), "utf8"), "int ok(void) { return 1; }\n");

    // Verify diagnostic trace captured post-reset visible text_delta and EXCLUDED thinking_delta & pre-reset text!
    const allDiagnostics = fx.store
      .listBranches(fx.identity.id, { role: "work" })
      .flatMap(b => {
        const revChild = fx.store.getBranch(b.id)!;
        if (revChild.lifecycleStatus !== "cancelled") return [];
        // Check worktree directory on disk was immediately deleted (zero disk leak)
        const wtBase = join(fx.homeDir, "worktrees");
        if (existsSync(wtBase)) {
          const leaked = readdirSync(wtBase).filter(name => name.includes(revChild.id));
          assert.deepEqual(leaked, []);
        }
        return [revChild.id];
      });
    assert.equal(allDiagnostics.length, 1);
    const mainAncestry = fx.store.getAncestry(fx.store.getBranch(fx.mainBranch.id)!.headEventId!);
    const serializedMain = JSON.stringify(mainAncestry);
    assert.match(serializedMain, /Partial visible observation: verify\.py passed local sanity/);
    assert.doesNotMatch(serializedMain, /SECRET_INTERNAL_THINKING_NEVER_SALVAGE/);
    assert.doesNotMatch(serializedMain, /STALE_PRE_RESET_TEXT_MUST_NOT_APPEAR/);
  });

  it("keeps conflicted items pending for retry on partial apply (Astra P0-1) and freezes >16 MiB large-file fork baseline (Astra P0-2)", async () => {
    const largeSize = LARGE_FILE_THRESHOLD_BYTES + 4096;
    const bufA = Buffer.alloc(largeSize, 0x11);
    const bufB = Buffer.alloc(largeSize, 0x22);
    const bufC = Buffer.alloc(largeSize, 0x33);

    const childReadyToEdit = deferred<void>();
    const mainMutatedDisk = deferred<void>();

    const fx = createV2Fixture({
      workWorkspaceMode: "worktree_copy",
      handler: async (input) => {
        if (input.branch.role === "work") {
          const results = input.projected.context.messages.filter(m => m.role === "toolResult");
          if (results.length === 0) {
            childReadyToEdit.resolve();
            await mainMutatedDisk.promise;
            return assistantToolCalls([
              { name: "write", id: "w1", arguments: { path: "a.txt", content: "child_a\n" } },
              { name: "write", id: "w2", arguments: { path: "drift.txt", content: "child_drift\n" } },
              {
                name: "bash",
                id: "w_large",
                arguments: {
                  command: `node -e 'require("node:fs").writeFileSync("weights.bin", Buffer.alloc(${largeSize}, 0x33))'`,
                },
              },
            ]);
          }
          return assistantText("Staged a.txt, drift.txt, and weights.bin.");
        }

        const msgs = input.projected.context.messages;
        const forkResults = msgs.filter(m => m.role === "toolResult" && m.toolName === "fork");
        const branchResults = msgs.filter(m => m.role === "toolResult" && m.toolName === "branch");
        if (forkResults.length === 0) {
          return assistantToolCalls([{ name: "fork", id: "f1", arguments: { goal: "Update files" } }]);
        }
        const childId = JSON.stringify(forkResults[0]!.content).match(/br_[0-9a-zA-Z_-]+/)![0]!;

        if (branchResults.length === 0) {
          await childReadyToEdit.promise;
          // Mutate drift.txt AND >16MiB weights.bin on main's disk AFTER fork!
          writeFileSync(join(fx.root, "drift.txt"), "main_concurrent_edit\n", "utf8");
          writeFileSync(join(fx.root, "weights.bin"), bufB);
          mainMutatedDisk.resolve();
          return assistantToolCalls([{ name: "branch", id: "b_w", arguments: { action: "wait", branchId: childId } }]);
        }
        if (branchResults.length === 1) {
          // Apply a.txt + drift.txt + weights.bin -> a.txt succeeds, drift.txt & weights.bin conflict and stay pending!
          return assistantToolCalls([
            { name: "branch", id: "b_ap1", arguments: { action: "apply", branchId: childId } },
          ]);
        }
        if (branchResults.length === 2) {
          const ap1Text = JSON.stringify(branchResults[1]!.content);
          assert.match(ap1Text, /Applied 1 file\(s\).*a\.txt/);
          assert.match(ap1Text, /Conflict on 2 file\(s\)/);
          // Reconcile drift.txt back to baseline and retry applying drift.txt!
          writeFileSync(join(fx.root, "drift.txt"), "original_drift\n", "utf8");
          return assistantToolCalls([
            { name: "branch", id: "b_ap2", arguments: { action: "apply", branchId: childId, paths: ["drift.txt"] } },
          ]);
        }
        return assistantText("Verified partial conflict retry and large-file CAS protection.");
      },
    });

    writeFileSync(join(fx.root, "a.txt"), "original_a\n", "utf8");
    writeFileSync(join(fx.root, "drift.txt"), "original_drift\n", "utf8");
    writeFileSync(join(fx.root, "weights.bin"), bufA);

    await fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Run CAS test" });

    assert.equal(readFileSync(join(fx.root, "a.txt"), "utf8"), "child_a\n");
    assert.equal(readFileSync(join(fx.root, "drift.txt"), "utf8"), "child_drift\n");
    // >16MiB weights.bin MUST remain main's concurrent edit bufB (NOT silently overwritten by child's bufC!)
    assert.equal(readFileSync(join(fx.root, "weights.bin"))[0], bufB[0]);
    assert.notEqual(readFileSync(join(fx.root, "weights.bin"))[0], bufC[0]);
  });

  it("isolates net child changes from dirty isolated parents (Astra P0-3) and enforces T11 multi-path patch_diff revocation", async () => {
    for (const fgMode of ["virtual_overlay", "git_worktree"] as const) {
      const fx = createV2Fixture({
        foregroundWorkspaceMode: fgMode,
        workWorkspaceMode: fgMode === "virtual_overlay" ? "virtual_overlay" : "git_worktree",
        proposalJoinMode: "auto_clean",
        handler: async (input) => {
          if (input.branch.role === "work") {
            const goal = input.branch.goal ?? "";
            const results = input.projected.context.messages.filter(m => m.role === "toolResult");
            if (goal.includes("READONLY")) {
              if (!results.some(r => r.toolCallId === "r_p")) {
                return assistantToolCalls([{ name: "read", id: "r_p", arguments: { path: "parent_dirty.txt" } }]);
              }
              return assistantText("Read parent_dirty.txt; made zero edits.");
            }
            if (!results.some(r => r.toolCallId === "w_pub")) {
              return assistantToolCalls([
                { name: "write", id: "w_pub", arguments: { path: "src/public.txt", content: "public_v2\n" } },
                { name: "write", id: "w_sec", arguments: { path: "secrets/token.txt", content: "secret_v2\n" } },
              ]);
            }
            return assistantText("Edited public.txt and secrets/token.txt.");
          }

          const msgs = input.projected.context.messages;
          const edits = msgs.filter(m => m.role === "toolResult" && m.toolName === "write");
          const forks = msgs.filter(m => m.role === "toolResult" && m.toolName === "fork");
          const branches = msgs.filter(m => m.role === "toolResult" && m.toolName === "branch");
          const reads = msgs.filter(m => m.role === "toolResult" && m.toolName === "read");

          if (edits.length === 0) {
            return assistantToolCalls([
              { name: "write", id: "m_dirty", arguments: { path: "parent_dirty.txt", content: "dirty_from_parent\n" } },
            ]);
          }
          if (forks.length === 0) {
            return assistantToolCalls([
              { name: "fork", id: "f_ro", arguments: { goal: "READONLY check" } },
              { name: "fork", id: "f_rw", arguments: { goal: "EDIT public and secret" } },
            ]);
          }
          const roId = JSON.stringify(forks[0]!.content).match(/br_[0-9a-zA-Z_-]+/)![0]!;
          const rwId = JSON.stringify(forks[1]!.content).match(/br_[0-9a-zA-Z_-]+/)![0]!;
          if (branches.length === 0) {
            return assistantToolCalls([
              { name: "branch", id: "bw1", arguments: { action: "wait", branchId: roId } },
              { name: "branch", id: "bw2", arguments: { action: "wait", branchId: rwId } },
            ]);
          }
          if (branches.length === 2 && reads.length === 0) {
            // Read-only child MUST report 0 staged files despite inheriting parent_dirty.txt!
            assert.match(JSON.stringify(branches[0]!.content), /0 staged files/);
            const rwText = JSON.stringify(branches[1]!.content);
            const diffMatch = rwText.match(/diff: (artifact:ar_[0-9a-zA-Z_-]+)/);
            assert.ok(diffMatch, `Expected diff artifact in [${fgMode}] rwText=${rwText} roText=${JSON.stringify(branches[0]!.content)}`);
            const diffId = diffMatch[1]!;
            // Live T11 revocation of path:secrets/** BEFORE reading aggregated diff or applying!
            fx.harness.revokeScopes(["path:secrets/**"], "Revoke secrets mid-turn");
            return assistantToolCalls([
              { name: "read", id: "r_agg_diff", arguments: { path: diffId } },
              { name: "branch", id: "b_ap_sec", arguments: { action: "apply", branchId: rwId, paths: ["secrets/token.txt"] } },
              { name: "branch", id: "b_ap_pub", arguments: { action: "apply", branchId: rwId, paths: ["src/public.txt"] } },
              { name: "read", id: "r_pub_check", arguments: { path: "src/public.txt" } },
            ]);
          }
          return assistantText("Done testing net baseline and T11 multi-path diff revocation.");
        },
      });

      mkdirSync(join(fx.root, "src"), { recursive: true });
      mkdirSync(join(fx.root, "secrets"), { recursive: true });
      writeFileSync(join(fx.root, "parent_dirty.txt"), "clean_disk\n", "utf8");
      writeFileSync(join(fx.root, "src", "public.txt"), "public_v1\n", "utf8");
      writeFileSync(join(fx.root, "secrets", "token.txt"), "secret_v1\n", "utf8");

      await fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Test net baseline & T11" });

      const mainEvents = fx.store.getAncestry(fx.store.getBranch(fx.mainBranch.id)!.headEventId!);
      const toolResults = mainEvents
        .filter(e => e.kind === "tool_result")
        .map(e => (e.payload as ToolResultEventPayload).message);

      const diffRead = toolResults.find(r => r.toolCallId === "r_agg_diff")!;
      assert.equal(diffRead.isError, true); // Multi-path patch_diff blocked by T11 path:secrets/**!

      const secretApply = toolResults.find(r => r.toolCallId === "b_ap_sec")!;
      assert.equal(secretApply.isError, true);

      const publicApply = toolResults.find(r => r.toolCallId === "b_ap_pub")!;
      assert.equal(publicApply.isError, false);

      const publicRead = toolResults.find(r => r.toolCallId === "r_pub_check")!;
      assert.equal(publicRead.isError, false);
      assert.match(JSON.stringify(publicRead.content), /public_v2/);
      assert.equal(readFileSync(join(fx.root, "secrets", "token.txt"), "utf8"), "secret_v1\n");
    }
  });

  it("piggybacks a repeated-tool-error anomaly once while the child is still running", async () => {
    const stalled = deferred();
    const finish = deferred();
    const fx = createV2Fixture();
    writeFileSync(join(fx.root, "ok"), "ok");
    fx.model.enqueueForRole("work",
      assistantToolCalls([
        { name: "read", arguments: { path: "missing-1" } },
        { name: "read", arguments: { path: "missing-2" } },
      ]),
      async () => { stalled.resolve(); await finish.promise; return assistantText("Worker finished."); },
    );
    const check = () => assistantToolCalls([{ name: "read", arguments: { path: "ok" } }]);
    fx.model.enqueueForRole("main",
      assistantToolCalls([{ name: "fork", arguments: { goal: "Check files" } }]),
      async () => { await stalled.promise; return check(); },
      check(),
      async () => { finish.resolve(); await fx.harness.waitForBackgroundWork(); return check(); },
      assistantText("Done."),
    );
    const result = await fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Check progress" });
    const messages = JSON.stringify(fx.store.getAncestry(result.assistantEvent!.id).map(e => e.payload));
    assert.equal(messages.match(/2 consecutive tool errors observed/g)?.length, 1);
    assert.equal(messages.match(/Worker finished\./g)?.length, 1);
  });

  it("piggybacks at most one merged HUD block per tool group, preserves byte-for-byte historical KV message prefix, and hides agentStaged proposals from LettersPage", async () => {
    const childTurn1Done = deferred<void>();
    const allowChildFinish = deferred<void>();
    const mainTurnSnapshots: string[][] = [];

    const fx = createV2Fixture({
      workWorkspaceMode: "worktree_copy",
      handler: async (input) => {
        if (input.branch.role === "work") {
          const results = input.projected.context.messages.filter(m => m.role === "toolResult");
          if (results.length === 0) {
            return assistantToolCalls([{ name: "write", id: "cw1", arguments: { path: "hud.txt", content: "v2\n" } }]);
          }
          childTurn1Done.resolve();
          await allowChildFinish.promise;
          return assistantText("HUD worker completed.");
        }

        const serialized = input.projected.context.messages.map(m => JSON.stringify(m));
        mainTurnSnapshots.push(serialized);

        if (mainTurnSnapshots.length === 1) {
          return assistantToolCalls([{ name: "fork", id: "f_hud", arguments: { goal: "Edit hud.txt" } }]);
        }
        if (mainTurnSnapshots.length === 2) {
          await childTurn1Done.promise;
          // Ordinary progress should not piggyback on either tool.
          return assistantToolCalls([
            { name: "read", id: "m_r1", arguments: { path: "hud.txt" } },
            { name: "read", id: "m_r2", arguments: { path: "hud.txt" } },
          ]);
        }
        if (mainTurnSnapshots.length === 3) {
          allowChildFinish.resolve();
          await fx.harness.waitForBackgroundWork();
          return assistantToolCalls([{ name: "read", id: "m_r3", arguments: { path: "hud.txt" } }]);
        }
        return assistantText("HUD prefix check complete.");
      },
    });

    writeFileSync(join(fx.root, "hud.txt"), "v1\n", "utf8");

    await fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Run HUD check" });

    const service = new DeskService({
      store: fx.store,
      global: fx.config,
      model: fx.model,
      defaultModel: { provider: "test", modelId: "scripted-v25" },
      availableModels: [],
      demo: false,
    });

    // Every earlier turn's projected messages must remain a strict byte-for-byte prefix of later turns!
    assert.ok(mainTurnSnapshots.length >= 4);
    for (let i = 0; i < mainTurnSnapshots.length - 1; i++) {
      const prev = mainTurnSnapshots[i]!;
      const next = mainTurnSnapshots[i + 1]!;
      assert.deepEqual(next.slice(0, prev.length), prev, `Turn ${i} -> ${i + 1} mutated historical message prefix!`);
    }

    // Routine progress is silent, but the compact terminal card still arrives automatically.
    const mainEvents = fx.store.getAncestry(fx.store.getBranch(fx.mainBranch.id)!.headEventId!);
    const results = mainEvents
      .filter(e => e.kind === "tool_result")
      .map(e => (e.payload as ToolResultEventPayload).message);
    const r1 = JSON.stringify(results.find(r => r.toolCallId === "m_r1")!.content);
    const r2 = JSON.stringify(results.find(r => r.toolCallId === "m_r2")!.content);
    const r3 = JSON.stringify(results.find(r => r.toolCallId === "m_r3")!.content);
    assert.doesNotMatch(r1, /\[branch br_/);
    assert.doesNotMatch(r2, /\[branch br_/);
    assert.match(r3, /\[branch br_[^\]]+ completed .*1 staged file\(s\): hud\.txt/);

    // DeskService LettersPage openProposalCount stays 0 for agentStaged proposals (zero UI toast spam)!
    assert.equal(service.proposals(fx.privateSurface).length, 0);
    assert.equal(service.proposals(fx.privateSurface, true).length, 1);
  });

  it("wakes unattended --task on first finished branch (Promise.race), tolerates speculative child failure in CLI, revokes children on parent budget exhaustion, and backs off failed soft compactions", async () => {
    // 1. Soft-limit compaction failure exponential backoff + tool-call turnPreview
    let compactAttempts = 0;
    const fxCompact = createV2Fixture({
      softLimitTokens: 250,
      keepRecentTokens: 40,
      hardReserveTokens: 50_000,
      autoCompactBackground: true,
      handler: async (input) => {
        if (input.projected.suffixOnly) {
          compactAttempts++;
          return assistantText("NOT_VALID_JSON_COMPACTION");
        }
        const results = input.projected.context.messages.filter(m => m.role === "toolResult");
        if (results.length < 6) {
          return assistantToolCalls([{ name: "read", id: `rc_${results.length}`, arguments: { path: "big.txt" } }]);
        }
        return assistantText("Finished 6 rounds despite broken compactor.");
      },
    });
    writeFileSync(join(fxCompact.root, "big.txt"), "Payload line for token growth.\n".repeat(40), "utf8");
    await fxCompact.harness.submitUserMessage({ surfaceId: fxCompact.privateSurface.id, text: "Read repeatedly" });
    // Without backoff, rounds 1..6 would fire 5+ failed compactions; with 2^k backoff (skip 2, then 4), at most 2 fire!
    assert.ok(compactAttempts >= 1 && compactAttempts <= 2, `Expected 1-2 backed-off compact attempts, got ${compactAttempts}`);

    // Verify buildTurnManifest renders tool call names/hints instead of blank "" for tool-only assistant turns
    const ancestry = fxCompact.store.getAncestry(fxCompact.store.getBranch(fxCompact.mainBranch.id)!.headEventId!);
    const groups = fxCompact.store.getToolInvocationsForEvents(ancestry.filter(e => e.kind === "assistant").map(e => e.id));
    const manifest = buildTurnManifest(ancestry, groups);
    assert.match(manifest.text, /read\(big\.txt\)/);
    assert.ok(buildCompactInstruction({ prevEpoch: 0, major: true, previousView: false, keptEventCount: 1 }).length > 0);

    // 2. Parent budget exhaustion immediately revokes & salvages active child branches
    const childEditedBeforeParentBudget = deferred<void>();
    const holdChildUntilRevoked = deferred<void>();
    const fxBudget = createV2Fixture({
      maxTurns: 2,
      workWorkspaceMode: "worktree_copy",
      handler: async (input) => {
        if (input.branch.role === "work") {
          const results = input.projected.context.messages.filter(m => m.role === "toolResult");
          if (results.length === 0) {
            return assistantToolCalls([{ name: "write", id: "bw_salvage", arguments: { path: "salvaged.txt", content: "saved_on_budget_exit\n" } }]);
          }
          childEditedBeforeParentBudget.resolve();
          await new Promise<void>((_, rej) => {
            input.signal?.addEventListener("abort", () => rej(input.signal?.reason ?? new Error("aborted")), { once: true });
            void holdChildUntilRevoked.promise;
          });
          return assistantText("never");
        }
        const forks = input.projected.context.messages.filter(m => m.role === "toolResult" && m.toolName === "fork");
        if (forks.length === 0) {
          return assistantToolCalls([{ name: "fork", id: "f_b", arguments: { goal: "Write salvaged.txt then hang" } }]);
        }
        await childEditedBeforeParentBudget.promise;
        // Turn 2 makes another tool call, exhausting maxTurns=2 on parent!
        return assistantToolCalls([{ name: "read", id: "r_b", arguments: { path: "salvaged.txt" } }]);
      },
    });
    writeFileSync(join(fxBudget.root, "salvaged.txt"), "initial\n", "utf8");
    await assert.rejects(
      () => fxBudget.harness.submitUserMessage({ surfaceId: fxBudget.privateSurface.id, text: "Exhaust budget" }),
      BudgetExceededError,
    );
    await fxBudget.harness.waitForBackgroundWork();
    const budgetChild = fxBudget.store.listBranches(fxBudget.identity.id, { role: "work" })[0]!;
    assert.equal(budgetChild.lifecycleStatus, "cancelled");
    const salvagedProposals = fxBudget.store.listProposals(fxBudget.identity.id, { branchId: budgetChild.id });
    assert.equal(salvagedProposals.length, 1);
    assert.equal(salvagedProposals[0]!.items[0]!.patchDraft?.relativePath, "salvaged.txt");

    // 3. Headless CLI (`--task`, default forkSurface=v2): speculative child failure does NOT fail the run when main succeeds!
    const cliDir = mkdtempSync(join(tmpdir(), "ithaca-v25-cli-"));
    const cliWs = join(cliDir, "ws");
    const cliHome = join(cliDir, "home");
    mkdirSync(cliWs, { recursive: true });
    mkdirSync(cliHome, { recursive: true });
    cleanups.push(() => rmSync(cliDir, { recursive: true, force: true }));

    let reqCount = 0;
    const srv = createServer((req, res) => {
      let body = "";
      req.on("data", chunk => { body += String(chunk); });
      req.on("end", () => {
        reqCount++;
        const parsed = JSON.parse(body) as { messages?: Array<{ content?: unknown }> };
        const isChild = JSON.stringify(parsed.messages ?? []).includes("fork_context");
        if (isChild) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "speculative child boom" } }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (reqCount === 1) {
          res.end([
            `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_f1", type: "function", function: { name: "fork", arguments: JSON.stringify({ goal: "speculative probe" }) } }] }, finish_reason: null }] })}`,
            `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } })}`,
            "data: [DONE]",
            "",
          ].join("\n\n"));
        } else if (reqCount === 2) {
          res.end([
            `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_b1", type: "function", function: { name: "branch", arguments: JSON.stringify({ action: "wait" }) } }] }, finish_reason: null }] })}`,
            `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 30, completion_tokens: 6, total_tokens: 36 } })}`,
            "data: [DONE]",
            "",
          ].join("\n\n"));
        } else {
          res.end([
            `data: ${JSON.stringify({ id: "c3", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Handled speculative child failure and completed on main." }, finish_reason: null }] })}`,
            `data: ${JSON.stringify({ id: "c3", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } })}`,
            "data: [DONE]",
            "",
          ].join("\n\n"));
        }
      });
    });
    await new Promise<void>(res => srv.listen(0, "127.0.0.1", res));
    cleanups.push(() => {
      srv.closeAllConnections?.();
      srv.close();
    });
    const port = (srv.address() as { port: number }).port;
    writeFileSync(
      join(cliHome, "config.json"),
      JSON.stringify({
        defaultModel: "mock/mock-v25",
        foregroundWriteMode: "auto_fold",
        providers: {
          mock: {
            api: "openai-completions",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            allowKeyless: true,
            models: ["mock-v25"],
          },
        },
      }),
      "utf8",
    );
    const resultJsonPath = join(cliDir, "result.json");
    const exitCode = await new Promise<number | null>(resolveExit => {
      const child = spawn(
        process.execPath,
        [
          "src/cli/main.ts",
          "--workspace",
          cliWs,
          "--foreground-workspace-mode",
          "direct",
          "--work-workspace-mode",
          "worktree_copy",
          "--task",
          "Run speculative fork",
          "--result-json",
          resultJsonPath,
        ],
        { env: { ITHACA_HOME: cliHome, HOME: cliDir, PATH: process.env.PATH }, stdio: "ignore" },
      );
      child.on("exit", code => resolveExit(code));
    });
    assert.equal(exitCode, 0);
    const cliReport = JSON.parse(readFileSync(resultJsonPath, "utf8"));
    assert.equal(cliReport.ok, true);
    assert.equal(cliReport.runMeta.forkSurface, "v2");
    assert.equal(cliReport.runMeta.branchVisible, true);
    assert.deepEqual(cliReport.runMeta.visibleTools, ["read", "write", "edit", "bash", "fork", "branch"]);
    assert.equal(cliReport.activity.openProposals, 0);
  });

  it("reaps detached worktree daemons, cascades subtree revocation, guards finalizing manifests from GC, and recovers queued runs", async () => {
    const daemonReady = deferred<number>();
    const holdSubchild = deferred<void>();

    const fx = createV2Fixture({
      workWorkspaceMode: "worktree_copy",
      handler: async (input) => {
        if (input.branch.role === "work") {
          const goal = input.branch.goal ?? "";
          const ownResults = input.projected.context.messages.filter(m => m.role === "toolResult");
          if (goal.startsWith("SUBCHILD:")) {
            await new Promise<void>((_, rej) => {
              input.signal?.addEventListener("abort", () => rej(input.signal?.reason ?? new Error("aborted")), { once: true });
              void holdSubchild.promise;
            });
            return assistantText("subchild done");
          }
          if (!ownResults.some(r => r.toolCallId === "spawn_daemon")) {
            // Spawn a detached background node process whose cwd is inside this isolated worktree, plus a nested fork!
            return assistantToolCalls([
              {
                name: "bash",
                id: "spawn_daemon",
                arguments: {
                  command:
                    `node -e 'const {spawn}=require("node:child_process"),fs=require("node:fs");` +
                    `const p=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{detached:true,stdio:"ignore"});` +
                    `p.unref();fs.writeFileSync("daemon.pid",String(p.pid));'`,
                },
              },
              { name: "fork", id: "f_sub", arguments: { goal: "SUBCHILD: nested probe" } },
            ]);
          }
          const wtDir = input.branch.workspaceRef!;
          const pid = Number(readFileSync(join(wtDir, "daemon.pid"), "utf8").trim());
          daemonReady.resolve(pid);
          return assistantToolCalls([{ name: "branch", id: "b_sub_w", arguments: { action: "wait" } }]);
        }

        const msgs = input.projected.context.messages;
        const forks = msgs.filter(m => m.role === "toolResult" && m.toolName === "fork");
        const branches = msgs.filter(m => m.role === "toolResult" && m.toolName === "branch");
        if (forks.length === 0) {
          return assistantToolCalls([{ name: "fork", id: "f_top", arguments: { goal: "TOP: spawn daemon and subchild" } }]);
        }
        const topId = JSON.stringify(forks[0]!.content).match(/br_[0-9a-zA-Z_-]+/)![0]!;
        if (branches.length === 0) {
          await daemonReady.promise;
          return assistantToolCalls([{ name: "branch", id: "b_rev_top", arguments: { action: "revoke", branchId: topId } }]);
        }
        return assistantText("Revoked subtree cleanly.");
      },
    });

    const pidPromise = daemonReady.promise;
    await fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Test subtree revoke & daemon reap" });
    const daemonPid = await pidPromise;
    cleanups.push(() => {
      try {
        process.kill(daemonPid, "SIGKILL");
      } catch {
        // Already reaped.
      }
    });

    // Detached daemon inside worktree cwd MUST have been reaped on Linux (/proc/*/cwd sweep)
    if (process.platform === "linux") {
      let alive = true;
      try {
        process.kill(daemonPid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, `Expected detached worktree daemon pid=${daemonPid} to be reaped on revoke`);
    }

    // Both depth-1 child and depth-2 grandchild MUST be cancelled with single-flight proposal safety
    const workBranches = fx.store.listBranches(fx.identity.id, { role: "work" });
    assert.equal(workBranches.length, 2);
    for (const wb of workBranches) {
      assert.equal(wb.lifecycleStatus, "cancelled");
      assert.equal(wb.runStatus, "idle");
    }

    // Store invariants: finalizing=true protects active manifest while ownerAlive=true, and queued run recovers to interrupted
    const anchor = fx.store.createAnchor(fx.mainBranch.id);
    const queuedBranch = fx.store.forkFromAnchor({
      identityId: fx.identity.id,
      surfaceId: fx.privateSurface.id,
      anchorId: anchor.id,
      role: "work",
      goal: "queued crash test",
      capabilities: fx.mainBranch.capabilities,
      workspaceMode: "worktree_copy",
      workspaceRef: join(fx.homeDir, "worktrees", "queued-wt"),
      secrecyCeiling: fx.privateSurface.allowedScopes,
      taint: [],
      budgetLimit: fx.mainBranch.budgetLimit,
      initialRunStatus: "queued",
    });
    assert.equal(queuedBranch.runStatus, "queued");
    fx.store.saveWorktreeManifest(queuedBranch.id, {
      workspaceKey: fx.root,
      hashes: {},
      inheritedArtifacts: {},
      binary: [],
      finalizing: true,
    });
    // Cancel branch while finalizing=true and live desk lease is held -> listAbandonedWorktrees MUST protect it!
    fx.store.cancelBranch(queuedBranch.id, "finalizing test");
    const abandonedLive = fx.store.listAbandonedWorktrees(fx.identity.id).map(x => x.id);
    assert.ok(!abandonedLive.includes(queuedBranch.id));

    // Live owner's queued virtual_overlay branch is protected from multi-desk recoverInterruptedRuns!
    const liveQueued = fx.store.forkFromAnchor({
      identityId: fx.identity.id,
      surfaceId: fx.privateSurface.id,
      anchorId: anchor.id,
      role: "work",
      goal: "live queued branch",
      capabilities: fx.mainBranch.capabilities,
      workspaceMode: "virtual_overlay",
      secrecyCeiling: fx.privateSurface.allowedScopes,
      taint: [],
      budgetLimit: fx.mainBranch.budgetLimit,
      initialRunStatus: "queued",
    });
    assert.equal(fx.store.recoverInterruptedRuns(fx.identity.id).interruptedBranches.some(b => b.id === liveQueued.id), false);

    // Dead PID's queued branch IS recovered to "interrupted" on crash recovery!
    const deadCreate = spawnSync(
      process.execPath,
      [
        "-e",
        `import("./src/index.ts").then(({ openSqliteStore }) => {` +
          `const s = openSqliteStore(${JSON.stringify(fx.paths.dbPath)}, { blobDir: ${JSON.stringify(fx.paths.blobDir)} });` +
          `const b = s.forkFromAnchor({ identityId: ${JSON.stringify(fx.identity.id)}, surfaceId: ${JSON.stringify(fx.privateSurface.id)},` +
          `anchorId: ${JSON.stringify(anchor.id)}, role: "work", goal: "dead pid queued", capabilities: [],` +
          `workspaceMode: "virtual_overlay", secrecyCeiling: ["public"], taint: [],` +
          `budgetLimit: { maxTokens: 1000, maxTurns: 5, maxDepth: 2, deadlineAt: null }, initialRunStatus: "queued" });` +
          `process.stdout.write(b.id);` +
          `process.exit(0);` +
        `});`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(deadCreate.status, 0, deadCreate.stderr);
    const deadQueuedId = deadCreate.stdout.trim();
    const recovered = fx.store.recoverInterruptedRuns(fx.identity.id);
    assert.ok(recovered.interruptedBranches.some(b => b.id === deadQueuedId));
    assert.equal(fx.store.getBranch(deadQueuedId)!.runStatus, "interrupted");
  });

  it("coalesces multi-branch(wait) calls in one turn (Ord 71 deadlock regression) so fast completions wake slow siblings immediately", async () => {
    const slowAStarted = deferred<void>();
    const slowBEdited = deferred<void>();
    const holdSlow = deferred<void>();
    let waitTurnDurationMs = 0;

    const fx = createV2Fixture({
      workWorkspaceMode: "worktree_copy",
      branchWaitYieldMs: 2_000, // coalesceMs = 500ms; must finish far below 2000ms!
      handler: async (input) => {
        if (input.branch.role === "work") {
          const goal = input.branch.goal ?? "";
          const ownResults = input.projected.context.messages.filter(m => m.role === "toolResult");
          if (goal.startsWith("FAST:")) {
            if (ownResults.length === 0) {
              return assistantToolCalls([{ name: "write", id: "wf", arguments: { path: "src/fast.c", content: "int fast(void){return 42;}\n" } }]);
            }
            return assistantText("Fast optimization verified.");
          }
          if (goal.startsWith("SLOW_B:")) {
            if (ownResults.length === 0) {
              return assistantToolCalls([{ name: "write", id: "wsb", arguments: { path: "src/slow.c", content: "int partial(void){return 7;}\n" } }]);
            }
            slowBEdited.resolve();
            await new Promise<void>((_, rej) => {
              input.signal?.addEventListener("abort", () => rej(input.signal?.reason ?? new Error("aborted")), { once: true });
              void holdSlow.promise;
            });
            return assistantText("never");
          }
          slowAStarted.resolve();
          await new Promise<void>((_, rej) => {
            input.signal?.addEventListener("abort", () => rej(input.signal?.reason ?? new Error("aborted")), { once: true });
            void holdSlow.promise;
          });
          return assistantText("never");
        }

        const msgs = input.projected.context.messages;
        const forks = msgs.filter(m => m.role === "toolResult" && m.toolName === "fork");
        const branches = msgs.filter(m => m.role === "toolResult" && m.toolName === "branch");
        if (forks.length === 0) {
          return assistantToolCalls([
            { name: "fork", id: "f_a", arguments: { goal: "SLOW_A: stall forever" } },
            { name: "fork", id: "f_b", arguments: { goal: "SLOW_B: edit slow.c then stall" } },
            { name: "fork", id: "f_c", arguments: { goal: "FAST: edit fast.c and finish" } },
          ]);
        }
        const idA = JSON.stringify(forks[0]!.content).match(/br_[0-9a-zA-Z_-]+/)![0]!;
        const idB = JSON.stringify(forks[1]!.content).match(/br_[0-9a-zA-Z_-]+/)![0]!;
        const idC = JSON.stringify(forks[2]!.content).match(/br_[0-9a-zA-Z_-]+/)![0]!;

        if (branches.length === 0) {
          await Promise.all([slowAStarted.promise, slowBEdited.promise]);
          waitTurnDurationMs = Date.now();
          // Emit worst-case order [slowA, slowB, fastC] in ONE turn — previously deadlocked main until deadline!
          return assistantToolCalls([
            { name: "branch", id: "w_a", arguments: { action: "wait", branchId: idA } },
            { name: "branch", id: "w_b", arguments: { action: "wait", branchId: idB } },
            { name: "branch", id: "w_c", arguments: { action: "wait", branchId: idC } },
          ]);
        }
        if (branches.length === 3) {
          waitTurnDurationMs = Date.now() - waitTurnDurationMs;
          const resA = JSON.stringify(branches[0]!.content);
          const resB = JSON.stringify(branches[1]!.content);
          const resC = JSON.stringify(branches[2]!.content);
          assert.match(resA, /still running/);
          assert.match(resB, /still running/);
          assert.match(resB, /src\/slow\.c/);
          assert.match(resC, /completed.*src\/fast\.c/);
          // Immediately apply fastC and revoke both slow siblings cleanly!
          return assistantToolCalls([
            { name: "branch", id: "ap_c", arguments: { action: "apply", branchId: idC } },
            { name: "branch", id: "rv_a", arguments: { action: "revoke", branchId: idA } },
            { name: "branch", id: "rv_b", arguments: { action: "revoke", branchId: idB } },
          ]);
        }
        return assistantText("Applied fast branch and revoked stalled siblings without deadlock.");
      },
    });

    mkdirSync(join(fx.root, "src"), { recursive: true });
    writeFileSync(join(fx.root, "src", "fast.c"), "int fast(void){return 0;}\n", "utf8");
    writeFileSync(join(fx.root, "src", "slow.c"), "int slow(void){return 0;}\n", "utf8");

    await fx.harness.submitUserMessage({ surfaceId: fx.privateSurface.id, text: "Run 3 parallel workers" });

    assert.ok(waitTurnDurationMs < 1_500, `Expected multi-wait race to wake far below 2000ms yield limit, took ${waitTurnDurationMs}ms`);
    assert.equal(readFileSync(join(fx.root, "src", "fast.c"), "utf8"), "int fast(void){return 42;}\n");
    // Revoked slowB's partial work is salvaged into an open proposal while disk remains clean!
    assert.equal(readFileSync(join(fx.root, "src", "slow.c"), "utf8"), "int slow(void){return 0;}\n");
    const proposals = fx.store.listProposals(fx.identity.id);
    assert.ok(proposals.some(p => p.items.some(it => it.patchDraft?.relativePath === "src/slow.c")));
  });

  it("bounds both wait_any and targeted branch(wait) with live check-ins and wakes targeted wait early on consecutive tool errors", async () => {
    const slowReady = deferred<void>();
    const holdSlow = deferred<void>();
    const allowDoneSib = deferred<void>();

    // Part 1: Bounded yield on both wait_any and targeted wait (plus surfacing an unawaited finished sibling!)
    const fxYield = createV2Fixture({
      workWorkspaceMode: "worktree_copy",
      branchWaitYieldMs: 120,
      handler: async (input) => {
        if (input.branch.role === "work") {
          const goal = input.branch.goal ?? "";
          const ownResults = input.projected.context.messages.filter(m => m.role === "toolResult");
          if (goal.startsWith("SIB:")) {
            await allowDoneSib.promise;
            return assistantText("Sibling finished quietly.");
          }
          if (ownResults.length === 0) {
            return assistantToolCalls([{ name: "write", id: "w_long", arguments: { path: "work.txt", content: "wip\n" } }]);
          }
          slowReady.resolve();
          await new Promise<void>((_, rej) => {
            input.signal?.addEventListener("abort", () => rej(input.signal?.reason ?? new Error("aborted")), { once: true });
            void holdSlow.promise;
          });
          return assistantText("never");
        }

        const msgs = input.projected.context.messages;
        const forks = msgs.filter(m => m.role === "toolResult" && m.toolName === "fork");
        const branches = msgs.filter(m => m.role === "toolResult" && m.toolName === "branch");
        if (forks.length === 0) {
          return assistantToolCalls([
            { name: "fork", id: "f_long", arguments: { goal: "LONG: write work.txt then churn" } },
            { name: "fork", id: "f_sib", arguments: { goal: "SIB: wait then finish" } },
          ]);
        }
        const longId = JSON.stringify(forks[0]!.content).match(/br_[0-9a-zA-Z_-]+/)![0]!;
        if (branches.length === 0) {
          await slowReady.promise;
          return assistantToolCalls([{ name: "branch", id: "w_any", arguments: { action: "wait" } }]);
        }
        if (branches.length === 1) {
          const anyTxt = JSON.stringify(branches[0]!.content);
          assert.match(anyTxt, /Still running after/);
          assert.match(anyTxt, /work\.txt/);
          // Release sibling while main calls targeted wait(longId) -> must yield at 120ms AND surface sibling completion!
          allowDoneSib.resolve();
          return assistantToolCalls([{ name: "branch", id: "w_target", arguments: { action: "wait", branchId: longId } }]);
        }
        if (branches.length === 2) {
          const tgtTxt = JSON.stringify(branches[1]!.content);
          assert.match(tgtTxt, /still running after/);
          assert.match(tgtTxt, /Sibling finished quietly/);
          return assistantToolCalls([{ name: "branch", id: "rv_long", arguments: { action: "revoke", branchId: longId } }]);
        }
        return assistantText("Bounded yields verified.");
      },
    });
    writeFileSync(join(fxYield.root, "work.txt"), "orig\n", "utf8");
    await fxYield.harness.submitUserMessage({ surfaceId: fxYield.privateSurface.id, text: "Test bounded branch wait" });

    // Part 2: Targeted branch(wait, id) wakes immediately on >=2 consecutive tool errors without waiting 30s
    const startErrWait = deferred<void>();
    const holdErrChild = deferred<void>();
    let errWaitElapsedMs = 0;

    const fxErr = createV2Fixture({
      workWorkspaceMode: "worktree_copy",
      branchWaitYieldMs: 30_000,
      handler: async (input) => {
        if (input.branch.role === "work") {
          const ownResults = input.projected.context.messages.filter(m => m.role === "toolResult");
          if (ownResults.length === 0) {
            await startErrWait.promise;
            return assistantToolCalls([
              { name: "read", id: "bad1", arguments: { path: "does_not_exist_1.txt" } },
              { name: "read", id: "bad2", arguments: { path: "does_not_exist_2.txt" } },
            ]);
          }
          await new Promise<void>((_, rej) => {
            input.signal?.addEventListener("abort", () => rej(input.signal?.reason ?? new Error("aborted")), { once: true });
            void holdErrChild.promise;
          });
          return assistantText("never");
        }
        const msgs = input.projected.context.messages;
        const forks = msgs.filter(m => m.role === "toolResult" && m.toolName === "fork");
        const branches = msgs.filter(m => m.role === "toolResult" && m.toolName === "branch");
        if (forks.length === 0) {
          return assistantToolCalls([{ name: "fork", id: "f_err", arguments: { goal: "Trigger consecutive errors" } }]);
        }
        const errId = JSON.stringify(forks[0]!.content).match(/br_[0-9a-zA-Z_-]+/)![0]!;
        if (branches.length === 0) {
          errWaitElapsedMs = Date.now();
          setTimeout(() => startErrWait.resolve(), 15);
          return assistantToolCalls([{ name: "branch", id: "w_err", arguments: { action: "wait", branchId: errId } }]);
        }
        if (branches.length === 1) {
          errWaitElapsedMs = Date.now() - errWaitElapsedMs;
          assert.match(JSON.stringify(branches[0]!.content), /2 consecutive tool errors observed/);
          return assistantToolCalls([{ name: "branch", id: "rv_err", arguments: { action: "revoke", branchId: errId } }]);
        }
        return assistantText("Anomaly wakeup verified.");
      },
    });
    await fxErr.harness.submitUserMessage({ surfaceId: fxErr.privateSurface.id, text: "Test targeted anomaly wakeup" });
    assert.ok(errWaitElapsedMs < 5_000, `Expected anomaly wakeup far below 30s yield, took ${errWaitElapsedMs}ms`);
  });
});
