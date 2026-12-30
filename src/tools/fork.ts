import type { WorkWorkspaceMode } from "../config/config.ts";
import type { ToolRuntimeContext } from "../contracts/interfaces.ts";
import { defineTool, nonempty, parameters, strings } from "./definition.ts";

type ForkArgs = Parameters<NonNullable<ToolRuntimeContext["onForkRequest"]>>[0];

const workspaceClauses = {
  direct: "The branch edits this workspace in place and runs synchronously until finished.",
  worktree_copy: "The branch runs in an isolated copy of the workspace (with file edits and shell) and stages changes for join or review.",
  git_worktree: "The branch runs in an isolated Git worktree (with file edits and shell) and stages changes for join or review.",
  virtual_overlay: "The branch runs in a virtual file overlay (file edits only; no shell) and stages patches for join or review.",
};

export function forkDescription(canActDirectly: boolean, mode?: WorkWorkspaceMode): string {
  const workspace = mode ? workspaceClauses[mode]
    : "In a direct workspace it edits files in place and waits until finished; in an isolated workspace its changes are staged.";
  if (canActDirectly) {
    return "Run a self-contained sub-task on a separate branch starting from a copy of your current context; only its final report returns, keeping its tool calls and output out of your context. Handle normal work directly; fork only to isolate heavy exploration or independent sub-tasks. " + workspace;
  }
  const actions = mode === "virtual_overlay" ? "file edits" : "file edits, builds, or shell work";
  return `Delegate ${actions} to a separate work branch starting from a copy of your current context; only its final report returns. ` + workspace;
}

export const forkTool = defineTool<ForkArgs>({
  name: "fork",
  description: forkDescription(true),
  parameters: parameters({
    goal: { ...nonempty, description: "Task and expected result." },
    scopePaths: { ...strings, description: "Limit reads and edits to these workspace-relative paths." },
    mode: {
      type: "string", enum: ["background", "foreground"],
      description: "foreground (default) waits for the report. background returns immediately unless the child workspace is direct.",
    },
  }, ["goal"]),
}, false, async (args, ctx) => {
  if (!ctx.onForkRequest) throw new Error("Forking is unavailable.");
  const { branchId, status, summary, workspaceMode, patchCount, artifactId, taintAdded } = await ctx.onForkRequest(args);
  if (status === "interrupted") return { text: `Branch ${branchId} interrupted.`, isError: true };
  if (status !== "completed" && !summary) return { text: `Branch ${branchId} started (${status}).`, isError: false };
  let modeNote = "";
  if (workspaceMode === "direct") modeNote = " [direct workspace: file edits and shell outputs applied in-place]";
  else if (typeof patchCount === "number") modeNote = ` [patches: ${patchCount}]`;
  return {
    text: `Branch ${branchId} (${status})${modeNote}:\n${summary || "(empty report)"}`, isError: false,
    artifactRefs: artifactId ? [artifactId] : [], taintAdded,
  };
});
