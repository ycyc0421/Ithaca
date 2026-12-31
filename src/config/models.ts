import {
  createProvider,
  clampThinkingLevel,
  envApiKeyAuth,
  getSupportedThinkingLevels,
  mergeHeaders,
  type Api,
  type CredentialStore,
  type Model,
  type MutableModels,
  type Provider,
  type ProviderAuth,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { AvailableModelInfo, ModelRef, ReasoningEffort } from "../contracts/types.ts";
import { REASONING_EFFORTS, type CustomModelEntry, type CustomProviderApi, type CustomProviderConfig } from "./config.ts";

/**
 * `thinkingLevels: ["low", "medium", "high", "xhigh"]` enables exactly those levels: listed ones map
 * to their own name (pi-ai only offers xhigh/max when mapped), the rest to `null` (hidden).
 */
export function thinkingLevelMapFor(entry: CustomModelEntry): Partial<Record<ReasoningEffort, string | null>> | undefined {
  if (!entry.thinkingLevels && !entry.thinkingLevelMap) return undefined;
  const map: Partial<Record<ReasoningEffort, string | null>> = {};
  if (entry.thinkingLevels) {
    for (const level of REASONING_EFFORTS) map[level] = entry.thinkingLevels.includes(level) ? level : null;
  }
  return { ...map, ...entry.thinkingLevelMap };
}

/** What the GUI may offer for a model: its name and the exact pi-ai thinking levels it supports. */
export function describeModel(model: Model<Api>): AvailableModelInfo {
  return {
    provider: model.provider,
    modelId: model.id,
    ...(model.name && model.name !== model.id ? { name: model.name } : {}),
    reasoning: Boolean(model.reasoning),
    thinkingLevels: getSupportedThinkingLevels(model),
  };
}

/** A model the driver cannot describe (demo, injected test drivers): no thinking controls. */
export function plainModelInfo(ref: ModelRef): AvailableModelInfo {
  return { provider: ref.provider, modelId: ref.modelId, reasoning: false, thinkingLevels: [] };
}

/**
 * pi-ai `clampThinkingLevel` over a described model: `levels` is exactly what
 * `getSupportedThinkingLevels` returned, so an equivalent level map reproduces the same choice.
 */
export function clampToLevels(levels: readonly ReasoningEffort[], effort: ReasoningEffort): ReasoningEffort {
  const thinkingLevelMap = Object.fromEntries(REASONING_EFFORTS.map((level) => [level, levels.includes(level) ? level : null]));
  return clampThinkingLevel({ reasoning: true, thinkingLevelMap } as unknown as Model<Api>, effort);
}

function apiStreamsFor(api: CustomProviderApi): ProviderStreams {
  switch (api) {
    case "openai-completions":
      return openAICompletionsApi();
    case "openai-responses":
      return openAIResponsesApi();
    case "anthropic-messages":
      return anthropicMessagesApi();
    case "google-generative-ai":
      return googleGenerativeAIApi();
  }
}

function buildProviderAuth(providerId: string, cfg: CustomProviderConfig): ProviderAuth {
  if (cfg.allowKeyless) {
    return {
      apiKey: {
        name: `${providerId} (local / keyless)`,
        async check({ credential }) {
          return {
            type: "api_key",
            source: credential?.key ? "auth.json" : cfg.apiKeyEnv ? `env:${cfg.apiKeyEnv}` : "keyless",
          };
        },
        async resolve({ ctx, credential }) {
          const envKey = cfg.apiKeyEnv ? await ctx.env(cfg.apiKeyEnv) : undefined;
          const apiKey = credential?.key ?? envKey ?? "no-key";
          return {
            auth: { apiKey },
            source: credential?.key ? "auth.json" : envKey ? cfg.apiKeyEnv : "keyless",
          };
        },
      },
    };
  }
  const envVars = cfg.apiKeyEnv ? [cfg.apiKeyEnv] : [];
  return {
    apiKey: envApiKeyAuth(`${providerId} API key`, envVars),
  };
}

function toModel(
  providerId: string,
  api: CustomProviderApi,
  baseUrl: string,
  headers: Record<string, string> | undefined,
  entry: string | CustomModelEntry,
  defaultReasoning = false,
): Model<Api> {
  const obj: CustomModelEntry = typeof entry === "string" ? { id: entry } : entry;
  const reasoning = obj.reasoning ?? (obj.thinkingLevels?.some(level => level !== "off") ?? defaultReasoning);
  const thinkingLevelMap = thinkingLevelMapFor(obj) ??
    (defaultReasoning && obj.reasoning === undefined ? { xhigh: "xhigh", max: "max" } : undefined);
  const supportsStrictMode = api === "openai-responses" ? (obj.supportsStrictMode ?? true) : obj.supportsStrictMode;
  const compat = supportsStrictMode === undefined
    ? undefined
    : api === "anthropic-messages"
      ? { supportsStrictTools: supportsStrictMode }
      : { supportsStrictMode };
  return {
    id: obj.id,
    name: obj.name ?? obj.id,
    api,
    provider: providerId,
    baseUrl,
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: obj.input ?? ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: obj.contextWindow ?? (reasoning ? 272_000 : 128_000),
    maxTokens: obj.maxTokens ?? (reasoning ? 32_768 : 16_384),
    ...(headers ? { headers } : {}),
    ...(compat ? { compat } : {}),
  };
}

function wrapBuiltinProvider(base: Provider, cfg: CustomProviderConfig): Provider {
  const mergedHeaders = mergeHeaders(base.headers, cfg.headers);
  const rewriteModel = <T extends { baseUrl?: string; headers?: Record<string, string> }>(m: T): T => ({
    ...m,
    baseUrl: cfg.baseUrl,
    ...(mergedHeaders ? { headers: mergeHeaders(m.headers, mergedHeaders) } : {}),
  });

  return {
    ...base,
    baseUrl: cfg.baseUrl,
    headers: mergedHeaders,
    getModels: () => base.getModels().map(rewriteModel),
    ...(base.getAllModels ? { getAllModels: () => base.getAllModels!().map(rewriteModel) } : {}),
  };
}

export function buildConfiguredModels(opts: {
  credentials: CredentialStore;
  providers?: Record<string, CustomProviderConfig>;
  defaultReasoning?: boolean;
}): MutableModels {
  const models = builtinModels({ credentials: opts.credentials });
  if (!opts.providers) return models;

  for (const [providerId, cfg] of Object.entries(opts.providers)) {
    const existing = models.getProvider(providerId);
    if (existing && (!cfg.models || cfg.models.length === 0)) {
      models.setProvider(wrapBuiltinProvider(existing, cfg));
      continue;
    }

    const api: CustomProviderApi = cfg.api ?? "openai-completions";
    const modelEntries = (cfg.models ?? []).map((entry) =>
      toModel(providerId, api, cfg.baseUrl, cfg.headers, entry, opts.defaultReasoning ?? false),
    );
    const provider = createProvider({
      id: providerId,
      name: providerId,
      baseUrl: cfg.baseUrl,
      headers: cfg.headers,
      auth: existing && !cfg.allowKeyless && !cfg.apiKeyEnv ? existing.auth : buildProviderAuth(providerId, cfg),
      models: modelEntries,
      api: apiStreamsFor(api),
    });
    models.setProvider(provider);
  }

  return models;
}
