import { canonicalJson, estimateTokens } from "../contracts/ids.ts";
import type { ForkCardSelectionInput, ForkCardSelectionResult, PolicyEngine } from "../contracts/interfaces.ts";
import type {
  BranchRole,
  Capability,
  EvidenceKind,
  MemoryCardRecord,
  ScopeTag,
  TrapDecision,
  WorkspaceMode,
} from "../contracts/types.ts";
import { isPrivateAudience, matchesAudience } from "./audience.ts";
import { hasRevokedCardPath } from "./passive-recall.ts";
import { allowsCommand, allowsPath, artifactPathId, hasStaleShellAccess, intersectCapability, isPathRevoked, WORKSPACE_WRITE_DENY } from "./capabilities.ts";

const kernelTools: Partial<Record<BranchRole, string[]>> = {
  distill: ["emit_digest", "inspect_artifact", "card_propose"],
  compact: ["emit_compact"],
  recall: ["read_card", "search_history", "inspect_artifact"],
  audit: ["inspect_artifact", "read_card", "search_history"],
};

function isUserEvidence(kind: EvidenceKind): boolean {
  return kind === "user_statement" || kind === "user_confirmation";
}

function keywords(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu));
}

export class DefaultPolicyEngine implements PolicyEngine {
  attenuateCapabilities(
    parent: Capability[],
    requested?: Capability[],
    options?: { role: BranchRole; workspaceMode: WorkspaceMode; revokedScopes?: ScopeTag[] },
  ): Capability[] {
    return this.intersectCapabilities(parent, requested, options, true);
  }

  private intersectCapabilities(
    parent: Capability[],
    requested: Capability[] | undefined,
    options: { role: BranchRole; workspaceMode: WorkspaceMode; revokedScopes?: ScopeTag[] } | undefined,
    decrementForkDepth: boolean,
  ): Capability[] {
    const { role = "work", workspaceMode = "direct", revokedScopes = [] } = options ?? {};
    const revokedPaths = revokedScopes.filter(tag => tag.startsWith("path:")).map(tag => tag.slice(5));
    const result: Capability[] = [];
    for (const grant of parent) {
      if (role !== "main" && role !== "work") {
        const allowedForRole = grant.kind === "fs.read" || (role === "distill" && grant.kind === "commit.memory");
        if (!allowedForRole) continue;
      }
      if (grant.kind === "exec.bash" && revokedScopes.includes("cap:bash")) continue;
      if (grant.kind === "commit.memory" && revokedScopes.includes("cap:commit.memory")) continue;
      for (const request of requested ?? [grant]) {
        if (request.kind !== grant.kind) continue;
        const intersection = intersectCapability(grant, request, workspaceMode, revokedPaths, decrementForkDepth);
        if (intersection?.kind === "commit.memory") {
          intersection.scopes = intersection.scopes.filter(scope => !revokedScopes.includes(scope));
          if (!intersection.scopes.length) continue;
        }
        if (intersection) result.push(intersection);
      }
    }
    return result;
  }

  validateWorkspaceCapabilityCoherence(capabilities: Capability[], workspaceMode: WorkspaceMode) {
    if (workspaceMode === "virtual_overlay") {
      if (capabilities.some(cap => cap.kind === "exec.bash")) {
        return {
          ok: false as const,
          reason: "exec.bash is forbidden in virtual_overlay mode (requires worktree_copy or direct workspace to prevent split-brain filesystem)",
        };
      }
      if (capabilities.some(cap => cap.kind === "fs.write" && cap.mode === "direct")) {
        return { ok: false as const, reason: "fs.write(direct) conflicts with virtual_overlay workspace mode" };
      }
    }
    return { ok: true as const };
  }

  canFlow(source: ScopeTag[], allowed: ScopeTag[], revoked: ScopeTag[] = []): boolean {
    if (!source.length) return !revoked.includes("public");
    return source.every(tag => !revoked.includes(tag) && (tag === "public" || allowed.includes(tag)));
  }

  unionScopes(...sets: ScopeTag[][]): ScopeTag[] {
    return [...new Set(sets.flat())];
  }

  canZeroCopyInheritPrefix(taint: ScopeTag[], clearance: ScopeTag[], revoked?: ScopeTag[]): boolean {
    return this.canFlow(taint, clearance, revoked);
  }

  canInspect(secrecy: ScopeTag[], allowed: ScopeTag[], revoked: ScopeTag[]): boolean {
    return this.canFlow(secrecy, allowed, revoked);
  }

