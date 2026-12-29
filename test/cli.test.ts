import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  createHarness,
  createPolicyEngine,
  createProjector,
  createToolRegistry,
  openSqliteStore,
  type Capability,
  type SqliteIthacaStore,
} from "../src/index.ts";
import {
  executeSlashCommand,
  formatStatusBar,
  type CliSessionState,
} from "../src/cli/commands.ts";
import { createDemoModelDriver } from "../src/cli/demo-model.ts";
import { shortId } from "../src/cli/theme.ts";
import { ProposalReviewOverlay } from "../src/cli/review-overlay.ts";

const dirs: string[] = [];
const stores: SqliteIthacaStore[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function createCliFixture() {
  const dir = mkdtempSync(join(tmpdir(), "ithaca-cli-"));
  dirs.push(dir);
  const dbPath = join(dir, "demo.sqlite");
  const blobDir = join(dir, "blobs");
  const store = openSqliteStore(dbPath, { blobDir });
  stores.push(store);

  const policy = createPolicyEngine();
  const projector = createProjector(policy);
  const tools = createToolRegistry();
  const model = createDemoModelDriver(dir);

  const defaultCapabilities: Capability[] = [
    { kind: "fs.read", roots: ["."] },
    { kind: "fs.write", roots: ["."], mode: "stage_patch" },
    { kind: "branch.fork", allowedRoles: ["work"], maxDepth: 2 },
    { kind: "commit.workspace", roots: ["."] },
    { kind: "commit.memory", scopes: ["personal", "project", "working"], autoApprove: false },
  ];

  const { identity, privateSurface } = store.bootstrapIdentity({
    id: "id_cli",
    name: "Ithaca",
    systemPrompt: "Minimalist personal assistant.",
    config: {
      forkMode: "model_assisted",
      defaultModel: { provider: "demo", modelId: "scripted-walkthrough" },
      compaction: { softLimitTokens: 8000, keepRecentTokens: 2000, hardReserveTokens: 1000 },
      zone0MemoryBudgetTokens: 400,
      forkContextBudgetTokens: 400,
      maxConcurrentWork: 4,
      inlineReadMaxRounds: 1,
      inlineReadMaxBytes: 1024,
      artifactInlineMaxBytes: 32768,
      blobDir,
      durability: "normal",
    },
    defaultCapabilities,
    budgetLimit: { maxTokens: 100_000, maxTurns: 50, maxDepth: 3 },
    workspaceRoot: dir,
  });

  const harness = createHarness({
    identityId: identity.id,
    workspaceRoot: dir,
    store,
    policy,
    projector,
    tools,
    model,
    autoDistillBackground: true,
  });

  const state: CliSessionState = {
    identityId: identity.id,
    activeSurfaceId: privateSurface.id,
    workspaceRoot: dir,
    dbPath,
    modeLabel: "DEMO",
  };

  return { dir, store, harness, state, model };
}

describe("Local CLI / Pi-TUI Engine", () => {
  it("runs demo conversation -> auto background fork + distill -> /review + /inspect + /surface T10 + /mode", async () => {
    const { dir, harness, state } = createCliFixture();
    const seenEvents: string[] = [];
    harness.onEvent((ev) => seenEvents.push(ev.type));

    // 1. Ordinary rollback chat
    await harness.submitUserMessage({ surfaceId: state.activeSurfaceId, text: "If rollback is free, why fork?" });

    // 2. Ask about queue.json -> triggers model fork tool -> background work runs & auto-distills Proposal!
    await harness.submitUserMessage({ surfaceId: state.activeSurfaceId, text: "Inspect queue.json benchmark" });
    await harness.waitForBackgroundWork();

    assert.ok(seenEvents.includes("branch_forked"));
    assert.ok(seenEvents.includes("proposal_created"));
    // Disk queue.json MUST remain untouched (concurrency: 10) before review acceptance!
    assert.match(readFileSync(join(dir, "queue.json"), "utf8"), /"concurrency": 10/);

    // 3. /jobs & /status & status bar show the background work and open proposal
    const jobsRes = await executeSlashCommand("/jobs", harness, state);
    assert.match(jobsRes.output ?? "", /Background Work Branches/);
    const bar = formatStatusBar(harness, state);
    assert.match(bar, /1 proposal/);

    // 4. /review in interactiveTui mode returns the Proposal for overlay; plain mode prints diff preview
    const reviewTui = await executeSlashCommand("/review", harness, state, { interactiveTui: true });
    assert.ok(reviewTui.openReviewProposal);
    const proposal = reviewTui.openReviewProposal!;
    const reviewPlain = await executeSlashCommand("/review", harness, state, { interactiveTui: false });
    assert.match(reviewPlain.output ?? "", /queue\.json/);

    // 5. Accept conclusion & card, reject patch via ProposalReviewOverlay keyboard flow!
    let committedSelections: unknown = null;
    const overlay = new ProposalReviewOverlay(proposal, {
      requestRender: () => {},
      onCancel: () => {
        throw new Error("should not cancel");
      },
      onCommit: (sels) => {
        committedSelections = sels;
      },
    });
    const rendered = overlay.render(90).join("\n");
    assert.match(rendered, /Review Proposal/);
    assert.match(rendered, /Enter join/);
    // Default pre-selections accept conclusion + evidence + project card, reject patch!
    overlay.handleInput("\r");
    assert.ok(Array.isArray(committedSelections));
    harness.join({
      proposalId: proposal.id,
      requestId: "cli-test-join-1",
      selections: committedSelections,
    });
    // Disk STILL untouched because patch defaulted to rejected!
    assert.match(readFileSync(join(dir, "queue.json"), "utf8"), /"concurrency": 10/);

    // 6. /inspect shows exact projected LLM context & tool list; /cards shows accepted project card
    const inspectRes = await executeSlashCommand("/inspect", harness, state);
    assert.match(inspectRes.output ?? "", /prefixDigest/);
    assert.match(inspectRes.output ?? "", /modelTools.*fork/);
    const cardsRes = await executeSlashCommand("/cards", harness, state);
    assert.match(cardsRes.output ?? "", /Queue concurrency benchmark/);

    // 7. /mode harness_driven hides fork tool from /inspect immediately
    await executeSlashCommand("/mode harness_driven", harness, state);
    const weakInspect = await executeSlashCommand("/inspect", harness, state);
    assert.doesNotMatch(weakInspect.output ?? "", /modelTools.*fork/);

    // 8. /surface group:lab isolates T10 private messages & cards
    await executeSlashCommand("/surface group:lab", harness, state);
    assert.equal(state.activeSurfaceId, "group:lab");
    const groupInspect = await executeSlashCommand("/inspect", harness, state);
    assert.doesNotMatch(groupInspect.output ?? "", /rollback/i);

    // 9. /compact on private surface succeeds, and /status renders context watermark & KV cache line
    await executeSlashCommand("/surface private", harness, state);
    const compactRes = await executeSlashCommand("/compact 1", harness, state);
    assert.match(compactRes.output ?? "", /Compacted foreground/);
    const statusRes = await executeSlashCommand("/status", harness, state);
    assert.match(statusRes.output ?? "", /Context\s+:/);
    assert.match(statusRes.output ?? "", /KV Cache\s+:/);
    assert.ok(seenEvents.includes("assistant_stream"));
    assert.ok(seenEvents.includes("model_usage"));
  });

  it("supports Esc-style abortActiveTurn returning foreground cleanly to idle without cancelling branch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ithaca-cli-abort-"));
    dirs.push(dir);
    const store = openSqliteStore(join(dir, "abort.sqlite"), { blobDir: join(dir, "blobs") });
    stores.push(store);
    const policy = createPolicyEngine();
    const projector = createProjector(policy);
    const tools = createToolRegistry();

    const { ScriptedModelDriver, assistantText } = await import("../src/index.ts");
    let startedResolve!: () => void;
    const started = new Promise<void>((r) => { startedResolve = r; });
    let callIdx = 0;
    const model = new ScriptedModelDriver(async (input) => {
      callIdx++;
      if (callIdx === 1) {
        startedResolve();
        return new Promise((_, reject) => {
          input.signal?.addEventListener("abort", () => reject(input.signal?.reason ?? new Error("Aborted")));
        });
      }
      return assistantText("Recovered cleanly after interrupt!");
    });

    const { identity, privateSurface, mainBranch } = store.bootstrapIdentity({
      id: "id_abort",
      name: "Ithaca",
      systemPrompt: "Minimal.",
      config: {
        forkMode: "model_assisted",
        defaultModel: { provider: "scripted", modelId: "s-1" },
        compaction: { softLimitTokens: 8000, keepRecentTokens: 2000, hardReserveTokens: 1000 },
        zone0MemoryBudgetTokens: 200,
        forkContextBudgetTokens: 200,
        maxConcurrentWork: 2,
        inlineReadMaxRounds: 1,
        inlineReadMaxBytes: 1024,
        artifactInlineMaxBytes: 32768,
        blobDir: join(dir, "blobs"),
        durability: "normal",
      },
      defaultCapabilities: [{ kind: "fs.read", roots: ["."] }],
      budgetLimit: { maxTokens: 50_000, maxTurns: 20, maxDepth: 2 },
      workspaceRoot: dir,
    });

    const harness = createHarness({
      identityId: identity.id,
      workspaceRoot: dir,
      store,
      policy,
      projector,
      tools,
      model,
    });
    const events: string[] = [];
    harness.onEvent((ev) => events.push(ev.type));

    const firstTurn = harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Slow turn" });
    await started;
    assert.equal(harness.abortActiveTurn(mainBranch.id, "Esc pressed"), true);
    const firstRes = await firstTurn;
    assert.equal(firstRes.assistantEvent, null);
    assert.ok(events.includes("turn_interrupted"));
    assert.equal(store.getBranch(mainBranch.id)!.lifecycleStatus, "active");
    assert.equal(store.getBranch(mainBranch.id)!.runStatus, "idle");

    // Foreground remains alive and immediately answers the next turn!
    const nextRes = await harness.submitUserMessage({ surfaceId: privateSurface.id, text: "Next turn" });
    assert.ok(nextRes.assistantEvent);
  });

  it("runs src/cli/main.ts --demo --plain end-to-end with isolated ITHACA_HOME and /config /auth", () => {
    const dir = mkdtempSync(join(tmpdir(), "ithaca-cli-proc-"));
    const homeDir = mkdtempSync(join(tmpdir(), "ithaca-cli-home-"));
    dirs.push(dir, homeDir);
    const out = execFileSync(
      process.execPath,
      [join(process.cwd(), "src/cli/main.ts"), "--demo", "--plain", "--workspace", dir],
      {
        env: { ...process.env, ITHACA_HOME: homeDir },
        input: "/status\n/config init\n/config\n/auth set openai sk-demo-123\n/auth\n/auth remove openai\nIf rollback is free, why fork?\n/inspect\n/quit\n",
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    assert.match(out, /Ithaca \(plain mode\)/);
    assert.match(out, /Identity: Ithaca/);
    assert.match(out, /Created starter config/);
    assert.match(out, /Saved API key.*openai/);
    assert.doesNotMatch(out, /sk-demo-123/);
    assert.match(out, /Removed stored credential.*openai/);
    assert.match(out, /Fork.*still adds three things/i);
    assert.match(out, /Projected LLM Request/);
  });

  it("disambiguates colliding proposal IDs before accepting or rejecting any items", async () => {
    assert.equal(shortId("id_self"), "id_self");
    assert.equal(shortId("019abcdef-0000-7000-8000-1234a1b2c3d4"), "a1b2c3d4");
    const ids = [
      "pi_019abcde-0000-7000-8000-1234a1b2c3d4",
      "pi_019abcde-0000-7001-8000-5678a1b2c3d4",
      "pi_019abcde-0000-7002-8000-1234fee1dead",
      "pi_019abcde-0000-7003-8000-1234cafebabe",
      "pi_019abcde-0000-7004-8000-1234c0ffee01",
    ];
    assert.equal(shortId(ids[0]!), "pi_a1b2c3d4");
    const { harness, state, store } = createCliFixture();
    const { branchId, assistantEvent } = await harness.submitUserMessage({ surfaceId: state.activeSurfaceId, text: "seed" });
    const proposal = harness.propose(branchId, {
      summary: "review",
      items: ids.map((itemId) => ({
        itemId,
        kind: "conclusion",
        evidenceKind: "model_inference",
        summary: "answer",
        evidenceRefs: [assistantEvent!.id],
        scopeTags: [],
        decision: "pending",
        adoptedReceiptId: null,
      })),
    });
    const ref = shortId(proposal.id);
    await assert.rejects(executeSlashCommand(`/accept ${ref} fee1dead pi_a1b2c3d4`, harness, state), /Ambiguous proposal item/);
    await assert.rejects(executeSlashCommand(`/reject ${ref} pi_019abcde`, harness, state), /Ambiguous proposal item/);
    assert.ok(store.getProposal(proposal.id)!.items.every((item) => item.decision === "pending"));
    await executeSlashCommand(`/accept ${ref} ${ids[0]} fee1dead`, harness, state);
    await executeSlashCommand(`/reject ${proposal.id.slice(-10)} pi_cafebabe pi_019abcde-0000-7004`, harness, state);
    assert.deepEqual(store.getProposal(proposal.id)!.items.map((i) => i.decision),
      ["accepted", "pending", "accepted", "rejected", "rejected"]);
  });

  it("reuses status metrics until the branch, head or policy changes", async () => {
    const { harness, state, store } = createCliFixture();
    const project = harness.project.bind(harness);
    let projections = 0;
    harness.project = (...args) => {
      projections++;
      return project(...args);
    };
    for (let i = 0; i < 50; i++) formatStatusBar(harness, state);
    await executeSlashCommand("/status", harness, state);
    assert.equal(projections, 1);
    store.appendEvent({
      identityId: state.identityId, surfaceId: state.activeSurfaceId,
      branchId: store.getSurface(state.activeSurfaceId)!.foregroundBranchId!,
      kind: "user", payload: { text: "new head" }, secrecy: [], audience: [], evidenceKind: "user_statement",
    });
    formatStatusBar(harness, state);
    assert.equal(projections, 2);
    await executeSlashCommand("/revoke project:revoked", harness, state);
    formatStatusBar(harness, state);
    assert.equal(projections, 3);
    await executeSlashCommand("/surface group:lab", harness, state);
    formatStatusBar(harness, state);
    assert.equal(projections, 4);
  });

  it("lists active jobs and stops one or all on this surface independently of Esc", async () => {
    const { harness, state, store, model } = createCliFixture();
    const { branchId } = await harness.submitUserMessage({ surfaceId: state.activeSurfaceId, text: "seed" });
    model.complete = async ({ signal }) => new Promise((_, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    });
    const command = (line: string) => executeSlashCommand(line, harness, state);
    await command("/fork first goal");
    await command("/fork second goal");
    const [first, second] = store.listBranches(state.identityId, { role: "work" });
    assert.ok(first && second);
    for (const output of [formatStatusBar(harness, state), (await command("/jobs")).output!]) {
      assert.ok(output.includes(shortId(first.id)));
      assert.ok(output.includes(shortId(second.id)));
      assert.match(output, /running.*first goal/);
      assert.match(output, /running.*second goal/);
    }
    const turn = harness.submitUserMessage({ surfaceId: state.activeSurfaceId, text: "foreground" });
    assert.ok(harness.abortActiveTurn(branchId));
    await turn;
    assert.equal(store.getBranch(first.id)!.runStatus, "running");
    assert.equal(store.getBranch(second.id)!.runStatus, "running");
    await assert.rejects(command("/stop br_"), /Ambiguous/);
    await command(`/stop ${shortId(first.id)}`);
    assert.equal(store.getBranch(first.id)!.lifecycleStatus, "cancelled");
    assert.equal(store.getBranch(second.id)!.runStatus, "running");
    await command("/surface group:lab");
    await command("/stop all");
    assert.equal(store.getBranch(second.id)!.runStatus, "running");
    await command("/surface private");
    await command("/stop all");
    await harness.waitForBackgroundWork();
    assert.equal(store.getBranch(second.id)!.lifecycleStatus, "cancelled");
    assert.equal(store.getBranch(branchId)!.lifecycleStatus, "active");
    assert.equal(store.getIdentity(state.identityId)!.budgetReservedTokens, 0);
    assert.doesNotMatch(formatStatusBar(harness, state), /bg job/);
    assert.equal(store.listProposals(state.identityId).length, 0);
  });

  it("isolates the credential-free fallback from the live DB and working directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "ithaca-fallback-"));
    dirs.push(dir);
    const home = join(dir, "home");
    const out = execFileSync(process.execPath, [join(process.cwd(), "src/cli/main.ts"), "--plain"], {
      cwd: dir,
      env: { ITHACA_HOME: home, HOME: dir, PATH: process.env.PATH, TMPDIR: dir },
      input: "/status\nInspect queue.json\n/quit\n",
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.match(out, /DEMO \(no API key detected/);
    assert.match(out, /SQLite DB\s+: .*ithaca-demo-.*demo\.sqlite/);
    assert.equal(existsSync(join(home, "data", "ithaca.sqlite")), false);
    assert.equal(existsSync(join(dir, "queue.json")), false);
    const root = out.match(/workspace=([^\n]+)/)?.[1];
    assert.ok(root && !existsSync(root));
  });
});
