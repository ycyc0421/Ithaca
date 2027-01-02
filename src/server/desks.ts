import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  clampToLevels, expandTilde, loadIthacaConfig, resolveIthacaPaths, writeGlobalModelChoice, type LoadedIthacaConfig,
} from "../config/index.ts";
import {
  IthacaError, PolicyDeniedError, RequestConflictError, type IthacaStore, type ModelDriver,
} from "../contracts/interfaces.ts";
import type {
  AvailableModelInfo, BranchRecord, JoinRequest, ModelRef, ProposalRecord, ReasoningEffort, SurfaceRecord,
} from "../contracts/types.ts";
import { createHarness, type DefaultIthacaHarness, type HarnessEvent, type HarnessHooks } from "../harness/index.ts";
import {
  branchSecrecy, canonicalAudienceId, createPolicyEngine, hasRevokedCardPath, matchesAudience, sharesInbox,
} from "../policy/index.ts";
import { isPathRevoked } from "../policy/capabilities.ts";
import { createProjector } from "../projector/index.ts";
import { createToolRegistry } from "../tools/index.ts";
import {
  cacheHitPct, deskTitle, inspectProjection, timeline, type DeskProposal, type DeskSummary, type WorkJobSummary,
} from "./views.ts";

export interface DeskOptions {
  store: IthacaStore;
  global: LoadedIthacaConfig;
  model: ModelDriver;
  defaultModel: ModelRef;
  availableModels: AvailableModelInfo[];
  demo: boolean;
  hooks?: HarnessHooks;
}

export interface ModelChoice {
  provider?: string;
  modelId?: string;
  /** `null` clears back to the provider default; `undefined` leaves it alone. */
  reasoningEffort?: ReasoningEffort | null;
}

const sameModel = (a: ModelRef) => (b: ModelRef) => a.provider === b.provider && a.modelId === b.modelId;

interface NewDesk {
  title?: string;
  workspaceRoot?: string | null;
  surfaceId?: string;
  audienceKind?: SurfaceRecord["audienceKind"];
  reuseExistingForWorkspace?: boolean;
}

type DeskEvent = HarnessEvent | { type: "desk_updated" };
type Listener = (event: DeskEvent & { surfaceId: string } | { type: string; originDeskId: string; autoJoin?: boolean }) => void;

export function directory(path: string) {
  const expanded = expandTilde(path);
  if (!isAbsolute(expanded)) throw new IthacaError("INVALID_PATH", "Choose an absolute directory path");
  try {
    const root = realpathSync(expanded);
    if (statSync(root).isDirectory()) return root;
  } catch {
    // Directory lookup can fail for missing or inaccessible paths.
  }
  throw new IthacaError("INVALID_PATH", "Choose an accessible directory");
}

export class DeskService {
  readonly identityId = "id_self";
  readonly defaultDeskId: string;
  readonly store: IthacaStore;
  private readonly options: DeskOptions;
  private readonly policy = createPolicyEngine();
  private readonly harnesses = new Map<string, DefaultIthacaHarness>();
  private readonly listeners = new Map<Listener, SurfaceRecord>();
  private readonly pending = new Set<Promise<void>>();
  /** Set once the GUI switches models; later harnesses follow it over startup config. */
  private modelChosen = false;
  private reasoningChoice: { value: ReasoningEffort | undefined } | null = null;

  constructor(options: DeskOptions) {
    this.options = { ...options, availableModels: [...options.availableModels] };
    const { store, global, defaultModel } = options;
    this.store = store;
    const id = this.identityId;
    // config.json owns the thinking depth when it exists; otherwise keep the last GUI choice.
    const persisted = global.loadedGlobalConfig ? undefined : store.getIdentity(id)?.config.reasoningEffort;
    const config = { ...global.identityConfigBase, defaultModel, ...(persisted ? { reasoningEffort: persisted } : {}) };
    if (store.getIdentity(id)) {
      store.updateIdentityConfig(id, config, global.defaultCapabilities, global);
    } else {
      store.bootstrapIdentity({
        id, config, name: global.name, systemPrompt: global.systemPrompt, workspaceRoot: null,
        defaultCapabilities: global.defaultCapabilities, budgetLimit: global.budgetLimit,
      });
    }
    const study = store.listSurfaces(id).find(desk => desk.audienceKind === "private" && !desk.workspaceRoot);
    if (study) {
      this.defaultDeskId = study.id;
      if (!study.title) store.updateSurfaceMeta(study.id, { title: "书房" });
    } else {
      const surfaceId = store.getSurface("private:study") ? undefined : "private:study";
      this.defaultDeskId = this.create({ surfaceId, title: "书房" }).id;
    }
    this.harness(this.surface(this.defaultDeskId)).recover();
  }

