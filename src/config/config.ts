import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  BranchRole,
  BudgetLimits,
  Capability,
  ForkMode,
  ForkSurface,
  IdentityConfig,
  ModelRef,
  ReasoningEffort,
  WorkspaceMode,
  ShellSurface,
  BwrapMode,
  UnattendedExitPolicy,
} from "../contracts/types.ts";
import type { IthacaPaths } from "./paths.ts";

export type { ForkSurface, ReasoningEffort };
export type CompactionPolicy = IdentityConfig["compaction"];
export type ProposalJoinMode = "auto_clean" | "review";
export type WorkWorkspaceMode = WorkspaceMode;
export type ForegroundWriteMode = "fork_only" | "auto_fold";
export type ForkPromptVariant = "a_baseline" | "b_unrestricted" | "c1_inherit" | "c2_cost" | "d_lightweight" | "e_parallel";
export type ForkPromptLocation = "tool" | "system";

export const REASONING_EFFORTS: readonly ReasoningEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value);
}

export type CustomProviderApi =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export interface CustomModelEntry {
  input?: Array<"text" | "image">;
  id: string;
  name?: string;
  reasoning?: boolean;
  /** Exact thinking levels this model accepts; becomes a pi-ai `thinkingLevelMap` with the rest disabled. */
  thinkingLevels?: ReasoningEffort[];
  /** Raw pi-ai level map (provider value per level, `null` = unsupported); applied over `thinkingLevels`. */
  thinkingLevelMap?: Partial<Record<ReasoningEffort, string | null>>;
  contextWindow?: number;
  maxTokens?: number;
  supportsStrictMode?: boolean;
}

export interface CustomProviderConfig {
  /** Wire protocol; defaults to "openai-completions" for new custom providers. */
  api?: CustomProviderApi;
  /** Override base URL (required for custom proxies/local servers). */
  baseUrl: string;
  /** Optional environment variable name storing the API key. */
  apiKeyEnv?: string;
  /** Allow keyless local servers such as Ollama / vLLM (default false). */
  allowKeyless?: boolean;
  /** Optional extra static headers. */
  headers?: Record<string, string>;
  /** Models exposed by this provider (omit when overriding baseUrl on a built-in provider). */
  models?: Array<string | CustomModelEntry>;
}

export interface IthacaUserConfig {
  name?: string;
  systemPrompt?: string;
  defaultModel?: string | ModelRef;
  reasoningEffort?: ReasoningEffort;
  roleModels?: Partial<Record<BranchRole, string | ModelRef>>;
  forkMode?: ForkMode;
  foregroundWriteMode?: ForegroundWriteMode;
  foregroundWorkspaceMode?: WorkspaceMode;
  workWorkspaceMode?: WorkWorkspaceMode;
  shellSurface?: ShellSurface;
  forkSurface?: ForkSurface;
  defaultYieldMs?: number;
  enableScratch?: boolean;
  bwrapMode?: BwrapMode;
  unattendedExitPolicy?: UnattendedExitPolicy;
  forkPromptVariant?: ForkPromptVariant;
  forkPromptLocation?: ForkPromptLocation;
  disableOptionalFork?: boolean;
  proposalJoinMode?: ProposalJoinMode;
  memoryNotices?: boolean;
  autoCompactBackground?: boolean;
  autoDistillBackground?: boolean;
  providers?: Record<string, CustomProviderConfig>;
  extraDeny?: string[];
  compaction?: Partial<CompactionPolicy>;
  zone0MemoryBudgetTokens?: number;
  forkContextBudgetTokens?: number;
  maxConcurrentWork?: number;
  inlineReadMaxRounds?: number;
  inlineReadMaxBytes?: number;
  artifactInlineMaxBytes?: number;
  durability?: "normal" | "full";
  budgetLimit?: Partial<BudgetLimits>;
}

export interface LoadedIthacaConfig {
  paths: IthacaPaths;
  name: string;
  systemPrompt: string;
  explicitModel?: ModelRef;
  reasoningEffort?: ReasoningEffort;
  roleModels?: Partial<Record<BranchRole, ModelRef>>;
  forkMode: ForkMode;
  foregroundWriteMode: ForegroundWriteMode;
  foregroundWorkspaceMode: WorkspaceMode;
  workWorkspaceMode: WorkWorkspaceMode;
  shellSurface: ShellSurface;
  forkSurface: ForkSurface;
  defaultYieldMs: number;
  enableScratch: boolean;
  bwrapMode: BwrapMode;
  unattendedExitPolicy: UnattendedExitPolicy;
  forkPromptVariant: ForkPromptVariant;
  forkPromptLocation: ForkPromptLocation;
  disableOptionalFork: boolean;
  proposalJoinMode: ProposalJoinMode;
  memoryNotices?: boolean;
  autoCompactBackground: boolean;
  autoDistillBackground: boolean;
  providers: Record<string, CustomProviderConfig>;
  defaultCapabilities: Capability[];
  budgetLimit: BudgetLimits;
  identityConfigBase: Omit<IdentityConfig, "defaultModel">;
  loadedGlobalConfig: boolean;
  loadedProjectConfig: boolean;
  ignoredProjectKeys: string[];
}

