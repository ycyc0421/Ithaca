import type { ToolRuntimeContext } from "../contracts/interfaces.ts";
import { defineTool, nonempty, parameters, strings } from "./definition.ts";

type ForkArgs = Parameters<NonNullable<ToolRuntimeContext["onForkRequest"]>>[0];

export const forkTool = defineTool<ForkArgs>({
  name: "fork",
  description: "Run a focused child branch and return its report. Skip for simple tasks; use from='here' to isolate noisy exploration or edits, or from='turn_start' (readOnly=true) to audit nontrivial work against the original request with fresh eyes.",
  parameters: parameters({
    goal: { ...nonempty, description: "Task and expected result." },
    from: { type: "string", enum: ["here", "turn_start", "current"], description: "Conversation boundary. Defaults to here." },
    readOnly: { type: "boolean", description: "Report only. Defaults to true for turn_start, false otherwise." },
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
  if (args.readOnly ?? args.from === "turn_start") modeNote = " [read-only]";
  else if (workspaceMode === "direct") modeNote = " [direct workspace: file edits and shell outputs applied in-place]";
  else if (typeof patchCount === "number") modeNote = ` [patches: ${patchCount}]`;
  return {
    text: `Branch ${branchId} (${status})${modeNote}:\n${summary || "(empty report)"}`, isError: false,
    artifactRefs: artifactId ? [artifactId] : [], taintAdded,
  };
});
