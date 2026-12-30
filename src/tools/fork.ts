import type { ForkPromptLocation, ForkPromptVariant, WorkWorkspaceMode } from "../config/config.ts";
import type { ToolRuntimeContext } from "../contracts/interfaces.ts";
import { defineTool, nonempty, parameters, strings } from "./definition.ts";

type ForkArgs = Parameters<NonNullable<ToolRuntimeContext["onForkRequest"]>>[0];

export interface ForkToolOptions {
  workWorkspaceMode?: WorkWorkspaceMode;
  variant?: ForkPromptVariant;
  location?: ForkPromptLocation;
}

function workspaceDisclosure(mode?: WorkWorkspaceMode): string {
  if (mode === "direct") {
    return "This branch runs synchronously and shares your live workspace. It edits this workspace in place. Changes are applied in place and are not automatically rolled back.";
  }
  if (mode === "git_worktree" || mode === "worktree_copy") {
    return "This branch runs in an isolated workspace copy. deliverPaths: [] is report-only scratch, a non-empty list selects files for delivery, and omission allows staged changes to be joined. Only its report and selected changes return to your context.";
  }
  if (mode === "virtual_overlay") {
    return "This branch uses an isolated file overlay without shell execution. Its staged changes can be joined, and only its report and selected changes return to your context.";
  }
  return "The branch runs synchronously when direct, or in an isolated workspace copy when an isolated work mode is configured.";
}

function variantGuidance(variant: ForkPromptVariant, mode?: WorkWorkspaceMode): string[] {
  const guidance: string[] = [];
  if (variant === "a_baseline") {
    return guidance;
  }
  if (variant === "b_unrestricted") return guidance;
  guidance.push("The branch inherits your current context. Specify the new goal and what to return. You do not need to restate the background.");
  if (variant === "c1_inherit") return guidance;
  guidance.push("The inherited prompt prefix may be reused from cache. The branch still incurs its own inference and tool costs. Only its report returns to your context.");
  if (variant === "c2_cost") return guidance;
  guidance.push("You can also fork for a small investigation, to test an alternative hypothesis, inspect unfamiliar code, or independently verify a result. Use it when the expected benefit justifies the cost.");
  if (variant === "d_lightweight") return guidance;
  if (mode !== "direct") guidance.push("Use background mode when you have independent work to continue while the branch runs. Check the result before relying on it.");
  return guidance;
}

export function forkPromptGuidance(variant: ForkPromptVariant, mode?: WorkWorkspaceMode): string {
  return variantGuidance(variant, mode).join(" ");
}

export function forkDescription(options: {
  canActDirectly: boolean;
  mode?: WorkWorkspaceMode;
  variant: ForkPromptVariant;
  location: ForkPromptLocation;
}): string {
  const common = "Run a sub-task on a separate branch starting from a copy of your current context; only its final report returns, keeping its tool calls and output out of your context.";
  const baseline = options.variant === "a_baseline"
    ? common.replace("Run a sub-task", "Run a self-contained sub-task") +
      (options.canActDirectly !== false
        ? " Handle normal work directly; fork only to isolate heavy exploration or independent sub-tasks."
        : " Fork only to isolate heavy exploration or independent sub-tasks.")
    : common;
  const variantText = options.location === "tool" ? variantGuidance(options.variant, options.mode).join(" ") : "";
  return [baseline, variantText, workspaceDisclosure(options.mode)].filter(Boolean).join(" ");
}

export function createForkTool(options: ForkToolOptions = {}) {
  const mode = options.workWorkspaceMode;
  const variant = options.variant ?? "a_baseline";
  const location = options.location ?? "tool";
  const properties: Record<string, object> = {
    goal: { ...nonempty, description: "Task and expected result." },
    scopePaths: { ...strings, description: "Limit reads and edits to these workspace-relative paths." },
    deliverPaths: { ...strings, description: "Select files to publish. An empty list is report-only scratch. Omit to allow staged changes to be joined." },
    context: { type: "string", enum: ["inherit", "fresh"], description: "Whether the branch inherits the parent prompt prefix." },
  };
  if (mode !== "direct") {
    properties.mode = {
      type: "string", enum: ["background", "foreground"],
      description: "Foreground waits for the report. Background returns while an isolated child runs.",
    };
  }
  const tool = defineTool<ForkArgs>({
    name: "fork",
    description: forkDescription({ canActDirectly: true, mode, variant, location }),
    parameters: parameters(properties, ["goal"]),
  }, false, async (args, ctx) => {
    if (!ctx.onForkRequest) throw new Error("Forking is unavailable.");
    const { branchId, status, summary, workspaceMode, patchCount, artifactId, taintAdded, stagedDiffArtifactId } = await ctx.onForkRequest(args);
    if (status === "interrupted") return { text: "Branch " + branchId + " interrupted.", isError: true };
    if (status !== "completed" && !summary) return { text: "Branch " + branchId + " started (" + status + ").", isError: false };
    let modeNote = "";
    if (workspaceMode === "direct") modeNote = " [direct workspace: file edits and shell outputs applied in-place]";
    else if (typeof patchCount === "number") modeNote = " [patches: " + patchCount + "]";
    return {
      text: "Branch " + branchId + " (" + status + ")" + modeNote + ":\n" + (summary || "(empty report)") +
        (stagedDiffArtifactId ? "\n[staged diff: artifact:" + stagedDiffArtifactId + "]" : ""),
      isError: false,
      artifactRefs: [artifactId, stagedDiffArtifactId].filter((id): id is string => !!id),
      taintAdded,
    };
  });
  return tool;
}

export const forkTool = createForkTool();
