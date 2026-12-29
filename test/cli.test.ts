import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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

  return { dir, store, harness, state };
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
});
