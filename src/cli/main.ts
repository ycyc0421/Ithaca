#!/usr/bin/env node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ModelDriver } from "../contracts/interfaces.ts";
import type { ForkMode, IdentityConfig, ModelRef } from "../contracts/types.ts";
import {
  buildConfiguredModels,
  ensureIthacaHome,
  FileCredentialStore,
  initConfigFile,
  loadIthacaConfig,
  resolveIthacaPaths,
  type LoadedIthacaConfig,
} from "../config/index.ts";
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
  initConfig: boolean;
  homeOverride?: string;
  workspace: string;
  dbPath?: string;
  model?: string;
  forkMode?: ForkMode;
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
          "  --fork-mode <mode>        model_assisted (default) | harness_driven",
        ].join("\n"),
      );
      process.exit(0);
    }
  }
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
}> {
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
    driver: new PiAiModelDriver(models),
    defaultModel,
    modeLabel: `LIVE (${defaultModel.provider}/${defaultModel.modelId})`,
    availableModels: configured,
  };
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
    cliForkMode: flags.forkMode,
  });
  const authStore = new FileCredentialStore(paths.authPath);

  const { driver, defaultModel, modeLabel, availableModels, fallbackRoot } = await resolveModelSetup(
    flags,
    loadedConfig,
    authStore,
  );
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
      defaultCapabilities: loadedConfig.defaultCapabilities,
      budgetLimit: loadedConfig.budgetLimit,
      workspaceRoot: paths.workspaceRoot,
    });
    identity = boot.identity;
    activeSurfaceId = boot.privateSurface.id;
  } else {
    // Sync active model, roleModels, compaction, and forkMode from config/flags on restart while keeping history & cards!
    identity = store.updateIdentityConfig(identity.id, {
      ...identity.config,
      ...fullIdentityConfig,
    }, loadedConfig.defaultCapabilities);
    const surfaces = store.listSurfaces(identity.id);
    activeSurfaceId = surfaces.find((s) => s.audienceKind === "private")?.id ?? surfaces[0]?.id ?? "private";
  }

  const policy = createPolicyEngine();
  const projector = createProjector(policy);
  const tools = createToolRegistry({ foregroundWriteMode: loadedConfig.foregroundWriteMode });
  const harness = createHarness({
    identityId: identity.id,
    workspaceRoot: paths.workspaceRoot,
    store,
    policy,
    projector,
    tools,
    model: driver,
    runBudgetLimit: loadedConfig.budgetLimit,
    workWorkspaceMode: flags.demo || fallbackRoot ? "virtual_overlay" : loadedConfig.workWorkspaceMode,
    proposalJoinMode: flags.demo || fallbackRoot ? "review" : loadedConfig.proposalJoinMode,
    autoProposeBackground: true,
    autoDistillBackground: loadedConfig.autoDistillBackground,
    autoCompactBackground: loadedConfig.autoCompactBackground,
  });

  const state: CliSessionState = {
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