  surface(id: string) {
    const surface = this.store.getSurface(id);
    if (surface?.identityId !== this.identityId) throw new IthacaError("NOT_FOUND", "Desk not found");
    return surface;
  }

  foreground(surface: SurfaceRecord) {
    const branch = surface.foregroundBranchId && this.store.getBranch(surface.foregroundBranchId);
    if (!branch || branch.surfaceId !== surface.id || branch.identityId !== this.identityId) {
      throw new RequestConflictError("Missing foreground branch");
    }
    return branch;
  }

  private config(root: string | null) {
    const { global } = this.options;
    if (!root) return global;
    const paths = resolveIthacaPaths({ homeOverride: global.paths.homeDir, workspaceRoot: root });
    try {
      return loadIthacaConfig({ paths });
    } catch {
      throw new IthacaError("INVALID_REQUEST", "Cannot load workspace .ithaca/config.json");
    }
  }

  harness(surface: SurfaceRecord): DefaultIthacaHarness {
    const existing = this.harnesses.get(surface.id);
    if (existing) return existing;
    const { demo, model, defaultModel, hooks } = this.options;
    const config = this.config(surface.workspaceRoot);
    const harness = createHarness({
      store: this.store, identityId: this.identityId, workspaceRoot: surface.workspaceRoot,
      policy: this.policy, projector: createProjector(this.policy), model, hooks,
      tools: createToolRegistry({
        foregroundWriteMode: config.foregroundWriteMode,
        workWorkspaceMode: demo ? "virtual_overlay" : config.workWorkspaceMode,
        shellSurface: config.shellSurface,
        forkSurface: config.forkSurface,
        proposalJoinMode: demo ? "review" : config.proposalJoinMode,
        defaultYieldMs: config.defaultYieldMs,
        enableScratch: config.enableScratch,
        forkPromptVariant: config.forkPromptVariant,
        forkPromptLocation: config.forkPromptLocation,
        disableOptionalFork: config.disableOptionalFork,
      }),
      deskConfig: {
        ...config.identityConfigBase,
        defaultModel: demo || this.modelChosen ? defaultModel : config.explicitModel ?? defaultModel,
        ...(this.reasoningChoice && { reasoningEffort: this.reasoningChoice.value }),
      },
      deskCapabilities: config.defaultCapabilities, runBudgetLimit: config.budgetLimit,
      capabilitiesForWorkspace: root => this.config(root).defaultCapabilities,
      autoProposeBackground: true, autoDistillBackground: config.autoDistillBackground,
      autoCompactBackground: config.autoCompactBackground,
      workWorkspaceMode: demo ? "virtual_overlay" : config.workWorkspaceMode,
      shellSurface: config.shellSurface,
      forkSurface: config.forkSurface,
      defaultYieldMs: config.defaultYieldMs,
      enableScratch: config.enableScratch,
      bwrapMode: config.bwrapMode,
      unattendedExitPolicy: config.unattendedExitPolicy,
      forkPromptVariant: config.forkPromptVariant,
      forkPromptLocation: config.forkPromptLocation,
      proposalJoinMode: demo ? "review" : config.proposalJoinMode,
    });
    harness.onEvent(event => this.publish(surface, event));
    this.harnesses.set(surface.id, harness);
    return harness;
  }

