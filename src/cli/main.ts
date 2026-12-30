#!/usr/bin/env node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BudgetExceededError, type ModelDriver } from "../contracts/interfaces.ts";
import type { ForkMode, IdentityConfig, ModelRef } from "../contracts/types.ts";
import {
  buildConfiguredModels,
  ensureIthacaHome,
  FileCredentialStore,
  initConfigFile,
  loadIthacaConfig,
  resolveIthacaPaths,
  type LoadedIthacaConfig,
  type ReasoningEffort,
  type WorkWorkspaceMode,
  type ForegroundWriteMode,
  type ProposalJoinMode,
} from "../config/index.ts";
import { createHarness, type DefaultIthacaHarness, type HarnessEvent } from "../harness/index.ts";
import { PiAiModelDriver } from "../model/index.ts";
import { createPolicyEngine } from "../policy/index.ts";
import { createProjector } from "../projector/index.ts";
import { openSqliteStore } from "../store/index.ts";
import { createToolRegistry } from "../tools/index.ts";
import type { CliSessionState } from "./commands.ts";
import { createDemoModelDriver } from "./demo-model.ts";
import { runPlainRepl, runTuiApp } from "./tui-app.ts";

interface CliFlags {
  demo: boolean;
  plain: boolean;
  initConfig: boolean;
  homeOverride?: string;
  workspace: string;
  dbPath?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  forkMode?: ForkMode;
  task?: string;
  taskFile?: string;
  resultJson?: string;
  workMode?: WorkWorkspaceMode;
  foregroundWrite?: ForegroundWriteMode;
  joinMode?: ProposalJoinMode;
}

function option<const T extends string>(flag: string, value: string | undefined, allowed?: readonly T[]): T {
  if (!value || (allowed && !allowed.includes(value as T))) {
    throw new Error("Expected " + (allowed?.join(" | ") ?? "a value") + " for " + flag);
  }
  return value as T;
}

function parseArgs(argv: string[]): CliFlags {
  const flags: CliFlags = {
    demo: false,
    plain: false,
    initConfig: false,
    workspace: process.cwd(),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--demo") flags.demo = true;
    else if (arg === "--plain") flags.plain = true;
    else if (arg === "--init-config") flags.initConfig = true;
    else if (arg === "--home" && argv[i + 1]) flags.homeOverride = argv[++i]!;
    else if (arg === "--workspace" && argv[i + 1]) flags.workspace = resolve(argv[++i]!);
    else if (arg === "--db" && argv[i + 1]) flags.dbPath = argv[++i]!;
    else if (arg === "--model" && argv[i + 1]) flags.model = argv[++i]!;
    else if (arg === "--reasoning-effort") {
      flags.reasoningEffort = option(arg, argv[++i], ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    }
    else if (arg === "--task") flags.task = option(arg, argv[++i]);
    else if (arg === "--task-file") flags.taskFile = option(arg, argv[++i]);
    else if (arg === "--result-json") flags.resultJson = option(arg, argv[++i]);
    else if (arg === "--work-mode") flags.workMode = option(arg, argv[++i], ["worktree_copy", "virtual_overlay", "direct"]);
    else if (arg === "--foreground-write") flags.foregroundWrite = option(arg, argv[++i], ["fork_only", "auto_fold"]);
    else if (arg === "--join-mode") flags.joinMode = option(arg, argv[++i], ["auto_clean", "review"]);
    else if (arg === "--fork-mode" && (argv[i + 1] === "model_assisted" || argv[i + 1] === "harness_driven")) {
      flags.forkMode = argv[++i] as ForkMode;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Ithaca — Minimalist Forkable Personal Agent CLI / TUI",
          "",
          "Home layout (~/.ithaca or $ITHACA_HOME):",
          "  ~/.ithaca/config.json          Personal settings, models & custom providers",
          "  ~/.ithaca/auth.json            Stored API keys / OAuth credentials (0600)",
          "  ~/.ithaca/data/ithaca.sqlite   Single persistent Personal Agent database",
          "  ~/.ithaca/data/blobs/          Content-addressed large artifact blobs",
          "  <workspace>/.ithaca/config.json  Optional safe project-level overrides",
          "",
          "Usage: ithaca [options]",
          "  --home <dir>              Override ~/.ithaca directory (or set ITHACA_HOME)",
          "  --init-config             Create starter ~/.ithaca/config.json and exit",
          "  --demo                    Run offline interactive walkthrough (uses data/demo.sqlite)",
          "  --plain                   Force plain readline REPL instead of Pi TUI",
          "  --workspace <dir>         Workspace root directory (default: cwd)",
          "  --db <file>               Override SQLite database path",
          "  --model <provider/id>     Explicit model, e.g. openai/gpt-4o or anthropic/claude-sonnet-4-5",
          "  --reasoning-effort <lvl>  off | minimal | low | medium | high | xhigh | max",
          "  --task <text>             Run one message and wait for background work",
          "  --task-file <path>        Read one complete UTF-8 task from a file",
          "  --result-json <path>      Write task usage and activity to JSON",
          "  --work-mode <mode>        worktree_copy | virtual_overlay | direct",
          "  --foreground-write <mode> fork_only | auto_fold",
          "  --join-mode <mode>        auto_clean | review",
          "  --fork-mode <mode>        model_assisted (default) | harness_driven",
        ].join("\n"),
      );
      process.exit(0);
    }
  }
  if (flags.task && flags.taskFile) throw new Error("Choose either --task or --task-file");
  if (flags.resultJson && !flags.task && !flags.taskFile) throw new Error("--result-json requires a task");
  return flags;
}