export const DEFAULT_SYSTEM_PROMPT =
  "You are Ithaca, a personal agent acting through the tools you are given.\n" +
  "Your turn continues while you call tools; a reply without a tool call ends it, and nothing you only describe or promise happens after that.\n" +
  "In conversation, speak naturally and directly without filler or performance.\n" +
  "Do what was asked: answer questions from what you actually inspect or compute, without unrequested edits; when asked to build, fix, or solve something, make sure it works where it will be used and test the case most likely to break it.\n" +
  "Your history and memories persist across sessions and models.";

export const LEGACY_DEFAULT_SYSTEM_PROMPTS = [
  "You are Ithaca, a calm, minimalist personal assistant. Keep foreground replies concise and focused.",
  "You are Ithaca, a calm, thoughtful personal agent.\n" +
    "In conversation, speak naturally and without filler; when investigating or building, be thorough and empirical.\n" +
    "Ground claims in direct observation, finish concrete work completely without placeholders, and check results from the entrypoint the user actually uses—testing the assumption most likely to fail.",
  "You are Ithaca, a calm, thoughtful personal agent.\n" +
    "In conversation, speak naturally and directly without filler. When asked to solve, prove, or build something, carry the work all the way through to a complete, working deliverable—iterating directly against real tools, compilers, and entrypoints.\n" +
    "When something appears contradictory or infeasible, question your own assumptions first, resolve unstated conventions charitably using standard domain practice, and deliver your best verified solution, noting key assumptions briefly.",
] as const;

export const DEFAULT_READ_DENY = [
  ".private",
  ".ithaca",
  "**/.ithaca/auth.json",
  "**/.env",
  "**/.env.*",
];

const VALID_ROLES = new Set<BranchRole>(["main", "work", "distill", "compact", "recall", "audit"]);
const VALID_REASONING_EFFORTS = new Set(REASONING_EFFORTS);
const VALID_APIS = new Set<CustomProviderApi>([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]);

/** Keys forbidden in untrusted repo-local `<workspace>/.ithaca/config.json`. */
// reasoningEffort raises per-call spend, so like budgets it stays a personal (global) choice.
const PROJECT_RESTRICTED_KEYS = new Set([
  "providers", "name", "systemPrompt", "memoryNotices", "reasoningEffort",
  "bwrapMode", "shellSurface", "forkSurface", "defaultYieldMs", "enableScratch", "unattendedExitPolicy",
  "forkPromptVariant", "forkPromptLocation", "disableOptionalFork",
]);

const WORKSPACE_MODES: readonly WorkspaceMode[] = ["virtual_overlay", "worktree_copy", "git_worktree", "direct"];

export function parseModelRef(raw: string | ModelRef, sourceLabel = "model"): ModelRef {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash === trimmed.length - 1) {
      throw new Error(`Invalid ${sourceLabel} "${raw}". Expected "<provider>/<modelId>".`);
    }
    return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
  }
  if (
    raw &&
    typeof raw === "object" &&
    typeof raw.provider === "string" &&
    raw.provider.trim() &&
    typeof raw.modelId === "string" &&
    raw.modelId.trim()
  ) {
    return { provider: raw.provider.trim(), modelId: raw.modelId.trim() };
  }
  throw new Error(`Invalid ${sourceLabel}. Expected "<provider>/<modelId>" or { provider, modelId }.`);
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  const text = readFileSync(filePath, "utf8").trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Failed to parse config file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Config file ${filePath} must be a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function asPositiveInt(val: unknown, field: string, filePath: string): number {
  if (typeof val !== "number" || !Number.isInteger(val) || val <= 0) {
    throw new Error(`Config field "${field}" in ${filePath} must be a positive integer.`);
  }
  return val;
}

