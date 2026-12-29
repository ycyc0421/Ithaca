import type { ToolRuntimeContext } from "../contracts/interfaces.ts";
import { defineTool, nonempty, parameters, strings } from "./definition.ts";

type ForkArgs = Parameters<NonNullable<ToolRuntimeContext["onForkRequest"]>>[0];

export const forkTool = defineTool<ForkArgs>({
  name: "fork",
  description: "Isolate multi-step investigations or file edits in a workspace copy or copy-on-write overlay. Edits form a reviewable proposal.",
  parameters: parameters({
    goal: { ...nonempty, description: "Task and expected result." },
    scopePaths: { ...strings, description: "Limit reads and edits to these workspace-relative paths." },
    mode: {
      type: "string", enum: ["background", "foreground"],
      description: "background (default) returns immediately while work continues. foreground waits and returns branch status.",
    },
  }, ["goal"]),
}, false, async (args, ctx) => {
  if (!ctx.onForkRequest) throw new Error("Forking is unavailable.");
  const { branchId, status, summary, workspaceMode, patchCount } = await ctx.onForkRequest(args);
  if (!summary) return { text: `Branch ${branchId} started (${status}).`, isError: false };
  const modeNote =
    workspaceMode === "direct"
      ? " [direct workspace: file edits and shell outputs applied in-place]"
      : typeof patchCount === "number"
        ? ` [patches: ${patchCount}]`
        : "";
  return { text: `Branch ${branchId} (${status})${modeNote}:\n${summary}`, isError: false };
});
