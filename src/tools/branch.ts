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
  if (options.canCommitWorkspace === false) {
    return "Wait for a branch or stop it while keeping partial work. Omit branchId when waiting for any branch.";
  }
  return "Wait for a branch, stop it while keeping partial work, or apply its staged files to your workspace. Omit branchId when waiting for any branch. Omit paths to apply all remaining staged files.";
}

export function createBranchTool(options: BranchToolOptions = {}) {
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
        enum: ["wait", "revoke", "apply"],
        description: "wait: await next result or bounded progress check-in; revoke: stop branch and preserve partial work; apply: commit staged files.",
      },
      branchId: {
        ...nonempty,
        description: "Target branch ID (required for revoke and apply; omit on wait to await any active child branch).",
      },
      paths: nonEmptyPaths,
    }, ["action"]),
  }, false, async (args, ctx) => {
    if (!ctx.onBranchRequest) throw new Error("Branch control is unavailable.");
    return ctx.onBranchRequest(args);
  });
}

export const branchTool = createBranchTool();