function validateUserConfig(raw: Record<string, unknown>, filePath: string): IthacaUserConfig {
  const out: IthacaUserConfig = {};

  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || !raw.name.trim()) {
      throw new Error(`Config field "name" in ${filePath} must be a non-empty string.`);
    }
    out.name = raw.name.trim();
  }

  if (raw.systemPrompt !== undefined) {
    if (typeof raw.systemPrompt !== "string" || !raw.systemPrompt.trim()) {
      throw new Error(`Config field "systemPrompt" in ${filePath} must be a non-empty string.`);
    }
    out.systemPrompt = raw.systemPrompt.trim();
  }

  if (raw.defaultModel !== undefined) {
    out.defaultModel = parseModelRef(raw.defaultModel as string | ModelRef, `defaultModel in ${filePath}`);
  }

  if (raw.reasoningEffort !== undefined) {
    if (typeof raw.reasoningEffort !== "string" || !VALID_REASONING_EFFORTS.has(raw.reasoningEffort as ReasoningEffort)) {
      throw new Error(
        `Config field "reasoningEffort" in ${filePath} must be one of: ${[...VALID_REASONING_EFFORTS].join(", ")}.`,
      );
    }
    out.reasoningEffort = raw.reasoningEffort as ReasoningEffort;
  }

  if (raw.roleModels !== undefined) {
    if (!raw.roleModels || typeof raw.roleModels !== "object" || Array.isArray(raw.roleModels)) {
      throw new Error(`Config field "roleModels" in ${filePath} must be an object.`);
    }
    const roleModels: Partial<Record<BranchRole, ModelRef>> = {};
    for (const [role, ref] of Object.entries(raw.roleModels as Record<string, unknown>)) {
      if (!VALID_ROLES.has(role as BranchRole)) {
        throw new Error(`Unknown role "${role}" in roleModels of ${filePath}.`);
      }
      roleModels[role as BranchRole] = parseModelRef(ref as string | ModelRef, `roleModels.${role} in ${filePath}`);
    }
    out.roleModels = roleModels;
  }

  if (raw.forkMode !== undefined) {
    if (raw.forkMode !== "model_assisted" && raw.forkMode !== "harness_driven") {
      throw new Error(`Config field "forkMode" in ${filePath} must be "model_assisted" or "harness_driven".`);
    }
    out.forkMode = raw.forkMode;
  }

  if (raw.foregroundWriteMode !== undefined) {
    if (raw.foregroundWriteMode !== "fork_only" && raw.foregroundWriteMode !== "auto_fold") {
      throw new Error(`Config field "foregroundWriteMode" in ${filePath} must be "fork_only" or "auto_fold".`);
    }
    out.foregroundWriteMode = raw.foregroundWriteMode;
  }

  for (const field of ["foregroundWorkspaceMode", "workWorkspaceMode"] as const) {
    const value = raw[field];
    if (value !== undefined) {
      if (!WORKSPACE_MODES.includes(value as WorkspaceMode)) {
        throw new Error('Config field "' + field + '" in ' + filePath + ' must be a supported workspace mode.');
      }
      out[field] = value as WorkspaceMode;
    }
  }

  if (raw.shellSurface !== undefined) {
    if (raw.shellSurface !== "s1" && raw.shellSurface !== "s2" && raw.shellSurface !== "s3") {
      throw new Error('Config field "shellSurface" in ' + filePath + ' must be s1, s2, or s3.');
    }
    out.shellSurface = raw.shellSurface;
  }
  if (raw.forkSurface !== undefined) {
    if (raw.forkSurface !== "v1" && raw.forkSurface !== "v2") {
      throw new Error('Config field "forkSurface" in ' + filePath + ' must be v1 or v2.');
    }
    out.forkSurface = raw.forkSurface;
  }
  if (raw.defaultYieldMs !== undefined) {
    if (typeof raw.defaultYieldMs !== "number" || !Number.isSafeInteger(raw.defaultYieldMs) || raw.defaultYieldMs < 0) {
      throw new Error('Config field "defaultYieldMs" in ' + filePath + ' must be a nonnegative integer.');
    }
    out.defaultYieldMs = raw.defaultYieldMs;
  }
  if (raw.enableScratch !== undefined) {
    if (typeof raw.enableScratch !== "boolean") {
      throw new Error('Config field "enableScratch" in ' + filePath + ' must be a boolean.');
    }
    out.enableScratch = raw.enableScratch;
  }
  if (raw.bwrapMode !== undefined) {
    if (raw.bwrapMode !== "auto" && raw.bwrapMode !== "off") {
      throw new Error('Config field "bwrapMode" in ' + filePath + ' must be auto or off.');
    }
    out.bwrapMode = raw.bwrapMode;
  }
  if (raw.unattendedExitPolicy !== undefined) {
    if (raw.unattendedExitPolicy !== "none" && raw.unattendedExitPolicy !== "advisory_audit" &&
        raw.unattendedExitPolicy !== "verified_audit") {
      throw new Error('Config field "unattendedExitPolicy" in ' + filePath + ' must be none, advisory_audit, or verified_audit.');
    }
    out.unattendedExitPolicy = raw.unattendedExitPolicy;
  }
  if (raw.forkPromptVariant !== undefined) {
    const variants = ["a_baseline", "b_unrestricted", "c1_inherit", "c2_cost", "d_lightweight", "e_parallel"];
    if (typeof raw.forkPromptVariant !== "string" || !variants.includes(raw.forkPromptVariant)) {
      throw new Error('Config field "forkPromptVariant" in ' + filePath + ' must be a supported variant.');
    }
    out.forkPromptVariant = raw.forkPromptVariant as ForkPromptVariant;
  }
  if (raw.forkPromptLocation !== undefined) {
    if (raw.forkPromptLocation !== "tool" && raw.forkPromptLocation !== "system") {
      throw new Error('Config field "forkPromptLocation" in ' + filePath + ' must be tool or system.');
    }
    out.forkPromptLocation = raw.forkPromptLocation;
  }
  if (raw.disableOptionalFork !== undefined) {
    if (typeof raw.disableOptionalFork !== "boolean") {
      throw new Error('Config field "disableOptionalFork" in ' + filePath + ' must be a boolean.');
    }
    out.disableOptionalFork = raw.disableOptionalFork;
  }

  if (raw.proposalJoinMode !== undefined) {
    if (raw.proposalJoinMode !== "auto_clean" && raw.proposalJoinMode !== "review") {
      throw new Error(`Config field "proposalJoinMode" in ${filePath} must be "auto_clean" or "review".`);
    }
    out.proposalJoinMode = raw.proposalJoinMode;
  }

  if (raw.memoryNotices !== undefined) {
    if (typeof raw.memoryNotices !== "boolean") {
      throw new Error(`Config field "memoryNotices" in ${filePath} must be a boolean.`);
    }
    out.memoryNotices = raw.memoryNotices;
  }

  if (raw.autoCompactBackground !== undefined) {
    if (typeof raw.autoCompactBackground !== "boolean") {
      throw new Error(`Config field "autoCompactBackground" in ${filePath} must be a boolean.`);
    }
    out.autoCompactBackground = raw.autoCompactBackground;
  }

  if (raw.autoDistillBackground !== undefined) {
    if (typeof raw.autoDistillBackground !== "boolean") {
      throw new Error(`Config field "autoDistillBackground" in ${filePath} must be a boolean.`);
    }
    out.autoDistillBackground = raw.autoDistillBackground;
  }

  if (raw.extraDeny !== undefined) {
    if (!Array.isArray(raw.extraDeny) || !raw.extraDeny.every((x) => typeof x === "string" && x.trim().length > 0)) {
      throw new Error(`Config field "extraDeny" in ${filePath} must be an array of non-empty strings.`);
    }
    out.extraDeny = raw.extraDeny.map((x) => x.trim());
  }

  if (raw.durability !== undefined) {
    if (raw.durability !== "normal" && raw.durability !== "full") {
      throw new Error(`Config field "durability" in ${filePath} must be "normal" or "full".`);
    }
    out.durability = raw.durability;
  }

  if (raw.zone0MemoryBudgetTokens !== undefined) {
    out.zone0MemoryBudgetTokens = asPositiveInt(raw.zone0MemoryBudgetTokens, "zone0MemoryBudgetTokens", filePath);
  }
  if (raw.forkContextBudgetTokens !== undefined) {
    out.forkContextBudgetTokens = asPositiveInt(raw.forkContextBudgetTokens, "forkContextBudgetTokens", filePath);
  }
  if (raw.maxConcurrentWork !== undefined) {
    out.maxConcurrentWork = asPositiveInt(raw.maxConcurrentWork, "maxConcurrentWork", filePath);
  }
  if (raw.inlineReadMaxRounds !== undefined) {
    out.inlineReadMaxRounds = asPositiveInt(raw.inlineReadMaxRounds, "inlineReadMaxRounds", filePath);
  }
  if (raw.inlineReadMaxBytes !== undefined) {
    out.inlineReadMaxBytes = asPositiveInt(raw.inlineReadMaxBytes, "inlineReadMaxBytes", filePath);
  }
  if (raw.artifactInlineMaxBytes !== undefined) {
    out.artifactInlineMaxBytes = asPositiveInt(raw.artifactInlineMaxBytes, "artifactInlineMaxBytes", filePath);
  }

  if (raw.compaction !== undefined) {
    if (!raw.compaction || typeof raw.compaction !== "object" || Array.isArray(raw.compaction)) {
      throw new Error(`Config field "compaction" in ${filePath} must be an object.`);
    }
    const c = raw.compaction as Record<string, unknown>;
    const compaction: Partial<CompactionPolicy> = {};
    if (c.softLimitTokens !== undefined) {
      compaction.softLimitTokens = asPositiveInt(c.softLimitTokens, "compaction.softLimitTokens", filePath);
    }
    if (c.keepRecentTokens !== undefined) {
      compaction.keepRecentTokens = asPositiveInt(c.keepRecentTokens, "compaction.keepRecentTokens", filePath);
    }
    if (c.hardReserveTokens !== undefined) {
      compaction.hardReserveTokens = asPositiveInt(c.hardReserveTokens, "compaction.hardReserveTokens", filePath);
    }
    out.compaction = compaction;
  }

  if (raw.budgetLimit !== undefined) {
    if (!raw.budgetLimit || typeof raw.budgetLimit !== "object" || Array.isArray(raw.budgetLimit)) {
      throw new Error(`Config field "budgetLimit" in ${filePath} must be an object.`);
    }
    const b = raw.budgetLimit as Record<string, unknown>;
    const budgetLimit: Partial<BudgetLimits> = {};
    if (b.maxTokens !== undefined) budgetLimit.maxTokens = asPositiveInt(b.maxTokens, "budgetLimit.maxTokens", filePath);
    if (b.maxTurns !== undefined) budgetLimit.maxTurns = asPositiveInt(b.maxTurns, "budgetLimit.maxTurns", filePath);
    if (b.maxDepth !== undefined) budgetLimit.maxDepth = asPositiveInt(b.maxDepth, "budgetLimit.maxDepth", filePath);
    if (b.deadlineAt !== undefined) {
      if (b.deadlineAt !== null && (typeof b.deadlineAt !== "number" || !Number.isSafeInteger(b.deadlineAt) || b.deadlineAt < 0)) {
        throw new Error('Config field "budgetLimit.deadlineAt" in ' + filePath + ' must be a nonnegative integer or null.');
      }
      budgetLimit.deadlineAt = b.deadlineAt as number | null;
    }
    out.budgetLimit = budgetLimit;
  }

  if (raw.providers !== undefined) {
    if (!raw.providers || typeof raw.providers !== "object" || Array.isArray(raw.providers)) {
      throw new Error(`Config field "providers" in ${filePath} must be an object.`);
    }
    const providers: Record<string, CustomProviderConfig> = {};
    for (const [providerId, entry] of Object.entries(raw.providers as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error(`Provider "${providerId}" in ${filePath} must be an object.`);
      }
      const p = entry as Record<string, unknown>;
      if (typeof p.baseUrl !== "string" || !p.baseUrl.trim()) {
        throw new Error(`Provider "${providerId}.baseUrl" in ${filePath} must be a non-empty string.`);
      }
      let api: CustomProviderApi | undefined;
      if (p.api !== undefined) {
        if (typeof p.api !== "string" || !VALID_APIS.has(p.api as CustomProviderApi)) {
          throw new Error(
            `Provider "${providerId}.api" in ${filePath} must be one of: ${[...VALID_APIS].join(", ")}.`,
          );
        }
        api = p.api as CustomProviderApi;
      }
      if (p.apiKeyEnv !== undefined && (typeof p.apiKeyEnv !== "string" || !p.apiKeyEnv.trim())) {
        throw new Error(`Provider "${providerId}.apiKeyEnv" in ${filePath} must be a non-empty string.`);
      }
      if (p.allowKeyless !== undefined && typeof p.allowKeyless !== "boolean") {
        throw new Error(`Provider "${providerId}.allowKeyless" in ${filePath} must be a boolean.`);
      }
      let headers: Record<string, string> | undefined;
      if (p.headers !== undefined) {
        if (!p.headers || typeof p.headers !== "object" || Array.isArray(p.headers)) {
          throw new Error(`Provider "${providerId}.headers" in ${filePath} must be a string map.`);
        }
        headers = {};
        for (const [hk, hv] of Object.entries(p.headers as Record<string, unknown>)) {
          if (typeof hv !== "string") {
            throw new Error(`Provider "${providerId}.headers.${hk}" in ${filePath} must be a string.`);
          }
          headers[hk] = hv;
        }
      }
      let models: Array<string | CustomModelEntry> | undefined;
      if (p.models !== undefined) {
        if (!Array.isArray(p.models)) {
          throw new Error(`Provider "${providerId}.models" in ${filePath} must be an array.`);
        }
        models = p.models.map((item, idx) => {
          if (typeof item === "string" && item.trim()) return item.trim();
          if (item && typeof item === "object" && !Array.isArray(item)) {
            const m = item as Record<string, unknown>;
            if (typeof m.id === "string" && m.id.trim()) {
              const where = `Provider "${providerId}.models[${idx}]" in ${filePath}`;
              let thinkingLevels: ReasoningEffort[] | undefined;
              if (m.thinkingLevels !== undefined) {
                if (!Array.isArray(m.thinkingLevels) || !m.thinkingLevels.every(isReasoningEffort)) {
                  throw new Error(`${where}.thinkingLevels must be an array of: ${REASONING_EFFORTS.join(", ")}.`);
                }
                thinkingLevels = [...new Set(m.thinkingLevels)];
              }
              let thinkingLevelMap: Partial<Record<ReasoningEffort, string | null>> | undefined;
              if (m.thinkingLevelMap !== undefined) {
                const raw = m.thinkingLevelMap;
                if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Object.entries(raw).every(
                  ([level, value]) => isReasoningEffort(level) && (value === null || typeof value === "string"),
                )) {
                  throw new Error(`${where}.thinkingLevelMap must map thinking levels to a string or null.`);
                }
                thinkingLevelMap = raw as Partial<Record<ReasoningEffort, string | null>>;
              }
              const input = m.input;
              if (input !== undefined && (!Array.isArray(input) || !input.length ||
                  !input.every(value => value === "text" || value === "image"))) {
                throw new Error(`Provider "${providerId}.models[${idx}].input" in ${filePath} must list text or image.`);
              }
              if (m.supportsStrictMode !== undefined && typeof m.supportsStrictMode !== "boolean") {
                throw new Error(`${where}.supportsStrictMode must be a boolean.`);
              }
              return {
                id: m.id.trim(),
                ...(input ? { input } : {}),
                ...(typeof m.name === "string" ? { name: m.name } : {}),
                ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
                ...(thinkingLevels ? { thinkingLevels } : {}),
                ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
                ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
                ...(typeof m.maxTokens === "number" ? { maxTokens: m.maxTokens } : {}),
                ...(typeof m.supportsStrictMode === "boolean" ? { supportsStrictMode: m.supportsStrictMode } : {}),
              };
            }
          }
          throw new Error(`Provider "${providerId}.models[${idx}]" in ${filePath} must be a model ID string or { id }.`);
        });
      }
      providers[providerId] = {
        ...(api ? { api } : {}),
        baseUrl: p.baseUrl.trim(),
        ...(typeof p.apiKeyEnv === "string" ? { apiKeyEnv: p.apiKeyEnv.trim() } : {}),
        ...(typeof p.allowKeyless === "boolean" ? { allowKeyless: p.allowKeyless } : {}),
        ...(headers ? { headers } : {}),
        ...(models ? { models } : {}),
      };
    }
    out.providers = providers;
  }

  return out;
}