  subscribe(surface: SurfaceRecord, listener: Listener) {
    this.listeners.set(listener, surface);
    return () => this.listeners.delete(listener);
  }

  private canFlow(surface: SurfaceRecord, scopes: string[]) {
    return this.policy.canFlow(scopes, surface.allowedScopes, this.store.getIdentity(this.identityId)!.revokedScopes);
  }

  private publish(origin: SurfaceRecord, event: DeskEvent) {
    if (!this.listeners.size) return;
    if ("surfaceId" in event && event.surfaceId !== origin.id) return;
    if ("proposalId" in event) {
      const proposal = this.store.getProposal(event.proposalId);
      if (!proposal || proposal.surfaceId !== origin.id || !this.visibleProposal(origin, proposal)) return;
    }
    if ("branchId" in event) {
      const branch = this.store.getBranch(event.branchId);
      if (!branch || branch.surfaceId !== origin.id || !this.canFlow(origin, branchSecrecy(branch))) return;
    }
    const card = event.type === "memory_updated" ? this.store.getMemoryCard(event.cardId) : null;
    if (event.type === "memory_updated") {
      const { revokedScopes } = this.store.getIdentity(this.identityId)!;
      if (!card || card.identityId !== this.identityId || !matchesAudience(card.audienceId, origin) ||
          !this.policy.canFlow(card.secrecy, origin.allowedScopes, revokedScopes) || hasRevokedCardPath(card, revokedScopes)) return;
    }
    if (!this.canFlow(origin, origin.allowedScopes)) return;
    const notifyInbox = event.type.startsWith("proposal_") || event.type === "receipt_applied" ||
      event.type === "memory_updated" || event.type === "desk_updated";
    for (const [listener, target] of this.listeners) {
      if (target.id === origin.id) listener({ ...event, surfaceId: origin.id });
      else if (notifyInbox && sharesInbox(target, origin) && this.canFlow(target, origin.allowedScopes) &&
          (!card || this.canFlow(target, card.secrecy))) {
        listener({ type: event.type, originDeskId: origin.id,
          ...(event.type === "proposal_created" && { autoJoin: event.autoJoin }) });
      }
    }
  }

  bootstrap() {
    const { id, name, config, policyVersion, revokedScopes } = this.store.getIdentity(this.identityId)!;
    const { defaultModel, forkMode } = config;
    const proposalJoinMode = this.harness(this.surface(this.defaultDeskId)).getProposalJoinMode();
    return {
      identity: {
        id, name, defaultModel, reasoningEffort: config.reasoningEffort ?? null, forkMode, proposalJoinMode,
        policyVersion, revokedScopes,
      },
      desks: this.list(), defaultDeskId: this.defaultDeskId, availableModels: this.options.availableModels,
    };
  }

  private modelInfo(ref: ModelRef): AvailableModelInfo | null {
    return this.options.availableModels.find(sameModel(ref)) ?? this.options.model.describeModel?.(ref) ?? null;
  }

