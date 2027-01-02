import type { Tool } from "@earendil-works/pi-ai";
import type {
  ForkPromptLocation, ForkPromptVariant, ForkSurface, ForegroundWriteMode, ProposalJoinMode, WorkWorkspaceMode,
} from "../config/config.ts";
import type { ToolDefinition, ToolRegistry } from "../contracts/interfaces.ts";
import { branchDescription, createBranchTool } from "./branch.ts";
import { createCodingTools, type CodingToolOptions } from "./coding.ts";
import { createForkTool, forkDescription } from "./fork.ts";
import { kernelTools } from "./kernel.ts";

const kernelRoles = {
  distill: ["emit_digest", "inspect_artifact"],
  compact: ["emit_compact"],
  recall: ["search_history", "read_card", "inspect_artifact"],
  audit: ["inspect_artifact", "read_card"],
};

type RegistryOptions = CodingToolOptions & {
  foregroundWriteMode?: ForegroundWriteMode;
  workWorkspaceMode?: WorkWorkspaceMode;
  forkSurface?: ForkSurface;
  proposalJoinMode?: ProposalJoinMode;
  forkPromptVariant?: ForkPromptVariant;
  forkPromptLocation?: ForkPromptLocation;
  disableOptionalFork?: boolean;
};

export class DefaultToolRegistry implements ToolRegistry {
  private readonly foregroundWriteMode: ForegroundWriteMode;
  private readonly workWorkspaceMode?: WorkWorkspaceMode;
  private readonly definitions: Map<string, ToolDefinition>;
  private readonly shellSurface: "s1" | "s2" | "s3";
  private readonly forkSurface: ForkSurface;
  private readonly proposalJoinMode: ProposalJoinMode;
  private readonly disableOptionalFork: boolean;
  private readonly forkPromptVariant: ForkPromptVariant;
  private readonly forkPromptLocation: ForkPromptLocation;

  constructor(options: RegistryOptions = {}) {
    // Preserve capability-based projection for callers without a loaded config.
    this.workWorkspaceMode = options.workWorkspaceMode;
    this.foregroundWriteMode = options.foregroundWriteMode ?? "auto_fold";
    this.shellSurface = options.shellSurface ?? "s1";
    this.forkSurface = options.forkSurface ?? "v1";
    this.proposalJoinMode = options.proposalJoinMode ?? "auto_clean";
    this.disableOptionalFork = options.disableOptionalFork ?? false;
    this.forkPromptVariant = options.forkPromptVariant ?? "a_baseline";
    this.forkPromptLocation = options.forkPromptLocation ?? "tool";
    const fork = createForkTool({
      forkSurface: this.forkSurface,
      workWorkspaceMode: this.workWorkspaceMode,
      variant: this.forkPromptVariant,
      location: this.forkPromptLocation,
    });
    const branch = createBranchTool({
      workWorkspaceMode: this.workWorkspaceMode,
    });
    this.definitions = new Map(
      [...createCodingTools(options), fork, branch, ...kernelTools].map(definition => [definition.tool.name, definition]),
    );
  }

  getDefinition(toolName: string): ToolDefinition | null {
    return this.definitions.get(toolName) ?? null;
  }

  getToolsForBranch(input: Parameters<ToolRegistry["getToolsForBranch"]>[0]): Tool[] {
    const { role, capabilities, forkMode } = input;
    let names: string[];
    const canCommitWorkspace = (this.proposalJoinMode !== "review" || input.workspaceMode !== "direct") &&
      capabilities.some(cap => cap.kind === "commit.workspace");
    if (role === "main" || role === "work") {
      names = [];
      const kinds = new Set(capabilities.map(cap => cap.kind));
      const exposeMutationAndExec = role === "work" || this.foregroundWriteMode === "auto_fold";
      const exposeBash = exposeMutationAndExec && input.workspaceMode !== "virtual_overlay" && kinds.has("exec.bash");
      const shellAvailable = exposeBash && capabilities.some(cap =>
        cap.kind === "exec.bash" && cap.network && !cap.allow && !cap.deny?.length);
      if (kinds.has("fs.read")) {
        names.push("read");
        if (!shellAvailable) names.push("ls", "find", "grep");
      }
      // Keep the parent grants available for intersection when forking work.
      if (exposeMutationAndExec && kinds.has("fs.write")) names.push("write", "edit");
      if (exposeBash) {
        names.push("bash");
        if (this.shellSurface === "s3") names.push("bash_session");
      }
      const canFork = capabilities.some(cap => cap.kind === "branch.fork" && cap.maxDepth > 0);
      const suppressOptionalFork = this.disableOptionalFork && role === "main" &&
        this.foregroundWriteMode !== "fork_only" && exposeMutationAndExec;
      if (!suppressOptionalFork && canFork && (role === "work" || forkMode === "model_assisted")) {
        names.push("fork");
        if (this.forkSurface === "v2" && this.workWorkspaceMode !== "direct") {
          names.push("branch");
        }
      }
    } else {
      names = kernelRoles[role];
    }
    return names.map(name => {
      const tool = this.definitions.get(name)!.tool;
      if (name === "fork") {
        const canActDirectly = names.includes("write") || names.includes("bash");
        return { ...tool, description: forkDescription({
          forkSurface: this.forkSurface,
          canActDirectly,
          canCommitWorkspace,
          mode: this.workWorkspaceMode,
          variant: this.forkPromptVariant,
          location: this.forkPromptLocation,
        }) };
      }
      if (name === "branch") {
        return { ...tool, description: branchDescription({
          workWorkspaceMode: this.workWorkspaceMode,
          canCommitWorkspace,
        }) };
      }
      return tool;
    });
  }
}

export function createToolRegistry(options?: RegistryOptions): ToolRegistry {
  return new DefaultToolRegistry(options);
}