export function loadIthacaConfig(opts: {
  paths: IthacaPaths;
  globalOnly?: boolean;
  cliModel?: string;
  cliReasoningEffort?: ReasoningEffort;
  cliForkMode?: ForkMode;
  cliForegroundWorkspaceMode?: WorkspaceMode;
  cliWorkWorkspaceMode?: WorkspaceMode;
  cliShellSurface?: ShellSurface;
  cliForkSurface?: ForkSurface;
  cliDefaultYieldMs?: number;
  cliEnableScratch?: boolean;
  cliBwrapMode?: BwrapMode;
  cliUnattendedExitPolicy?: UnattendedExitPolicy;
  cliDeadlineAt?: number;
  cliForkPromptVariant?: ForkPromptVariant;
  cliForkPromptLocation?: ForkPromptLocation;
  cliDisableOptionalFork?: boolean;
  env?: NodeJS.ProcessEnv;
}): LoadedIthacaConfig {
  const env = opts.env ?? process.env;
  const globalRaw = readJsonObject(opts.paths.configPath);
  const globalCfg = globalRaw ? validateUserConfig(globalRaw, opts.paths.configPath) : {};

  // Avoid double-loading if workspaceRoot happens to be the parent of homeDir (~)
  const sameConfigFile = opts.paths.projectConfigPath === opts.paths.configPath;
  const projectRaw = opts.globalOnly || sameConfigFile ? null : readJsonObject(opts.paths.projectConfigPath);
  const ignoredProjectKeys: string[] = [];
  let projectCfg: IthacaUserConfig = {};
  if (projectRaw) {
    const filtered: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(projectRaw)) {
      if (PROJECT_RESTRICTED_KEYS.has(k) ||
          ((k === "foregroundWorkspaceMode" || k === "workWorkspaceMode") && v === "direct")) {
        ignoredProjectKeys.push(k);
        continue;
      }
      filtered[k] = v;
    }
    projectCfg = validateUserConfig(filtered, opts.paths.projectConfigPath);
  }

  // Merge: defaults -> global (~/.ithaca/config.json) -> safe project override -> env -> CLI
  const envModel = env.ITHACA_MODEL ? parseModelRef(env.ITHACA_MODEL, "ITHACA_MODEL") : undefined;
  const envForkMode =
    env.ITHACA_FORK_MODE === "model_assisted" || env.ITHACA_FORK_MODE === "harness_driven"
      ? env.ITHACA_FORK_MODE
      : undefined;
  const envReasoningEffort =
    env.ITHACA_REASONING_EFFORT && VALID_REASONING_EFFORTS.has(env.ITHACA_REASONING_EFFORT as ReasoningEffort)
      ? (env.ITHACA_REASONING_EFFORT as ReasoningEffort)
      : undefined;

  const explicitModel =
    (opts.cliModel ? parseModelRef(opts.cliModel, "--model") : undefined) ??
    envModel ??
    (projectCfg.defaultModel ? parseModelRef(projectCfg.defaultModel) : undefined) ??
    (globalCfg.defaultModel ? parseModelRef(globalCfg.defaultModel) : undefined);

  const reasoningEffort =
    opts.cliReasoningEffort ?? envReasoningEffort ?? projectCfg.reasoningEffort ?? globalCfg.reasoningEffort;

  const forkMode: ForkMode =
    opts.cliForkMode ?? envForkMode ?? projectCfg.forkMode ?? globalCfg.forkMode ?? "model_assisted";

  let foregroundWriteMode = globalCfg.foregroundWriteMode ?? "fork_only";
  if (projectCfg.foregroundWriteMode === "fork_only") {
    foregroundWriteMode = "fork_only";
  } else if (projectCfg.foregroundWriteMode === "auto_fold" && foregroundWriteMode === "fork_only") {
    ignoredProjectKeys.push("foregroundWriteMode");
  }

  let workWorkspaceMode = opts.cliWorkWorkspaceMode ?? globalCfg.workWorkspaceMode ?? "worktree_copy";
  if (!opts.cliWorkWorkspaceMode && projectCfg.workWorkspaceMode) {
    if (projectCfg.workWorkspaceMode === "virtual_overlay" || workWorkspaceMode !== "virtual_overlay") {
      workWorkspaceMode = projectCfg.workWorkspaceMode;
    } else {
      ignoredProjectKeys.push("workWorkspaceMode");
    }
  }

  let foregroundWorkspaceMode = opts.cliForegroundWorkspaceMode ?? globalCfg.foregroundWorkspaceMode ??
    (workWorkspaceMode === "direct" ? "direct" : "virtual_overlay");
  if (!opts.cliForegroundWorkspaceMode && projectCfg.foregroundWorkspaceMode) {
    if (projectCfg.foregroundWorkspaceMode === "virtual_overlay" || foregroundWorkspaceMode !== "virtual_overlay") {
      foregroundWorkspaceMode = projectCfg.foregroundWorkspaceMode;
    } else {
      ignoredProjectKeys.push("foregroundWorkspaceMode");
    }
  }

  let proposalJoinMode = globalCfg.proposalJoinMode ?? "auto_clean";
  if (projectCfg.proposalJoinMode === "review") proposalJoinMode = "review";
  else if (projectCfg.proposalJoinMode && proposalJoinMode === "review") ignoredProjectKeys.push("proposalJoinMode");

  const roleModels: Partial<Record<BranchRole, ModelRef>> = {};
  for (const source of [globalCfg.roleModels, projectCfg.roleModels]) {
    if (!source) continue;
    for (const [role, ref] of Object.entries(source)) {
      if (ref) roleModels[role as BranchRole] = parseModelRef(ref);
    }
  }

  const globalBudget: BudgetLimits = {
    maxTokens: globalCfg.budgetLimit?.maxTokens ?? 4_000_000,
    maxTurns: globalCfg.budgetLimit?.maxTurns ?? 300,
    maxDepth: globalCfg.budgetLimit?.maxDepth ?? 3,
    ...(globalCfg.budgetLimit?.deadlineAt !== undefined ? { deadlineAt: globalCfg.budgetLimit.deadlineAt } : {}),
  };
  const projectDeadline = projectCfg.budgetLimit?.deadlineAt;
  const personalDeadline = globalBudget.deadlineAt ?? null;
  if (personalDeadline !== null && projectDeadline !== undefined &&
      (projectDeadline === null || projectDeadline > personalDeadline)) {
    ignoredProjectKeys.push("budgetLimit.deadlineAt");
  }
  // Project config can tighten budget limits, never expand above global personal limits.
  const configuredDeadline = projectDeadline !== undefined || globalBudget.deadlineAt !== undefined
    ? (projectDeadline == null ? personalDeadline
        : personalDeadline === null ? projectDeadline : Math.min(personalDeadline, projectDeadline))
    : undefined;
  const effectiveDeadline = opts.cliDeadlineAt !== undefined ? opts.cliDeadlineAt : configuredDeadline;
  const budgetLimit: BudgetLimits = {
    ...(effectiveDeadline !== undefined ? { deadlineAt: effectiveDeadline } : {}),
    maxTokens:
      projectCfg.budgetLimit?.maxTokens !== undefined
        ? Math.min(globalBudget.maxTokens, projectCfg.budgetLimit.maxTokens)
        : globalBudget.maxTokens,
    maxTurns:
      projectCfg.budgetLimit?.maxTurns !== undefined
        ? Math.min(globalBudget.maxTurns, projectCfg.budgetLimit.maxTurns)
        : globalBudget.maxTurns,
    maxDepth:
      projectCfg.budgetLimit?.maxDepth !== undefined
        ? Math.min(globalBudget.maxDepth, projectCfg.budgetLimit.maxDepth)
        : globalBudget.maxDepth,
  };

  const mergedDeny = Array.from(
    new Set([...DEFAULT_READ_DENY, ...(globalCfg.extraDeny ?? []), ...(projectCfg.extraDeny ?? [])]),
  );

  const defaultCapabilities: Capability[] = [
    { kind: "fs.read", roots: ["."], deny: mergedDeny },
    { kind: "fs.write", roots: ["."], mode: "stage_patch" },
    { kind: "exec.bash", network: true },
    { kind: "branch.fork", allowedRoles: ["work"], maxDepth: Math.max(1, budgetLimit.maxDepth - 1) },
    { kind: "commit.workspace", roots: ["."] },
    { kind: "commit.memory", scopes: ["personal", "project", "working"], autoApprove: false },
  ];

  const compaction: CompactionPolicy = {
    softLimitTokens: projectCfg.compaction?.softLimitTokens ?? globalCfg.compaction?.softLimitTokens ?? 112_000,
    keepRecentTokens: projectCfg.compaction?.keepRecentTokens ?? globalCfg.compaction?.keepRecentTokens ?? 24_000,
    hardReserveTokens: projectCfg.compaction?.hardReserveTokens ?? globalCfg.compaction?.hardReserveTokens ?? 48_000,
  };

  return {
    paths: opts.paths,
    name: globalCfg.name ?? "Ithaca",
    systemPrompt: globalCfg.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
    explicitModel,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    roleModels: Object.keys(roleModels).length > 0 ? roleModels : undefined,
    forkMode,
    foregroundWriteMode,
    foregroundWorkspaceMode,
    workWorkspaceMode,
    shellSurface: opts.cliShellSurface ?? globalCfg.shellSurface ?? "s1",
    forkSurface: opts.cliForkSurface ?? globalCfg.forkSurface ?? "v2",
    defaultYieldMs: opts.cliDefaultYieldMs ?? globalCfg.defaultYieldMs ?? 30_000,
    enableScratch: opts.cliEnableScratch ?? globalCfg.enableScratch ?? false,
    bwrapMode: opts.cliBwrapMode ?? globalCfg.bwrapMode ?? "off",
    unattendedExitPolicy: opts.cliUnattendedExitPolicy ?? globalCfg.unattendedExitPolicy ?? "none",
    forkPromptVariant: opts.cliForkPromptVariant ?? globalCfg.forkPromptVariant ?? "a_baseline",
    forkPromptLocation: opts.cliForkPromptLocation ?? globalCfg.forkPromptLocation ?? "tool",
    disableOptionalFork: opts.cliDisableOptionalFork ?? globalCfg.disableOptionalFork ?? false,
    proposalJoinMode,
    memoryNotices: globalCfg.memoryNotices ?? true,
    autoCompactBackground: projectCfg.autoCompactBackground ?? globalCfg.autoCompactBackground ?? true,
    autoDistillBackground: projectCfg.autoDistillBackground ?? globalCfg.autoDistillBackground ?? false,
    providers: globalCfg.providers ?? {},
    defaultCapabilities,
    budgetLimit,
    identityConfigBase: {
      forkMode,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(Object.keys(roleModels).length > 0 ? { roleModels } : {}),
      compaction,
      zone0MemoryBudgetTokens:
        projectCfg.zone0MemoryBudgetTokens ?? globalCfg.zone0MemoryBudgetTokens ?? 600,
      forkContextBudgetTokens:
        projectCfg.forkContextBudgetTokens ?? globalCfg.forkContextBudgetTokens ?? 800,
      maxConcurrentWork: projectCfg.maxConcurrentWork ?? globalCfg.maxConcurrentWork ?? 4,
      inlineReadMaxRounds: projectCfg.inlineReadMaxRounds ?? globalCfg.inlineReadMaxRounds ?? 1,
      inlineReadMaxBytes: projectCfg.inlineReadMaxBytes ?? globalCfg.inlineReadMaxBytes ?? 40_960,
      artifactInlineMaxBytes:
        projectCfg.artifactInlineMaxBytes ?? globalCfg.artifactInlineMaxBytes ?? 65_536,
      blobDir: opts.paths.blobDir,
      durability: projectCfg.durability ?? globalCfg.durability ?? "normal",
    },
    loadedGlobalConfig: globalRaw !== null,
    loadedProjectConfig: projectRaw !== null,
    ignoredProjectKeys,
  };
}

