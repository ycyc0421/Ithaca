import type { ToolRuntimeContext } from "../contracts/interfaces.ts";
import { defineTool, nonempty, parameters, strings } from "./definition.ts";

type ForkArgs = Parameters<NonNullable<ToolRuntimeContext["onForkRequest"]>>[0];

export const forkTool = defineTool<ForkArgs>({
  name: "fork", description: "Start a work branch.",
  parameters: parameters({
    goal: nonempty, scopePaths: strings,
    mode: { type: "string", enum: ["background", "foreground"] },
  }, ["goal"]),
}, false, async (args, ctx) => {
  if (!ctx.onForkRequest) throw new Error("Forking is unavailable.");
  const { branchId, status } = await ctx.onForkRequest(args);
  return { text: `Branch ${branchId} started (${status}).`, isError: false };
});
