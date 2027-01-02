#!/usr/bin/env node
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BudgetExceededError } from "../contracts/interfaces.ts";
import { isContextOverflow } from "../model/pi-ai-driver.ts";
import type { ForkMode, IdentityConfig, ModelRef, WorkspaceMode } from "../contracts/types.ts";
import {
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
  type ForkPromptVariant,
  type ForkPromptLocation,
  type ForkSurface,
} from "../config/index.ts";
import { createHarness, type DefaultIthacaHarness, type HarnessEvent } from "../harness/index.ts";
import type { BwrapMode, ShellSurface, UnattendedExitPolicy } from "../contracts/types.ts";
import { createPolicyEngine } from "../policy/index.ts";
import { createProjector } from "../projector/index.ts";
import { openSqliteStore } from "../store/index.ts";
import { createToolRegistry } from "../tools/index.ts";
import type { CliSessionState } from "./commands.ts";
import { firstModelRef, resolveModelSetup } from "./model-setup.ts";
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
  foregroundMode?: WorkspaceMode;
  foregroundWrite?: ForegroundWriteMode;
  joinMode?: ProposalJoinMode;
  shellSurface?: ShellSurface;
  forkSurface?: ForkSurface;
  defaultYieldMs?: number;
  enableScratch: boolean;
  bwrapMode?: BwrapMode;
  unattendedExitPolicy?: UnattendedExitPolicy;
  deadlineMs?: number;
  forkPromptVariant?: ForkPromptVariant;
  forkPromptLocation?: ForkPromptLocation;
  disableOptionalFork: boolean;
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
    enableScratch: false,
    disableOptionalFork: false,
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
    else if (arg === "--work-mode") flags.workMode = option(arg, argv[++i], ["worktree_copy", "git_worktree", "virtual_overlay", "direct"]);
    else if (arg === "--foreground-mode" || arg === "--foreground-workspace-mode") {
      flags.foregroundMode = option(arg, argv[++i], ["worktree_copy", "git_worktree", "virtual_overlay", "direct"]);
    }
    else if (arg === "--foreground-write") flags.foregroundWrite = option(arg, argv[++i], ["fork_only", "auto_fold"]);
    else if (arg === "--join-mode") flags.joinMode = option(arg, argv[++i], ["auto_clean", "review"]);
    else if (arg === "--shell-surface") flags.shellSurface = option(arg, argv[++i], ["s1", "s2", "s3"]);
    else if (arg === "--fork-surface") flags.forkSurface = option(arg, argv[++i], ["v1", "v2"]);
    else if (arg === "--default-yield-ms") flags.defaultYieldMs = Number(option(arg, argv[++i]));
    else if (arg === "--enable-scratch") flags.enableScratch = true;
    else if (arg === "--bwrap") flags.bwrapMode = option(arg, argv[++i], ["auto", "off"]);
    else if (arg === "--unattended-exit-policy") flags.unattendedExitPolicy = option(arg, argv[++i], ["none", "advisory_audit", "verified_audit"]);
    else if (arg === "--deadline-ms") flags.deadlineMs = Number(option(arg, argv[++i]));
    else if (arg === "--fork-prompt") flags.forkPromptVariant = option(arg, argv[++i], ["a_baseline", "b_unrestricted", "c1_inherit", "c2_cost", "d_lightweight", "e_parallel"]);
    else if (arg === "--fork-prompt-location") flags.forkPromptLocation = option(arg, argv[++i], ["tool", "system"]);
    else if (arg === "--disable-optional-fork") flags.disableOptionalFork = true;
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
          "       ithaca serve [--port <n>] [--home <dir>] [--demo]",
          "       ithaca web [--app] [--port <n>] [--desk <id>] [--workspace <dir>] [--no-open]",
          "       ithaca app [workspaceDir] [--demo] [--home <dir>]   Native desktop window (Electron)",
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
          "  --work-mode <mode>        worktree_copy | git_worktree | virtual_overlay | direct",
          "  --foreground-mode <mode>  Foreground workspace mode (independent of --work-mode)",
          "  --foreground-write <mode> fork_only | auto_fold",
          "  --join-mode <mode>        auto_clean | review",
          "  --fork-mode <mode>        model_assisted (default) | harness_driven",
          "  --shell-surface <s1|s2|s3>  Select the shell interaction schema",
          "  --fork-surface <v1|v2>    Select the fork interaction schema (default: v2)",
          "  --default-yield-ms <n>    Default shell observation window",
          "  --enable-scratch          Enable branch-leased scratch workspaces",
          "  --bwrap <auto|off>        Wrap isolated shell sessions with bubblewrap",
          "  --unattended-exit-policy <policy>  none | advisory_audit | verified_audit",
          "  --deadline-ms <n>         Set an absolute run deadline relative to now",
          "  --fork-prompt <variant>   a_baseline | b_unrestricted | c1_inherit | c2_cost | d_lightweight | e_parallel",
          "  --fork-prompt-location <tool|system>",
          "  --disable-optional-fork   Hide optional fork from a capable foreground model",
        ].join("\n"),
      );
      process.exit(0);
    }
  }
  if (flags.task && flags.taskFile) throw new Error("Choose either --task or --task-file");
  if (flags.resultJson && !flags.task && !flags.taskFile) throw new Error("--result-json requires a task");
  if (flags.defaultYieldMs !== undefined && (!Number.isSafeInteger(flags.defaultYieldMs) || flags.defaultYieldMs < 0)) {
    throw new Error("--default-yield-ms must be a nonnegative integer");
  }
  if (flags.deadlineMs !== undefined && (!Number.isSafeInteger(flags.deadlineMs) || flags.deadlineMs <= 0)) {
    throw new Error("--deadline-ms must be a positive integer");
  }
  return flags;
}

