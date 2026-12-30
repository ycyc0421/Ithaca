import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelDriver } from "../contracts/interfaces.ts";
import type { AvailableModelInfo, ModelRef } from "../contracts/types.ts";
import {
  buildConfiguredModels, describeModel, plainModelInfo, type FileCredentialStore, type LoadedIthacaConfig,
} from "../config/index.ts";
import { PiAiModelDriver } from "../model/index.ts";
import { createDemoModelDriver } from "./demo-model.ts";

/** The first switchable model as a bare ref (capability metadata never lands in identity config). */
export function firstModelRef(models: AvailableModelInfo[]): ModelRef | undefined {
  const first = models[0];
  return first ? { provider: first.provider, modelId: first.modelId } : undefined;
}

export async function resolveModelSetup(
  flags: { demo: boolean; daemon?: boolean; model?: string; task?: string; taskFile?: string },
  loadedConfig: LoadedIthacaConfig,
  authStore: FileCredentialStore,
): Promise<{
  driver: ModelDriver;
  defaultModel: ModelRef;
  modeLabel: string;
  fallbackRoot?: string;
  availableModels: AvailableModelInfo[];
} | null> {
  if (flags.demo) {
    return {
      driver: createDemoModelDriver(flags.daemon ? null : loadedConfig.paths.workspaceRoot),
      defaultModel: { provider: "demo", modelId: "scripted-walkthrough" },
      modeLabel: "DEMO (offline scripted)",
      availableModels: [plainModelInfo({ provider: "demo", modelId: "scripted-walkthrough" })],
    };
  }

  const models = buildConfiguredModels({
    credentials: authStore,
    providers: loadedConfig.providers,
    defaultReasoning: Boolean(loadedConfig.reasoningEffort && loadedConfig.reasoningEffort !== "off"),
  });

  const configured: AvailableModelInfo[] = [];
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
    // Every model the user listed in config.json; built-in catalogs stay a short sample.
    const listed = loadedConfig.providers[providerId]?.models?.length ? providerModels : providerModels.slice(0, 6);
    for (const m of listed) configured.push(describeModel(m));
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
        const first = configured[0];
        defaultModel = first ? { provider: first.provider, modelId: first.modelId } : null;
      }
    }
  } else if (configured.length > 0) {
    const first = configured[0]!;
    defaultModel = { provider: first.provider, modelId: first.modelId };
  }

  if (!defaultModel) {
    if (flags.task || flags.taskFile || flags.daemon) return null;
    const fallbackRoot = mkdtempSync(join(tmpdir(), "ithaca-demo-"));
    process.once("exit", () => rmSync(fallbackRoot, { recursive: true, force: true }));
    return {
      fallbackRoot,
      driver: createDemoModelDriver(fallbackRoot),
      defaultModel: { provider: "demo", modelId: "scripted-walkthrough" },
      modeLabel: `DEMO (no API key detected; run /auth set <provider> <key>, edit ${loadedConfig.paths.configPath}, or export API key env)`,
      availableModels: [plainModelInfo({ provider: "demo", modelId: "scripted-walkthrough" })],
    };
  }

  const active = defaultModel;
  if (!configured.some((m) => m.provider === active.provider && m.modelId === active.modelId)) {
    const known = models.getModel(active.provider, active.modelId);
    configured.unshift(known ? describeModel(known) : plainModelInfo(active));
  }

  return {
    driver: new PiAiModelDriver(models, loadedConfig.reasoningEffort),
    defaultModel,
    modeLabel: `LIVE (${defaultModel.provider}/${defaultModel.modelId})`,
    availableModels: configured,
  };
}
