#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { ModelDriver } from "../contracts/interfaces.ts";
import type { Capability, IdentityConfig, ModelRef } from "../contracts/types.ts";
import { createHarness } from "../harness/index.ts";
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
  workspace: string;
  dbPath?: string;
  model?: string;
  forkMode: "model_assisted" | "harness_driven";
}

function parseArgs(argv: string[]): CliFlags {
  const flags: CliFlags = {
    demo: false,
    plain: false,
    workspace: process.cwd(),
    forkMode: "model_assisted",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--demo") flags.demo = true;
    else if (arg === "--plain") flags.plain = true;
    else if (arg === "--workspace" && argv[i + 1]) flags.workspace = resolve(argv[++i]!);
    else if (arg === "--db" && argv[i + 1]) flags.dbPath = resolve(argv[++i]!);
    else if (arg === "--model" && argv[i + 1]) flags.model = argv[++i]!;
    else if (arg === "--fork-mode" && (argv[i + 1] === "model_assisted" || argv[i + 1] === "harness_driven")) {
      flags.forkMode = argv[++i] as "model_assisted" | "harness_driven";
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Ithaca — Minimalist Forkable Personal Agent CLI / TUI",
          "",
          "Usage: ithaca [options]",
          "  --demo                    Run offline interactive walkthrough (zero API key needed)",
          "  --plain                   Force plain readline REPL instead of Pi TUI",
          "  --workspace <dir>         Workspace root directory (default: cwd)",
          "  --db <file>               SQLite database path (default: <workspace>/.ithaca/ithaca.sqlite)",
          "  --model <provider/id>     Explicit model, e.g. openai/gpt-4o or anthropic/claude-sonnet-4-5",
          "  --fork-mode <mode>        model_assisted (default) | harness_driven",
        ].join("\n"),
      );
      process.exit(0);
    }
  }
  return flags;
}

function resolveModelSetup(flags: CliFlags): {
  driver: ModelDriver;
  defaultModel: ModelRef;
  modeLabel: string;
  availableModels: Array<{ provider: string; modelId: string }>;
} {
  if (flags.demo) {
    return {
      driver: createDemoModelDriver(flags.workspace),
      defaultModel: { provider: "demo", modelId: "scripted-walkthrough" },
      modeLabel: "DEMO (offline scripted)",
      availableModels: [{ provider: "demo", modelId: "scripted-walkthrough" }],
    };
  }

  const models = builtinModels();
  const configured: Array<{ provider: string; modelId: string }> = [];
  const preferredProviders = ["anthropic", "openai", "google", "deepseek", "openrouter"];
  const allProviders = [
    ...preferredProviders,
    ...models.getProviders().map((p) => p.id).filter((id) => !preferredProviders.includes(id)),
  ];

  for (const providerId of allProviders) {
    const provider = models.getProvider(providerId);
    if (!provider) continue;
    const auth = models.getAuth(providerId);
    if (!auth) continue;
    const providerModels = provider.getModels();
    for (const m of providerModels.slice(0, 5)) {
      configured.push({ provider: m.provider, modelId: m.id });
    }
  }

  let defaultModel: ModelRef | null = null;
  if (flags.model) {
    const slash = flags.model.indexOf("/");
    if (slash > 0 && slash < flags.model.length - 1) {
      defaultModel = { provider: flags.model.slice(0, slash), modelId: flags.model.slice(slash + 1) };
    } else {
      throw new Error(`Invalid --model format "${flags.model}". Expected <provider>/<modelId>.`);
    }
  } else if (configured.length > 0) {
    defaultModel = configured[0]!;
  }

  if (!defaultModel) {
    // Graceful fallback to demo mode when no provider API key is configured in environment!
    return {
      driver: createDemoModelDriver(flags.workspace),
      defaultModel: { provider: "demo", modelId: "scripted-walkthrough" },
      modeLabel: "DEMO (no API key detected; set OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY or pass --model)",
      availableModels: [{ provider: "demo", modelId: "scripted-walkthrough" }],
    };
  }

  return {
    driver: new PiAiModelDriver(models),
    defaultModel,
    modeLabel: `LIVE (${defaultModel.provider}/${defaultModel.modelId})`,
    availableModels: configured,
  };
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));
  const dataDir = join(flags.workspace, ".ithaca");
  mkdirSync(dataDir, { recursive: true });
  const dbPath = flags.dbPath ?? join(dataDir, flags.demo ? "demo.sqlite" : "ithaca.sqlite");
  const blobDir = join(dataDir, "blobs");

  const { driver, defaultModel, modeLabel, availableModels } = resolveModelSetup(flags);
  const store = openSqliteStore(dbPath, { blobDir, durability: "normal" });

  const defaultCapabilities: Capability[] = [
    { kind: "fs.read", roots: ["."], deny: [".private", ".ithaca", "**/.env", "**/.env.*"] },
    { kind: "fs.write", roots: ["."], mode: "stage_patch" },
    { kind: "branch.fork", allowedRoles: ["work"], maxDepth: 2 },
    { kind: "commit.workspace", roots: ["."] },
    { kind: "commit.memory", scopes: ["personal", "project", "working"], autoApprove: false },
  ];

  const defaultConfig: IdentityConfig = {
    forkMode: flags.forkMode,
    defaultModel,
    compaction: { softLimitTokens: 32_000, keepRecentTokens: 8_000, hardReserveTokens: 16_000 },
    zone0MemoryBudgetTokens: 600,
    forkContextBudgetTokens: 800,
    maxConcurrentWork: 4,
    inlineReadMaxRounds: 1,
    inlineReadMaxBytes: 4096,
    artifactInlineMaxBytes: 32_768,
    blobDir,
    durability: "normal",
  };

  // Single living Identity across restarts ("弱化会话概念"): reopen if already persisted!
  const identityId = "id_self";
  let identity = store.getIdentity(identityId);
  let activeSurfaceId = "private";
  if (!identity) {
    const boot = store.bootstrapIdentity({
      id: identityId,
      name: "Ithaca",
      systemPrompt:
        "You are Ithaca, a calm, minimalist personal assistant. Keep foreground replies concise and focused. Use fork for heavy file investigation or code edits so foreground stays clean.",
      config: defaultConfig,
      defaultCapabilities,
      budgetLimit: { maxTokens: 500_000, maxTurns: 200, maxDepth: 3 },
      workspaceRoot: flags.workspace,
    });
    identity = boot.identity;
    activeSurfaceId = boot.privateSurface.id;
  } else {
    // Sync active model/forkMode flag on restart while keeping persisted history & cards!
    identity = store.updateIdentityConfig(identity.id, {
      ...identity.config,
      defaultModel,
      forkMode: flags.forkMode,
    });
    const surfaces = store.listSurfaces(identity.id);
    activeSurfaceId = surfaces.find((s) => s.audienceKind === "private")?.id ?? surfaces[0]?.id ?? "private";
  }

  const policy = createPolicyEngine();
  const projector = createProjector(policy);
  const tools = createToolRegistry();
  const harness = createHarness({
    identityId: identity.id,
    workspaceRoot: flags.workspace,
    store,
    policy,
    projector,
    tools,
    model: driver,
    autoDistillBackground: true,
  });

  const state: CliSessionState = {
    identityId: identity.id,
    activeSurfaceId,
    workspaceRoot: flags.workspace,
    dbPath,
    modeLabel,
    availableModels,
  };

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