// Keep result JSON bounded and free of branch IDs, raw provider errors and user text.
function compactionDiscardCode(reason: string): string {
  switch (reason) {
    case "branch_inactive": case "branch_cancelled": case "branch_archived": case "branch_revoked":
    case "branch_finalizing": case "work_completed": case "stale_after_split": case "turn_started":
    case "user_message": case "context_overflow":
      return reason;
  }
  if (reason.startsWith("No eligible safe cut")) return "no_safe_cut";
  if (reason.startsWith("Invalid compaction checkpoint:")) return "invalid_checkpoint";
  if (reason.startsWith("Unexpected tool call")) return "unexpected_tool_call";
  if (reason.startsWith("Checkpoint policy changed")) return "policy_changed";
  if (/^(Active checkpoint changed|Checkpoint (boundaries|epoch|cut))/.test(reason)) return "stale_checkpoint";
  if (isContextOverflow(reason)) return "context_overflow";
  return "other";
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
    forks: 0, splits: 0, compactions: 0, compactionsCommitted: 0, proposalsCreated: 0, receiptsApplied: 0, openProposals: 0,
    compactionDiscarded: {} as Record<string, number>,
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
      case "checkpoint_committed": activity.compactionsCommitted++; break;
      case "compaction_discarded": {
        const code = compactionDiscardCode(event.reason);
        activity.compactionDiscarded[code] = (activity.compactionDiscarded[code] ?? 0) + 1;
        break;
      }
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
    await harness.reapAllShellSessions();
    unsubscribe();
  }
  activity.openProposals = harness.store.listProposals(state.identityId, {
    surfaceId: state.activeSurfaceId, status: "open",
  }).filter(proposal => !(proposal.items.length > 0 && proposal.items.every(item => item.agentStaged))).length;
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
  const foregroundBranchId = harness.store.getSurface(state.activeSurfaceId)?.foregroundBranchId;
  const fatalBranchError = activity.branchErrors.find(entry =>
    !completed || entry.branchId === foregroundBranchId || state.config.forkSurface === "v1",
  );
  const effectiveError = error ?? (fatalBranchError ? `${fatalBranchError.branchId}: ${fatalBranchError.message}` : undefined);
  const backgroundBudgetExceeded = !budgetExceeded && activity.branchErrors.some(
    entry => /deadline exceeded|budget exceeded|turn limit .* exceeded/i.test(entry.message),
  );
  const ok = effectiveError === undefined && completed;
  const terminalReason = ok ? "completed" : (budgetExceeded || backgroundBudgetExceeded) ? "budget_exceeded"
    : !effectiveError && activity.interruptions > 0 ? "interrupted" : "error";
  if (answer) console.log(answer);
  for (const receipt of receipts) console.log(receipt);
  for (const failure of activity.branchErrors) console.error(failure.branchId, failure.message);
  if (resultPath) {
    const foreground = harness.store.getSurface(state.activeSurfaceId)?.foregroundBranchId;
    const projected = foreground ? harness.project(foreground) : undefined;
    const visibleTools = projected?.context.tools?.map(tool => tool.name) ?? [];
    const redact = (value: string) => value.replace(/((?:api[_-]?key|token|password|secret)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
    const cliArgs: string[] = [];
    let redactNext = false;
    for (const arg of process.argv.slice(2)) {
      if (redactNext) {
        cliArgs.push("[REDACTED]");
        redactNext = false;
      } else {
        cliArgs.push(redact(arg));
        redactNext = /^(?:--api-key|--token|--password|--secret)$/.test(arg);
      }
    }
    let gitSha: string | null = process.env.ITHACA_GIT_SHA?.trim() || null;
    if (!gitSha) {
      try {
        const runtimeDir = dirname(fileURLToPath(import.meta.url));
        gitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: runtimeDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
      } catch {
        gitSha = null;
      }
    }
    const result = {
      ok, terminalReason, error: effectiveError, finalReply: answer ?? null, model: model.provider + "/" + model.modelId, workspaceRoot: state.workspaceRoot,
      workWorkspaceMode: harness.workWorkspaceMode, foregroundWriteMode: state.config.foregroundWriteMode,
      proposalJoinMode: harness.getProposalJoinMode(), durationMs: Date.now() - started, usage, activity, calls, toolTrace,
      forkTrace: harness.getForkTrace(),
      shellTrace: harness.getShellTrace(),
      runMeta: {
        gitSha, cliArgs, foregroundWorkspaceMode: state.config.foregroundWorkspaceMode,
        workWorkspaceMode: harness.workWorkspaceMode, proposalJoinMode: harness.getProposalJoinMode(),
        shellSurface: state.config.shellSurface, forkSurface: state.config.forkSurface, defaultYieldMs: state.config.defaultYieldMs, enableScratch: state.config.enableScratch,
        bwrapMode: state.config.bwrapMode, unattendedExitPolicy: state.config.unattendedExitPolicy,
        forkPromptVariant: state.config.forkPromptVariant, forkPromptLocation: state.config.forkPromptLocation,
        disableOptionalFork: state.config.disableOptionalFork, forkVisible: visibleTools.includes("fork"),
        branchVisible: visibleTools.includes("branch"),
        redactedSystemPrompt: redact(projected?.context.systemPrompt ?? state.config.systemPrompt), visibleTools,
      },
    };
    writeFileSync(resultPath, JSON.stringify(result, null, 2) + "\n");
  }
  if (!ok) {
    console.error(effectiveError ?? "Task ended without a completed response");
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === "web" || command === "serve") {
    const { runServerCommand } = await import("./server.ts");
    await runServerCommand(command, args);
    return;
  }
  if (command === "app") {
    const { runAppCommand } = await import("./desktop-launch.ts");
    await runAppCommand(args);
    return;
  }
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

  const cliDeadlineAt = flags.deadlineMs !== undefined ? Date.now() + flags.deadlineMs : undefined;
  const loadedConfig = loadIthacaConfig({
    paths,
    cliModel: flags.model,
    cliReasoningEffort: flags.reasoningEffort,
    cliForkMode: flags.forkMode,
    cliWorkWorkspaceMode: flags.workMode,
    cliForegroundWorkspaceMode: flags.foregroundMode,
    cliShellSurface: flags.shellSurface,
    cliForkSurface: flags.forkSurface,
    cliDefaultYieldMs: flags.defaultYieldMs,
    cliEnableScratch: flags.enableScratch ? true : undefined,
    cliBwrapMode: flags.bwrapMode,
    cliUnattendedExitPolicy: flags.unattendedExitPolicy,
    cliDeadlineAt,
    cliForkPromptVariant: flags.forkPromptVariant,
    cliForkPromptLocation: flags.forkPromptLocation,
    cliDisableOptionalFork: flags.disableOptionalFork ? true : undefined,
  });
  const task = flags.taskFile ? readFileSync(flags.taskFile, "utf8") : flags.task;
  if (task !== undefined && !task.trim()) throw new Error("Task cannot be empty");
  if (flags.foregroundWrite) loadedConfig.foregroundWriteMode = flags.foregroundWrite;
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

  const global = loadIthacaConfig({
    paths, globalOnly: true, cliModel: flags.model, cliForkMode: flags.forkMode,
    cliReasoningEffort: flags.reasoningEffort, cliDeadlineAt,
  });
  const fullIdentityConfig: IdentityConfig = {
    ...global.identityConfigBase,
    blobDir: paths.blobDir,
    defaultModel: loadedConfig.loadedProjectConfig && !flags.demo && !fallbackRoot
      ? global.explicitModel ?? firstModelRef(availableModels) ?? defaultModel : defaultModel,
  };
  paths.workspaceRoot = realpathSync(paths.workspaceRoot);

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
      defaultCapabilities: global.defaultCapabilities,
      budgetLimit: global.budgetLimit,
      workspaceMode: loadedConfig.foregroundWorkspaceMode,
      workspaceRoot: paths.workspaceRoot,
    });
    identity = boot.identity;
    activeSurfaceId = boot.privateSurface.id;
  } else {
    // Sync active model, roleModels, compaction, and forkMode from config/flags on restart while keeping history & cards!
    const existing = store.listSurfaces(identity.id).find(surface =>
      surface.audienceKind === "private" && surface.workspaceRoot === paths.workspaceRoot);
    activeSurfaceId = existing?.id ?? store.createSurface({
      id: "private:desk_" + randomBytes(4).toString("hex"), identityId,
      audienceKind: "private", allowedScopes: ["public", "audience:private"], workspaceRoot: paths.workspaceRoot,
      workspaceMode: loadedConfig.foregroundWorkspaceMode,
    }).surface.id;
    identity = store.updateIdentityConfig(identity.id, fullIdentityConfig, global.defaultCapabilities, global,
      undefined, loadedConfig.foregroundWorkspaceMode, activeSurfaceId);
  }

  const policy = createPolicyEngine();
  const projector = createProjector(policy);
  const workWorkspaceMode = (flags.demo || fallbackRoot) && !flags.workMode ? "virtual_overlay" : loadedConfig.workWorkspaceMode;
  const effectiveJoinMode = (flags.demo || fallbackRoot) && !flags.joinMode ? "review" : loadedConfig.proposalJoinMode;
  const tools = createToolRegistry({
    foregroundWriteMode: loadedConfig.foregroundWriteMode,
    workWorkspaceMode,
    shellSurface: loadedConfig.shellSurface,
    forkSurface: loadedConfig.forkSurface,
    proposalJoinMode: effectiveJoinMode,
    defaultYieldMs: loadedConfig.defaultYieldMs,
    enableScratch: loadedConfig.enableScratch,
    forkPromptVariant: loadedConfig.forkPromptVariant,
    forkPromptLocation: loadedConfig.forkPromptLocation,
    disableOptionalFork: loadedConfig.disableOptionalFork,
  });
  const harness = createHarness({
    identityId: identity.id,
    workspaceRoot: paths.workspaceRoot,
    homeDir: paths.homeDir,
    store,
    policy,
    projector,
    tools,
    model: driver,
    deskCapabilities: loadedConfig.defaultCapabilities,
    capabilitiesForWorkspace: workspaceRoot => loadIthacaConfig({
      paths: resolveIthacaPaths({ homeOverride: paths.homeDir, workspaceRoot }),
    }).defaultCapabilities,
    deskConfig: loadedConfig.loadedProjectConfig ? { ...loadedConfig.identityConfigBase, defaultModel } : undefined,
    runBudgetLimit: loadedConfig.budgetLimit,
    workWorkspaceMode,
    shellSurface: loadedConfig.shellSurface,
    forkSurface: loadedConfig.forkSurface,
    defaultYieldMs: loadedConfig.defaultYieldMs,
    enableScratch: loadedConfig.enableScratch,
    bwrapMode: loadedConfig.bwrapMode,
    unattendedExitPolicy: loadedConfig.unattendedExitPolicy,
    forkPromptVariant: loadedConfig.forkPromptVariant,
    forkPromptLocation: loadedConfig.forkPromptLocation,
    proposalJoinMode: effectiveJoinMode,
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
      await harness.reapAllShellSessions();
      store.close();
    }
    return;
  }

  const useTui = !flags.plain && process.stdin.isTTY && process.stdout.isTTY;
  try {
    if (useTui) {
      await runTuiApp(harness, state);
    } else {
      await runPlainRepl(harness, state);
    }
  } finally {
    await harness.reapAllShellSessions();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
