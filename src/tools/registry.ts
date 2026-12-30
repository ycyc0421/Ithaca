import type { Tool } from "@earendil-works/pi-ai";
import type { ForegroundWriteMode, WorkWorkspaceMode } from "../config/config.ts";
import type { ToolDefinition, ToolRegistry } from "../contracts/interfaces.ts";
import { codingTools } from "./coding.ts";
import { forkDescription, forkTool } from "./fork.ts";
import { kernelTools } from "./kernel.ts";

const kernelRoles = {
  distill: ["emit_digest", "inspect_artifact"],
  compact: ["emit_compact"],
  recall: ["search_history", "read_card", "inspect_artifact"],
  audit: ["inspect_artifact", "read_card"],
};

type RegistryOptions = { foregroundWriteMode?: ForegroundWriteMode; workWorkspaceMode?: WorkWorkspaceMode };

export class DefaultToolRegistry implements ToolRegistry {
  private readonly foregroundWriteMode: ForegroundWriteMode;
  private readonly workWorkspaceMode?: WorkWorkspaceMode;
  private readonly definitions = new Map(
    [...codingTools, forkTool, ...kernelTools].map(definition => [definition.tool.name, definition]),
  );

  constructor(options: RegistryOptions = {}) {
    // Preserve capability-based projection for callers without a loaded config.
    this.workWorkspaceMode = options.workWorkspaceMode;
    this.foregroundWriteMode = options.foregroundWriteMode ?? "auto_fold";
  }

  getDefinition(toolName: string): ToolDefinition | null {
    return this.definitions.get(toolName) ?? null;
  }

  getToolsForBranch(input: Parameters<ToolRegistry["getToolsForBranch"]>[0]): Tool[] {
    const { role, capabilities, forkMode } = input;
    let names: string[];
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
      if (exposeBash) names.push("bash");
      const canFork = capabilities.some(cap => cap.kind === "branch.fork" && cap.maxDepth > 0);
      if (canFork && (role === "work" || forkMode === "model_assisted")) names.push("fork");
    } else {
      names = kernelRoles[role];
    }
    return names.map(name => {
      const tool = this.definitions.get(name)!.tool;
      if (name === "fork") {
        const canActDirectly = names.includes("write") || names.includes("bash");
        return { ...tool, description: forkDescription(canActDirectly, this.workWorkspaceMode) };
      }
      return tool;
    });
  }
}

export function createToolRegistry(options?: RegistryOptions): ToolRegistry {
  return new DefaultToolRegistry(options);
}