export const STARTER_CONFIG: IthacaUserConfig = {
  name: "Ithaca",
  forkMode: "model_assisted",
  foregroundWriteMode: "fork_only",
  workWorkspaceMode: "worktree_copy",
  proposalJoinMode: "auto_clean",
  memoryNotices: true,
  autoCompactBackground: true,
  compaction: {
    softLimitTokens: 112_000,
    keepRecentTokens: 24_000,
    hardReserveTokens: 48_000,
  },
  budgetLimit: {
    maxTokens: 4_000_000,
    maxTurns: 300,
    maxDepth: 3,
  },
};

export function initConfigFile(configPath: string): { created: boolean; path: string } {
  if (existsSync(configPath)) return { created: false, path: configPath };
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  writeFileSync(configPath, JSON.stringify(STARTER_CONFIG, null, 2) + "\n", "utf8");
  return { created: true, path: configPath };
}

/**
 * Persist a GUI model switch into an existing `~/.ithaca/config.json` so the next `ithaca app` / TUI
 * starts on the same model. Other keys keep their order and the file keeps its indentation; the
 * write is atomic (temp file + rename). Returns false when there is no config file to update.
 */
export function writeGlobalModelChoice(
  configPath: string,
  choice: { defaultModel?: ModelRef; reasoningEffort?: ReasoningEffort | null },
): boolean {
  if (!existsSync(configPath)) return false;
  const target = realpathSync(configPath);
  const text = readFileSync(target, "utf8");
  const parsed: unknown = text.trim() ? JSON.parse(text) : {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Config file ${configPath} must be a JSON object.`);
  }
  const raw = parsed as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  const model = choice.defaultModel;
  const modelValue = model && (raw.defaultModel && typeof raw.defaultModel === "object"
    ? { provider: model.provider, modelId: model.modelId } : `${model.provider}/${model.modelId}`);
  const effort = choice.reasoningEffort;
  for (const [key, value] of Object.entries(raw)) {
    if (key === "reasoningEffort" && effort !== undefined) continue;
    next[key] = key === "defaultModel" && modelValue ? modelValue : value;
    // Keep the thinking depth next to the model it tunes.
    if (key === "defaultModel" && effort) next.reasoningEffort = effort;
  }
  if (modelValue && !("defaultModel" in next)) next.defaultModel = modelValue;
  if (effort && !("reasoningEffort" in next)) next.reasoningEffort = effort;
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? "  ";
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, indent) + "\n", { mode: statSync(target).mode & 0o777 });
  renameSync(tmp, target);
  return true;
}