  authorizeToolCall(input: Parameters<PolicyEngine["authorizeToolCall"]>[0]): TrapDecision {
    const { branch, identity, toolName, arguments: args } = input;
    const capabilities = this.intersectCapabilities(
      identity.defaultCapabilities,
      branch.capabilities,
      {
        role: branch.role,
        workspaceMode: branch.workspaceMode,
        revokedScopes: identity.revokedScopes,
      },
      false,
    );
    const revokedPaths = identity.revokedScopes.filter(tag => tag.startsWith("path:")).map(tag => tag.slice(5));
    const allowed: TrapDecision = { kind: "allow" };
    switch (toolName) {
      case "read":
        if (capabilities.some(cap => cap.kind === "fs.read" &&
            (artifactPathId(args.path) || allowsPath(args.path, cap.roots, cap.deny ?? [])))) {
          return allowed;
        }
        break;
      case "ls":
      case "find":
      case "grep": {
        const targetPath = args.path === undefined ? "." : args.path;
        if (capabilities.some(cap => cap.kind === "fs.read" && allowsPath(targetPath, cap.roots, cap.deny ?? []))) {
          return allowed;
        }
        break;
      }
      case "write":
      case "edit": {
        const deny = [
          ...WORKSPACE_WRITE_DENY,
          ...[...identity.defaultCapabilities, ...branch.capabilities]
            .flatMap(cap => cap.kind === "fs.read" ? cap.deny ?? [] : []),
          ...revokedPaths,
        ];
        if (capabilities.some(cap => cap.kind === "fs.write" && allowsPath(args.path, cap.roots, deny))) {
          return allowed;
        }
        break;
      }
      case "bash":
      case "bash_session": {
        const hasCommand = args.command !== undefined;
        const hasSession = args.sessionId !== undefined;
        if (hasCommand === hasSession || branch.workspaceMode === "virtual_overlay" ||
            hasStaleShellAccess(branch, identity.revokedScopes)) break;
        if (!hasSession) {
          const sendsStdin = args.stdin !== undefined && args.stdin !== "";
          const stdinOpen = args.stdinMode === "pipe" || args.stdinMode === "tty";
          if (sendsStdin && !stdinOpen) break;
          if (toolName === "bash" && typeof args.command === "string" &&
              capabilities.some(cap => cap.kind === "exec.bash" && allowsCommand(args.command, cap) &&
                (!sendsStdin || (!cap.allow && (!cap.deny?.length || allowsCommand(String(args.stdin), cap)))))) {
            return allowed;
          }
          break;
        }
        const session = input.shellSession;
        if (typeof args.sessionId !== "string" || !session || args.sessionId !== session.sessionId ||
            session.identityId !== identity.id || session.surfaceId !== input.surface.id ||
            session.branchId !== branch.id || session.executionGeneration !== branch.executionGeneration) break;
        const sendsStdin = args.stdin !== undefined && args.stdin !== "";
        if (sendsStdin && session.stdinMode === "closed") break;
        if (capabilities.some(cap => cap.kind === "exec.bash" && allowsCommand(session.command, cap) &&
            (!sendsStdin || (!cap.allow && (!cap.deny?.length || allowsCommand(String(args.stdin), cap)))))) {
          return allowed;
        }
        break;
      }
      case "fork":
        if ((branch.role === "main" || branch.role === "work") &&
            (args.role === undefined || args.role === "work") &&
            capabilities.some(cap => cap.kind === "branch.fork" && cap.maxDepth > 0)) {
          return allowed;
        }
        break;
      case "branch": {
        if (branch.role !== "main" && branch.role !== "work") break;
        const action = args.action;
        if (action !== "wait" && action !== "revoke" && action !== "apply") break;
        const branchId = args.branchId;
        if (branchId !== undefined && (typeof branchId !== "string" || !branchId.trim())) break;
        if ((action === "revoke" || action === "apply") && !branchId) {
          return { kind: "block", reason: `branch action "${action}" requires branchId` };
        }
        if (action !== "apply" && args.paths !== undefined) {
          return { kind: "block", reason: `paths is only supported when action is "apply"` };
        }
        if (args.paths !== undefined) {
          if (!Array.isArray(args.paths) || args.paths.length === 0) {
            return { kind: "block", reason: "paths must be a non-empty array of workspace-relative file paths" };
          }
          const seen = new Set<string>();
          for (const entry of args.paths) {
            if (typeof entry !== "string" || !entry.trim() || entry.includes("*") || entry.includes("?") || entry.startsWith("/")) {
              return { kind: "block", reason: `Invalid path in paths: ${String(entry)}` };
            }
            if (seen.has(entry)) {
              return { kind: "block", reason: `Duplicate path in paths: ${entry}` };
            }
            seen.add(entry);
          }
        }
        if (branchId) {
          const target = input.targetBranch;
          const clearance = input.surface.allowedScopes.filter(tag => branch.secrecyCeiling.includes(tag));
          if (!target || target.branchId !== branchId || target.identityId !== identity.id ||
              target.surfaceId !== input.surface.id || target.parentBranchId !== branch.id ||
              !this.canFlow(target.secrecy, clearance, identity.revokedScopes)) {
            return { kind: "block", reason: `Branch ${branchId} is unavailable or not a direct child of this branch` };
          }
        }
        if (action === "apply") {
          const nonPathRevocations = identity.revokedScopes.filter(tag => !tag.startsWith("path:"));
          const commitRoots = this.intersectCapabilities(
            identity.defaultCapabilities,
            branch.capabilities,
            { role: branch.role, workspaceMode: "direct", revokedScopes: nonPathRevocations },
            false,
          ).flatMap(cap => cap.kind === "commit.workspace" ? cap.roots : []);
          if (!commitRoots.length) {
            return { kind: "block", reason: "Workspace commit capability is required for branch apply" };
          }
          if (Array.isArray(args.paths)) {
            const deny = [
              ...WORKSPACE_WRITE_DENY,
              ...[...identity.defaultCapabilities, ...branch.capabilities]
                .flatMap(cap => cap.kind === "fs.read" ? cap.deny ?? [] : []),
              ...revokedPaths,
            ];
            for (const entry of args.paths) {
              if (!allowsPath(entry, commitRoots, deny) || isPathRevoked(entry, identity.revokedScopes)) {
                return { kind: "block", reason: `Path is not permitted for apply: ${String(entry)}` };
              }
            }
          }
        }
        return allowed;
      }
      default:
        if (kernelTools[branch.role]?.includes(toolName)) return allowed;
    }
    return { kind: "block", reason: "Policy denied " + toolName + " for role " + branch.role };
  }

