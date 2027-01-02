import type { WorkWorkspaceMode } from "../config/config.ts";
import type { ToolRuntimeContext } from "../contracts/interfaces.ts";
import type { BranchControlAction } from "../contracts/types.ts";
import { defineTool, nonempty, parameters } from "./definition.ts";

export interface BranchToolArgs {
  action: BranchControlAction;
  branchId?: string;
  paths?: string[];
}

export interface BranchToolOptions {
  workWorkspaceMode?: WorkWorkspaceMode;
  canCommitWorkspace?: boolean;
}

export function branchDescription(options: BranchToolOptions = {}): string {
  const apply = options.canCommitWorkspace === false ? "" : " Apply staged changes to your workspace.";
  return "Wait for a result or progress update, or revoke a branch and collect partial work." + apply;
}

export function createBranchTool(options: BranchToolOptions = {}) {
  const canApply = options.canCommitWorkspace !== false;
  const nonEmptyPaths = {
    type: "array",
    items: nonempty,
    minItems: 1,
    description: "Optional workspace-relative files to apply when action is 'apply' (omit to apply all remaining staged files).",
  };
  return defineTool<BranchToolArgs>({
    name: "branch",
    description: branchDescription(options),
    parameters: parameters({
      action: {
        type: "string",
        enum: canApply ? ["wait", "revoke", "apply"] : ["wait", "revoke"],
      },
      branchId: {
        ...nonempty,
        description: "Omit to wait for any child. Required for other actions.",
      },
      ...(canApply ? { paths: nonEmptyPaths } : {}),
    }, ["action"]),
  }, false, async (args, ctx) => {
    if (!ctx.onBranchRequest) throw new Error("Branch control is unavailable.");
    return ctx.onBranchRequest(args);
  });
}

export const branchTool = createBranchTool();