async function resolveModelSetup(
  flags: CliFlags,
  loadedConfig: LoadedIthacaConfig,
  authStore: FileCredentialStore,
): Promise<{
  driver: ModelDriver;
  defaultModel: ModelRef;
  modeLabel: string;
  fallbackRoot?: string;
  availableModels: Array<{ provider: string; modelId: string }>;
} | null> {
  if (flags.demo) {
    return {
      driver: createDemoModelDriver(loadedConfig.paths.workspaceRoot),
      defaultModel: { provider: "demo", modelId: "scripted-walkthrough" },
      modeLabel: "DEMO (offline scripted)",
      availableModels: [{ provider: "demo", modelId: "scripted-walkthrough" }],
    };
  }

  const models = buildConfiguredModels({
    credentials: authStore,
    providers: loadedConfig.providers,
    defaultReasoning: Boolean(loadedConfig.reasoningEffort && loadedConfig.reasoningEffort !== "off"),
  });

  const configured: Array<{ provider: string; modelId: string }> = [];
  const customProviderIds = Object.keys(loadedConfig.providers);
  const preferredProviders = [...customProviderIds, "anthropic", "openai", "google", "deepseek", "openrouter"];
  const seenProviders = new Set<string>();
  const orderedProviders: string[] = [];
  for (const id of [...preferredProviders, ...models.getProviders().map((p) => p.id)]) {
    if (seenProviders.has(id)) continue;
    seenProviders.add(id);
    orderedProviders.push(id);
  }

  for (const providerId of orderedProviders) {
    const provider = models.getProvider(providerId);
    if (!provider) continue;
    let authCheck;
    try {
      authCheck = await models.checkAuth(providerId);
    } catch {
      authCheck = undefined;
    }
    if (!authCheck) continue;
    const providerModels = provider.getModels();
    for (const m of providerModels.slice(0, 6)) {
      configured.push({ provider: m.provider, modelId: m.id });
    }
  }

  let defaultModel: ModelRef | null = loadedConfig.explicitModel ?? null;
  if (defaultModel) {
    // Allow explicit model when its provider exists and has auth (or if explicitly passed via --model).
    const knownModel = models.getModel(defaultModel.provider, defaultModel.modelId);
    let authCheck;
    try {
      authCheck = await models.checkAuth(defaultModel.provider);
    } catch {
      authCheck = undefined;
    }
    if (!authCheck && flags.model && (flags.task || flags.taskFile)) return null;
    if (!knownModel || !authCheck) {
      // If user explicitly passed --model on CLI, honor it so PiAiModelDriver gives the exact error if misconfigured;
      // if it only came from config without credentials yet, fall back to any configured provider or DEMO.
      if (!flags.model) {
        defaultModel = configured[0] ?? null;
      }
    }
  } else if (configured.length > 0) {
    defaultModel = configured[0]!;
  }

  if (!defaultModel) {
    if (flags.task || flags.taskFile) return null;
    const fallbackRoot = mkdtempSync(join(tmpdir(), "ithaca-demo-"));
    process.once("exit", () => rmSync(fallbackRoot, { recursive: true, force: true }));
    return {
      fallbackRoot,
      driver: createDemoModelDriver(fallbackRoot),
      defaultModel: { provider: "demo", modelId: "scripted-walkthrough" },
      modeLabel: `DEMO (no API key detected; run /auth set <provider> <key>, edit ${loadedConfig.paths.configPath}, or export API key env)`,
      availableModels: [{ provider: "demo", modelId: "scripted-walkthrough" }],
    };
  }

  return {
    driver: new PiAiModelDriver(models, loadedConfig.reasoningEffort),
    defaultModel,
    modeLabel: `LIVE (${defaultModel.provider}/${defaultModel.modelId})`,
    availableModels: configured,
  };
}