  /**
   * Switch the Study's model and/or thinking depth for every desk. Thinking levels are validated
   * against the model's configured pi-ai capability, never a fixed list.
   */
  setModel(choice: ModelChoice) {
    const { config } = this.store.getIdentity(this.identityId)!;
    const current = config.defaultModel;
    const target: ModelRef = { provider: choice.provider ?? current.provider, modelId: choice.modelId ?? current.modelId };
    const changed = !sameModel(current)(target);
    let info = this.modelInfo(target);
    if (!info) {
      if (!this.options.demo) throw new IthacaError("INVALID_REQUEST", `Model not configured: ${target.provider}/${target.modelId}`);
      info = { ...target, reasoning: false, thinkingLevels: [] };
    }
    const levels = info.thinkingLevels;
    let effort: ReasoningEffort | undefined = config.reasoningEffort;
    if (choice.reasoningEffort === null) {
      effort = undefined;
    } else if (choice.reasoningEffort !== undefined) {
      if (!levels.includes(choice.reasoningEffort) && !(choice.reasoningEffort === "off" && levels.length <= 1)) {
        throw new IthacaError("INVALID_REQUEST",
          `${target.provider}/${target.modelId} does not support thinking level "${choice.reasoningEffort}"`);
      }
      effort = choice.reasoningEffort;
    } else if (changed && effort && !levels.includes(effort)) {
      // The new model cannot think at the old depth: take pi-ai's nearest level, or the default.
      effort = levels.length > 1 ? clampToLevels(levels, effort) : undefined;
    }
    if (!this.options.availableModels.some(sameModel(target))) this.options.availableModels.push(info);
    const previousEffort = config.reasoningEffort;
    this.options.defaultModel = target;
    this.modelChosen = true;
    this.reasoningChoice = { value: effort };
    const change = { defaultModel: target, reasoningEffort: effort };
    const harnesses = [...this.harnesses.values()];
    if (harnesses.length) for (const harness of harnesses) harness.updateModelConfig(change);
    else {
      const next = { ...config, defaultModel: target, reasoningEffort: effort };
      if (effort === undefined) delete next.reasoningEffort;
      this.store.updateIdentityConfig(this.identityId, next);
    }
    if (!this.options.demo) {
      writeGlobalModelChoice(this.options.global.paths.configPath, {
        ...(changed && { defaultModel: target }),
        ...(effort !== previousEffort && { reasoningEffort: effort ?? null }),
      });
    }
    // Model choice carries no desk content: tell every open page once so its picker follows.
    for (const [listener, target] of this.listeners) listener({ type: "desk_updated", surfaceId: target.id });
    return { defaultModel: target, reasoningEffort: effort ?? null, availableModels: this.options.availableModels };
  }

  list() {
    return this.store.listSurfaces(this.identityId).map(surface => this.summary(surface));
  }

  create(input: NewDesk) {
    const workspaceRoot = input.workspaceRoot == null ? null : directory(input.workspaceRoot);
    const audienceKind = input.audienceKind ?? "private";
    const config = this.config(workspaceRoot);
    if (workspaceRoot && input.reuseExistingForWorkspace !== false) {
      const existing = this.store.listSurfaces(this.identityId).find(
        surface => surface.audienceKind === audienceKind && surface.workspaceRoot === workspaceRoot &&
          (input.surfaceId ? surface.id === input.surfaceId : audienceKind !== "group"),
      );
      if (existing) return this.summary(existing);
    }
    const suffix = randomBytes(4).toString("hex");
    const id = input.surfaceId ?? (audienceKind === "private" ? "private:desk_" + suffix : audienceKind + ":" + suffix);
    if (!(id === audienceKind || id.startsWith(audienceKind + ":")) ||
        !/^(private|group|shared_screen)(:[\p{L}\p{N}_.-]+)?$/u.test(id) || id === "group") {
      throw new IthacaError("INVALID_DESK", "Desk ID must match its audience");
    }
    if (this.store.getSurface(id)) throw new RequestConflictError("Desk ID already exists");
    const { surface } = this.store.createSurface({
      id, title: input.title, workspaceRoot, audienceKind, identityId: this.identityId,
      allowedScopes: ["public", canonicalAudienceId({ id, audienceKind })], capabilities: config.defaultCapabilities,
      ...(workspaceRoot ? { workspaceMode: config.foregroundWorkspaceMode } : {}),
    });
    this.publish(surface, { type: "desk_updated" });
    return this.summary(surface);
  }

  rename(surface: SurfaceRecord, title?: string) {
    const renamed = this.store.updateSurfaceMeta(surface.id, { title });
    this.publish(renamed, { type: "desk_updated" });
    return this.summary(renamed);
  }

  private work(surface: SurfaceRecord) {
    const harness = this.harnesses.get(surface.id);
    return this.store.listBranches(this.identityId, { surfaceId: surface.id, lifecycleStatus: "active", role: "work" })
      .filter(branch => (branch.runStatus !== "idle" || harness?.isDistilling(branch.id)) &&
        this.canFlow(surface, branchSecrecy(branch)));
  }

