import type { ToolRuntimeContext } from "../contracts/interfaces.ts";
import { defineTool, nonempty, parameters, strings } from "./definition.ts";

type ForkArgs = Parameters<NonNullable<ToolRuntimeContext["onForkRequest"]>>[0];

export const forkTool = defineTool<ForkArgs>({
  name: "fork",
  description: "Delegate a self-contained sub-task to a separate branch only when isolating heavy trial-and-error output from your current context. Handle normal implementation, debugging, and verification directly without forking.",
  parameters: parameters({
    goal: { ...nonempty, description: "Task and expected result." },
    scopePaths: { ...strings, description: "Limit reads and edits to these workspace-relative paths." },
    mode: {
      type: "string", enum: ["background", "foreground"],
      description: "foreground (default) waits for the report. background returns immediately unless the workspace is direct.",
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