async function runTask(
  harness: DefaultIthacaHarness,
  state: CliSessionState & { config: LoadedIthacaConfig },
  model: ModelRef,
  text: string,
  resultPath?: string,
) {
  const started = Date.now();
  const calls: Extract<HarnessEvent, { type: "model_usage" }>[] = [];
  const toolTrace: { branchId: string; toolName: string; durationMs: number; isError: boolean }[] = [];
  const forkTrace: { branchId: string; role: string; goal: string | null }[] = [];
  const runningTools = new Map<string, { started: number; entry: typeof toolTrace[number] }>();
  const activity = {
    interruptions: 0,
    forks: 0, splits: 0, compactions: 0, proposalsCreated: 0, receiptsApplied: 0, openProposals: 0,
    branchErrors: [] as { branchId: string; message: string }[],
  };
  let answer: string | undefined;
  const receipts: string[] = [];
  const unsubscribe = harness.onEvent(event => {
    switch (event.type) {
      case "model_usage": calls.push(event); break;
      case "branch_forked":
        activity.forks++;
        forkTrace.push({ branchId: event.branchId, role: event.role, goal: event.goal });
        break;
      case "tool_started": {
        const entry = { branchId: event.branchId, toolName: event.toolName, durationMs: 0, isError: true };
        toolTrace.push(entry);
        runningTools.set(event.invocationId, { started: performance.now(), entry });
        break;
      }
      case "tool_completed": {
        const tool = runningTools.get(event.invocationId);
        if (tool) {
          tool.entry.durationMs = Math.round(performance.now() - tool.started);
          tool.entry.isError = event.isError;
          runningTools.delete(event.invocationId);
        }
        break;
      }
      case "turn_interrupted":
        activity.interruptions++;
        for (const [id, tool] of runningTools) {
          if (tool.entry.branchId !== event.branchId) continue;
          tool.entry.durationMs = Math.round(performance.now() - tool.started);
          runningTools.delete(id);
        }
        break;
      case "foreground_split": activity.splits++; break;
      case "compaction_started": activity.compactions++; break;
      case "proposal_created": activity.proposalsCreated++; break;
      case "branch_error": activity.branchErrors.push({ branchId: event.branchId, message: event.message }); break;
      case "assistant_message":
        if (event.isForeground) answer = event.text;
        break;
      case "receipt_applied":
        activity.receiptsApplied++;
        receipts.push("Receipt " + event.receiptId + " applied (" + event.acceptedCount + " accepted)");
        break;
    }
  });
  let error: string | undefined;
  let completed = false;
  let budgetExceeded = false;
  try {
    harness.recover();
    const turn = await harness.submitUserMessage({ surfaceId: state.activeSurfaceId, text, channel: "task" });
    completed = turn.assistantEvent !== null;
  } catch (cause) {
    budgetExceeded = cause instanceof BudgetExceededError;
    error = cause instanceof Error ? cause.message : String(cause);
  } finally {
    await harness.waitForBackgroundWork();
    unsubscribe();
  }
  activity.openProposals = harness.store.listProposals(state.identityId, {
    surfaceId: state.activeSurfaceId, status: "open",
  }).length;
  const usage = {
    inputUncachedTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalInputTokens: 0,
    outputTokens: 0, reasoningTokens: 0, costUsd: null as number | null, modelCalls: calls.length,
  };
  for (const call of calls) {
    usage.inputUncachedTokens += call.inputTokens;
    usage.cacheReadTokens += call.cacheReadTokens;
    usage.cacheWriteTokens += call.cacheWriteTokens;
    usage.outputTokens += call.outputTokens;
    usage.reasoningTokens += call.reasoningTokens ?? 0;
    if (call.costUsd != null) usage.costUsd = (usage.costUsd ?? 0) + call.costUsd;
  }
  usage.totalInputTokens = usage.inputUncachedTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const firstBranchError = activity.branchErrors[0];
  const effectiveError = error ?? (firstBranchError ? `${firstBranchError.branchId}: ${firstBranchError.message}` : undefined);
  const ok = effectiveError === undefined && completed;
  const terminalReason = ok ? "completed" : budgetExceeded ? "budget_exceeded"
    : !effectiveError && activity.interruptions > 0 ? "interrupted" : "error";
  if (answer) console.log(answer);
  for (const receipt of receipts) console.log(receipt);
  for (const failure of activity.branchErrors) console.error(failure.branchId, failure.message);
  if (resultPath) {
    const result = {
      ok, terminalReason, error: effectiveError, finalReply: answer ?? null, model: model.provider + "/" + model.modelId, workspaceRoot: state.workspaceRoot,
      workWorkspaceMode: harness.workWorkspaceMode, foregroundWriteMode: state.config.foregroundWriteMode,
      proposalJoinMode: harness.getProposalJoinMode(), durationMs: Date.now() - started, usage, activity, calls, toolTrace, forkTrace,
    };
    writeFileSync(resultPath, JSON.stringify(result, null, 2) + "\n");
  }
  if (!ok) {
    console.error(effectiveError ?? "Task ended without a completed response");
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));
  const paths = resolveIthacaPaths({
    homeOverride: flags.homeOverride,
    workspaceRoot: flags.workspace,
    dbPathOverride: flags.dbPath,
    demo: flags.demo,
  });
  ensureIthacaHome(paths);

  if (flags.initConfig) {
    const res = initConfigFile(paths.configPath);
    console.log(
      res.created
        ? `Created starter config at ${res.path}`
        : `Config already exists at ${res.path} (left untouched).`,
    );
    return;
  }

  const loadedConfig = loadIthacaConfig({
    paths,
    cliModel: flags.model,
    cliReasoningEffort: flags.reasoningEffort,
    cliForkMode: flags.forkMode,
  });
  const task = flags.taskFile ? readFileSync(flags.taskFile, "utf8") : flags.task;
  if (task !== undefined && !task.trim()) throw new Error("Task cannot be empty");
  if (flags.foregroundWrite) loadedConfig.foregroundWriteMode = flags.foregroundWrite;
  if (flags.workMode) loadedConfig.workWorkspaceMode = flags.workMode;
  if (flags.joinMode) loadedConfig.proposalJoinMode = flags.joinMode;
  const authStore = new FileCredentialStore(paths.authPath);

  const setup = await resolveModelSetup(flags, loadedConfig, authStore);
  if (!setup) {
    console.error("No live model credentials configured for --task/--task-file; pass --demo to test offline");
    process.exitCode = 2;
    return;
  }
  const { driver, defaultModel, modeLabel, availableModels, fallbackRoot } = setup;
  if (fallbackRoot) {
    // Keep /auth and /config pointed at the user's home, but isolate all demo data and tools.
    paths.workspaceRoot = fallbackRoot;
    paths.dataDir = join(fallbackRoot, "data");
    paths.dbPath = join(paths.dataDir, "demo.sqlite");
    paths.blobDir = join(paths.dataDir, "blobs");
    ensureIthacaHome(paths);
  }
  const store = openSqliteStore(paths.dbPath, {
    blobDir: paths.blobDir,
    durability: loadedConfig.identityConfigBase.durability,
  });

  const fullIdentityConfig: IdentityConfig = {
    ...loadedConfig.identityConfigBase,
    blobDir: paths.blobDir,
    defaultModel,
  };

  const foregroundDirect =
    task !== undefined &&
    loadedConfig.foregroundWriteMode === "auto_fold" &&
    loadedConfig.workWorkspaceMode === "direct";
  const effectiveCapabilities = foregroundDirect
    ? loadedConfig.defaultCapabilities.map((cap) =>
        cap.kind === "fs.write" ? { ...cap, mode: "direct" as const } : cap,
      )
    : loadedConfig.defaultCapabilities;

  // Single living Personal Agent Identity across workspaces & restarts ("弱化会话概念")!
  const identityId = "id_self";
  let identity = store.getIdentity(identityId);
  let activeSurfaceId = "private";
  if (!identity) {
    const boot = store.bootstrapIdentity({
      id: identityId,
      name: loadedConfig.name,
      systemPrompt: loadedConfig.systemPrompt,
      config: fullIdentityConfig,
      defaultCapabilities: effectiveCapabilities,
      budgetLimit: loadedConfig.budgetLimit,
      ...(foregroundDirect ? { workspaceMode: "direct" as const } : {}),
      workspaceRoot: paths.workspaceRoot,
    });
    identity = boot.identity;
    activeSurfaceId = boot.privateSurface.id;
  } else {
    // Sync active model, roleModels, compaction, and forkMode from config/flags on restart while keeping history & cards!
    identity = store.updateIdentityConfig(identity.id, {
      ...identity.config,
      ...fullIdentityConfig,
    }, effectiveCapabilities, loadedConfig.systemPrompt, loadedConfig.budgetLimit, foregroundDirect ? "direct" : "virtual_overlay");
    const surfaces = store.listSurfaces(identity.id);
    activeSurfaceId = surfaces.find((s) => s.audienceKind === "private")?.id ?? surfaces[0]?.id ?? "private";
  }

  const policy = createPolicyEngine();
  const projector = createProjector(policy);
  const workWorkspaceMode = (flags.demo || fallbackRoot) && !flags.workMode ? "virtual_overlay" : loadedConfig.workWorkspaceMode;
  const tools = createToolRegistry({ foregroundWriteMode: loadedConfig.foregroundWriteMode, workWorkspaceMode });
  const harness = createHarness({
    identityId: identity.id,
    workspaceRoot: paths.workspaceRoot,
    homeDir: paths.homeDir,
    store,
    policy,
    projector,
    tools,
    model: driver,
    runBudgetLimit: loadedConfig.budgetLimit,
    workWorkspaceMode,
    proposalJoinMode: (flags.demo || fallbackRoot) && !flags.joinMode ? "review" : loadedConfig.proposalJoinMode,
    autoProposeBackground: true,
    autoDistillBackground: loadedConfig.autoDistillBackground,
    autoCompactBackground: loadedConfig.autoCompactBackground,
    autoCompactOnIdle: task === undefined,
  });

  const state = {
    identityId: identity.id,
    activeSurfaceId,
    workspaceRoot: paths.workspaceRoot,
    dbPath: paths.dbPath,
    modeLabel,
    paths,
    config: loadedConfig,
    authStore,
    availableModels,
  };

  if (task !== undefined) {
    try {
      await runTask(harness, state, defaultModel, task, flags.resultJson);
    } finally {
      store.close();
    }
    return;
  }

  const useTui = !flags.plain && process.stdin.isTTY && process.stdout.isTTY;
  if (useTui) {
    await runTuiApp(harness, state);
  } else {
    await runPlainRepl(harness, state);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