  private summary(surface: SurfaceRecord): DeskSummary {
    const { id, audienceKind, workspaceRoot, foregroundBranchId } = surface;
    const branch = this.foreground(surface);
    const work = this.work(surface);
    const proposals = this.store.listProposals(this.identityId, { surfaceId: id, status: "open" })
      .filter(proposal => this.visibleProposal(surface, proposal));
    return {
      id, audienceKind, workspaceRoot, foregroundBranchId, title: deskTitle(surface),
      foregroundStatus: branch.runStatus, isCompacting: this.harnesses.get(id)?.isCompacting(branch.id) ?? false,
      activeWorkCount: work.length, openProposalCount: proposals.length,
      updatedAt: Math.max(surface.updatedAt, branch.updatedAt, ...work.map(job => job.updatedAt),
        ...proposals.map(proposal => proposal.createdAt)),
    };
  }

  private visibleProposal(surface: SurfaceRecord, proposal: ProposalRecord, includeAgentStaged = false) {
    if (!includeAgentStaged && proposal.items.length > 0 && proposal.items.every(item => item.agentStaged)) {
      return false;
    }
    const { revokedScopes } = this.store.getIdentity(this.identityId)!;
    const scopes = this.policy.unionScopes(proposal.secrecy, ...proposal.items.map(item => item.scopeTags));
    return this.policy.canFlow(scopes, surface.allowedScopes, revokedScopes) &&
      !proposal.items.some(item => item.patchDraft && isPathRevoked(item.patchDraft.relativePath, revokedScopes));
  }

  proposals(surface: SurfaceRecord, all = false): DeskProposal[] {
    const filter = { status: all ? undefined : "open" as const,
      surfaceId: surface.audienceKind === "private" ? undefined : surface.id };
    const origins = new Map(this.store.listSurfaces(this.identityId).map(desk => [desk.id, desk]));
    return this.store.listProposals(this.identityId, filter).flatMap(proposal => {
      const origin = origins.get(proposal.surfaceId);
      if (!origin || !sharesInbox(surface, origin) || !this.visibleProposal(surface, proposal, all)) return [];
      return [{ ...proposal, deskTitle: deskTitle(origin), workspaceRoot: origin.workspaceRoot }];
    });
  }

  join(request: JoinRequest) {
    const proposal = this.store.getProposal(request.proposalId);
    if (proposal?.identityId !== this.identityId) throw new IthacaError("NOT_FOUND", "Proposal not found");
    const origin = this.surface(proposal.surfaceId);
    if (!this.visibleProposal(origin, proposal)) throw new PolicyDeniedError("Proposal is no longer visible");
    const result = this.harness(origin).join(request);
    return { proposal: result.proposal, receipt: result.receipt };
  }

  snapshot(surface: SurfaceRecord) {
    const harness = this.harness(surface);
    const branch = this.foreground(surface);
    const projected = harness.project(branch.id);
    const memoryCards = harness.visibleMemoryCards(surface.id);
    const { softLimitTokens, hardReserveTokens } = harness.effectiveIdentity(this.store.getIdentity(this.identityId)!).config.compaction;
    const activeToolLabel = this.store.listOpenToolInvocations(branch.id)[0]?.toolName ?? null;
    const workJobs: WorkJobSummary[] = this.work(surface).map(job => {
      const isDistilling = harness.isDistilling(job.id);
      return {
        branchId: job.id, goal: job.goal, runStatus: isDistilling ? "distilling" : job.runStatus, startedAt: job.createdAt,
        isDistilling, activeToolLabel: this.store.listOpenToolInvocations(job.id)[0]?.toolName ?? null,
      };
    });
    return {
      desk: this.summary(surface), timeline: timeline(harness, surface, branch, projected, memoryCards),
      activeToolLabel, workJobs, openProposals: this.proposals(surface), memoryCards,
      context: { tokenEstimate: projected.tokenEstimate, softLimitTokens,
        hardLimitTokens: softLimitTokens + hardReserveTokens, cacheHitPct: cacheHitPct(branch) },
    };
  }

