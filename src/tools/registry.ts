import type { Tool } from "@earendil-works/pi-ai";
import type { ForegroundWriteMode } from "../config/config.ts";
import type { ToolDefinition, ToolRegistry } from "../contracts/interfaces.ts";
import { codingTools } from "./coding.ts";
import { forkTool } from "./fork.ts";
import { kernelTools } from "./kernel.ts";

const kernelRoles = {
  distill: ["emit_digest", "inspect_artifact"],
  compact: ["emit_compact"],
  recall: ["search_history", "read_card", "inspect_artifact"],
  audit: ["inspect_artifact", "read_card"],
};

type RegistryOptions = { foregroundWriteMode?: ForegroundWriteMode };

export class DefaultToolRegistry implements ToolRegistry {
  private readonly foregroundWriteMode: ForegroundWriteMode;
  private readonly definitions = new Map(
    [...codingTools, forkTool, ...kernelTools].map(definition => [definition.tool.name, definition]),
  );

  constructor(options: RegistryOptions = {}) {
    // Preserve capability-based projection for callers without a loaded config.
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
      if (kinds.has("fs.read")) names.push("read", "ls", "find", "grep");
      // Keep the parent grants available for intersection when forking work.
      if (role === "work" || this.foregroundWriteMode === "auto_fold") {
        if (kinds.has("fs.write")) names.push("write", "edit");
        if (kinds.has("exec.bash")) names.push("bash");
      }
      const canFork = capabilities.some(cap => cap.kind === "branch.fork" && cap.maxDepth > 0);
      if (canFork && (role === "work" || forkMode === "model_assisted")) names.push("fork");
    } else {
      names = kernelRoles[role];
    }
    return names.map(name => this.definitions.get(name)!.tool);
  }
}

export function createToolRegistry(options?: RegistryOptions): ToolRegistry {
  return new DefaultToolRegistry(options);
}
