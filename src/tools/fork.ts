import type { ForkPromptLocation, ForkPromptVariant, ForkSurface, WorkWorkspaceMode } from "../config/config.ts";
import type { ToolRuntimeContext } from "../contracts/interfaces.ts";
import { defineTool, nonempty, parameters, strings } from "./definition.ts";

type ForkArgs = Parameters<NonNullable<ToolRuntimeContext["onForkRequest"]>>[0];

export interface ForkToolOptions {
  forkSurface?: ForkSurface;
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

function v2VariantGuidance(variant: ForkPromptVariant, mode?: WorkWorkspaceMode): string[] {
  const guidance: string[] = [];
  if (variant === "a_baseline" || variant === "b_unrestricted") return guidance;
  guidance.push(
    "The branch already inherits your conversation history and live files—specify only the branch goal and what to verify or return, without restating background.",
  );
  if (variant === "c1_inherit") return guidance;
  guidance.push(
    "The inherited prompt prefix reuses cache, and all intermediate tool calls and verbose outputs stay out of your context—only a concise terminal card and staged diff return.",
  );
  if (variant === "c2_cost") return guidance;
  guidance.push(
    "Use it for focused profiling, testing an alternative hypothesis or risky edit without dirtying your workspace, or independently verifying a result.",
  );
  if (variant === "d_lightweight") return guidance;
  if (mode !== "direct") {
    guidance.push(
      "Launch one or more branches asynchronously while continuing independent work; use branch(wait) when ready, branch(revoke) early if a direction is superseded or stuck (keeping partial edits and findings), and branch(apply) only for verified improvements.",
    );
  }
  return guidance;
}

export function forkPromptGuidance(
  variant: ForkPromptVariant,
  mode?: WorkWorkspaceMode,
  surface: ForkSurface = "v1",
): string {
  if (surface === "v2") return v2VariantGuidance(variant, mode).join(" ");
  return variantGuidance(variant, mode).join(" ");
}

export function forkDescription(options: {
  forkSurface?: ForkSurface;
  canActDirectly: boolean;
  canCommitWorkspace?: boolean;
  mode?: WorkWorkspaceMode;
  variant: ForkPromptVariant;
  location: ForkPromptLocation;
}): string {
  const surface = options.forkSurface ?? "v1";
  if (surface === "v2") {
    const extra = options.location === "tool" ? v2VariantGuidance(options.variant, options.mode).join(" ") : "";
    if (options.mode === "direct") {
      return ["Run a branch synchronously from your current context in your live workspace. File edits and commands apply in place.", extra]
        .filter(Boolean)
        .join(" ");
    }
    if (options.mode === "virtual_overlay") {
      const delivery = options.canCommitWorkspace === false
        ? "Its report and staged file changes are saved for review."
        : "Its report and file changes stay staged for you to inspect or apply with branch.";
      return [
        `Start a branch from your current context in an isolated file overlay without shell execution. It can inspect and edit files while you continue. ${delivery} Revoking it preserves partial work.`,
        extra,
      ].filter(Boolean).join(" ");
    }
    const delivery = options.canCommitWorkspace === false
      ? "Its report and staged file changes are saved for review."
      : "Its report and file changes stay staged for you to inspect or apply with branch.";
    return [
      `Start a branch from your current context in an isolated workspace. It can investigate, edit files, and run checks while you continue. ${delivery} Revoking it preserves partial work.`,
      extra,
    ].filter(Boolean).join(" ");
  }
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
  const surface = options.forkSurface ?? "v1";
  const mode = options.workWorkspaceMode;
  const variant = options.variant ?? "a_baseline";
  const location = options.location ?? "tool";
  const properties: Record<string, object> = surface === "v2"
    ? {
        goal: { ...nonempty, description: "Task for the new branch and what to verify or return." },
      }
    : {
        goal: { ...nonempty, description: "Task and expected result." },
        scopePaths: { ...strings, description: "Optional workspace-relative read/write sandbox (omits other files; omit unless sandboxing)." },
        deliverPaths: { ...strings, description: "Files to publish ([] for report-only; omit to join staged changes)." },
        context: { type: "string", enum: ["inherit", "fresh"], description: "Whether the branch inherits the parent prompt prefix." },
      };
  if (surface === "v1" && mode !== "direct") {
    properties.mode = {
      type: "string", enum: ["background", "foreground"],
      description: "Foreground waits for the report. Background returns while an isolated child runs.",
    };
  }
  const tool = defineTool<ForkArgs>({
    name: "fork",
    description: forkDescription({ forkSurface: surface, canActDirectly: true, mode, variant, location }),
    parameters: parameters(properties, ["goal"]),
  }, false, async (args, ctx) => {
    if (!ctx.onForkRequest) throw new Error("Forking is unavailable.");
    const { branchId, status, summary, workspaceMode, patchCount, artifactId, taintAdded, stagedDiffArtifactId } = await ctx.onForkRequest(args);
    if (status === "interrupted") return { text: "Branch " + branchId + " interrupted.", isError: true };
    if (status !== "completed" && !summary) {
      if ((ctx.forkSurface ?? surface) === "v2") {
        const isolation = workspaceMode === "direct" ? "direct" : "isolated · changes staged";
        return { text: `Branch ${branchId} ${status} (${isolation}).`, isError: false };
      }
      return { text: "Branch " + branchId + " started (" + status + ").", isError: false };
    }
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
