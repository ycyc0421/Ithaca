import type { ToolRuntimeContext } from "../contracts/interfaces.ts";
import { defineTool, nonempty, parameters, strings } from "./definition.ts";

type ForkArgs = Parameters<NonNullable<ToolRuntimeContext["onForkRequest"]>>[0];

export const forkTool = defineTool<ForkArgs>({
  name: "fork",
  description: "Isolate multi-step investigations or file edits in a copy-on-write branch. Edits form a reviewable proposal outside the main chat.",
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
  const { branchId, status } = await ctx.onForkRequest(args);
  return { text: `Branch ${branchId} started (${status}).`, isError: false };
});