  validateEvidenceForCard(input: Parameters<PolicyEngine["validateEvidenceForCard"]>[0]) {
    const { scope, evidenceKind, evidenceRefs, referencedEvents } = input;
    const refs = new Set(evidenceRefs.filter(ref => ref.trim()));
    if (scope === "personal") {
      if (!isUserEvidence(evidenceKind)) {
        return { ok: false as const, reason: "Personal memory requires a user statement or confirmation" };
      }
      const userSources = new Set<string>();
      for (const event of referencedEvents) {
        const source = event.sourceEventId ?? event.id;
        if ((refs.has(event.id) || refs.has(source)) && isUserEvidence(event.evidenceKind)) {
          userSources.add(source);
        }
      }
      if (!userSources.size) {
        return { ok: false as const, reason: "No referenced user statement or confirmation" };
      }
    }
    if ((scope === "project" || evidenceKind === "execution_receipt") && !refs.size) {
      return { ok: false as const, reason: "Missing evidence references" };
    }
    return { ok: true as const };
  }

  isCardValidUnder(card: MemoryCardRecord, currentBaseline: Record<string, string> = {}) {
    for (const [key, expected] of Object.entries(card.validUnder)) {
      if (Object.hasOwn(currentBaseline, key) && currentBaseline[key] !== expected) {
        return { valid: false, reason: "Workspace baseline changed for " + key };
      }
    }
    return { valid: true };
  }

  selectCardsForFork(input: ForkCardSelectionInput): ForkCardSelectionResult {
    const clearance = input.surface.allowedScopes.filter(tag => input.branchSecrecyCeiling.includes(tag));
    const goal = keywords(input.goal);
    const scopeTags = new Set(input.scopeTags);
    const ranked: Array<{ card: MemoryCardRecord; score: number }> = [];
    const selectedCards: MemoryCardRecord[] = [];
    const staleWarnings: string[] = [];
    const taint = new Set<ScopeTag>();
    let omittedByAudienceCount = 0;

    for (const card of input.cards) {
      if (card.memoryTier === "auto_fact") continue;
      if (card.status !== "active" && card.status !== "stale") continue;
      const isPrivateTag = (tag: string) =>
        tag === "audience:private" || tag.startsWith("audience:dm:") || tag.startsWith("private:");
      const isPrivateForUnsandboxed =
        card.scope === "personal" ||
        isPrivateAudience(card.audienceId) ||
        card.secrecy.some(isPrivateTag) ||
        card.tags.some(isPrivateTag);
      if (!matchesAudience(card.audienceId, input.surface) ||
          hasRevokedCardPath(card, input.revokedScopes) ||
          !this.canFlow(card.secrecy, clearance, input.revokedScopes) ||
          (input.unsandboxedExec && isPrivateForUnsandboxed)) {
        omittedByAudienceCount++;
        continue;
      }
      const terms = keywords([card.title, ...card.tags].join(" "));
      const overlap = [...terms].filter(term => goal.has(term)).length;
      if (card.status === "stale" && !overlap) continue;
      const validity = this.isCardValidUnder(card, input.workspaceBaseline);
      if (card.status === "stale" || !validity.valid) {
        staleWarnings.push("Stale card " + card.id + " (" + card.title + "): " + (validity.reason ?? "revalidate"));
        for (const tag of card.secrecy) taint.add(tag);
        continue;
      }
      const matches = this.unionScopes(card.tags, card.secrecy).filter(tag => scopeTags.has(tag)).length;
      ranked.push({ card, score: overlap + matches * 2 + (card.pinned ? 5 : 0) });
    }

    ranked.sort((a, b) => b.score - a.score);
    let remaining = input.budgetTokens;
    for (const { card } of ranked) {
      const { id: cardId, scope, title, body, evidenceKind, evidenceRefs } = card;
      const cost = estimateTokens(canonicalJson({ cardId, scope, title, body, evidenceKind, evidenceRefs }));
      if (cost > remaining) continue;
      remaining -= cost;
      selectedCards.push(card);
      for (const tag of card.secrecy) taint.add(tag);
    }
    return { selectedCards, staleWarnings, taintAdded: [...taint], omittedByAudienceCount };
  }
}

export function createPolicyEngine(): PolicyEngine {
  return new DefaultPolicyEngine();
}