  inspect(surface: SurfaceRecord, ref: string | null) {
    const harness = this.harness(surface);
    if (ref) return { mode: "entity", result: harness.inspect(ref, surface.id) };
    const branch = this.foreground(surface);
    return { mode: "projection", projection: inspectProjection(branch, harness.project(branch.id)) };
  }

  submit(surface: SurfaceRecord, text: string, clientMessageId: string) {
    const prior = this.store.eventByKey(this.identityId, clientMessageId);
    if (prior?.kind === "user" && sharesInbox(surface, this.surface(prior.surfaceId)) &&
        this.canFlow(surface, prior.secrecy)) return prior.surfaceId;
    if (surface.workspaceRoot && directory(surface.workspaceRoot) !== surface.workspaceRoot) {
      throw new RequestConflictError("Workspace path has changed");
    }
    const harness = this.harness(surface);
    const submission = harness.startUserMessage({ surfaceId: surface.id, text, idempotencyKey: clientMessageId });
    const done = submission.then(() => {}, error => {
      const branchId = this.store.eventByKey(this.identityId, clientMessageId)!.branchId;
      this.publish(surface, { type: "branch_error", branchId, message: error instanceof Error ? error.message : String(error) });
    }).finally(() => this.pending.delete(done));
    this.pending.add(done);
    return surface.id;
  }

  private activeBranch(branchId: string): BranchRecord {
    const branch = this.store.getBranch(branchId);
    if (branch?.identityId !== this.identityId) throw new IthacaError("NOT_FOUND", "Branch not found");
    if (branch.lifecycleStatus !== "active") throw new RequestConflictError("Expected an active branch");
    return branch;
  }

  steer(branchId: string, deskId: string, text: string) {
    const branch = this.activeBranch(branchId);
    const source = this.surface(deskId);
    const target = this.surface(branch.surfaceId);
    const foreground = branch.role === "main" && target.foregroundBranchId === branch.id;
    if ((!foreground && branch.role !== "work") || (branch.runStatus !== "running" && branch.runStatus !== "suspended")) {
      throw new RequestConflictError("Expected running or suspended work or foreground branch");
    }
    if (!sharesInbox(source, target) || !this.canFlow(target, source.allowedScopes)) {
      throw new PolicyDeniedError("Cannot steer work across audiences");
    }
    const item = this.store.enqueueInbox({
      identityId: this.identityId, targetBranchId: branchId, deliveryKind: "steer",
      payload: { text, sourceBranchId: source.foregroundBranchId }, secrecy: source.allowedScopes,
    });
    return { inboxItemId: item.id };
  }

  cancel(branchId: string, reason = "Cancelled by user") {
    const branch = this.activeBranch(branchId);
    if (branch.role !== "work") throw new RequestConflictError("Expected a work branch");
    const surface = this.surface(branch.surfaceId);
    this.harness(surface).cancel(branchId, reason);
    this.publish(surface, { type: "desk_updated" });
    return { cancelled: true, statusNote: reason };
  }

  revokeScopes(scopes: string[], reason = "Revoked by user") {
    const result = this.store.revokeScopes(this.identityId, scopes, reason);
    const revokedSessionIds: string[] = [];
    for (const harness of this.harnesses.values()) {
      revokedSessionIds.push(...harness.enforceRevokedScopes(result.identity));
    }
    for (const [listener, target] of this.listeners) {
      if (this.canFlow(target, target.allowedScopes)) {
        listener({ type: "desk_updated", surfaceId: target.id });
      }
    }
    return {
      identity: result.identity,
      policyVersion: result.identity.policyVersion,
      revokedCardIds: result.revokedCardIds,
      revokedSessionIds,
    };
  }

  async stop() {
    this.listeners.clear();
    for (const harness of this.harnesses.values()) harness.abortAllTurns("Daemon shutting down");
    await Promise.allSettled(this.pending);
    await Promise.allSettled(Array.from(this.harnesses.values(), harness => harness.waitForBackgroundWork()));
    await Promise.allSettled(Array.from(this.harnesses.values(), harness => harness.reapAllShellSessions()));
  }

  async close() {
    await this.stop();
  }
}
