import { isDeepStrictEqual } from "node:util";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { Tool } from "@earendil-works/pi-ai";
import type { ToolDefinition, ToolExecutionResult, ToolRuntimeContext } from "../contracts/interfaces.ts";

export const nonempty = { type: "string", minLength: 1 };
export const strings = { type: "array", items: nonempty };
export const positive = { type: "integer", minimum: 1 };
export const lines = {
  offset: { ...positive, description: "First line (1-based)." },
  limit: { ...positive, description: "Maximum lines." },
};

export function sliceLines(text: string, offset = 1, limit?: number): string {
  if (offset === 1 && limit === undefined) return text;
  const start = offset - 1;
  return text.split("\n").slice(start, limit === undefined ? undefined : start + limit).join("\n");
}

export function parameters(properties: Record<string, object>, required: string[]) {
  return { type: "object", properties, required, additionalProperties: false };
}

export function defineTool<Args>(
  tool: Tool,
  replaySafe: boolean,
  run: (args: Args, ctx: ToolRuntimeContext) => ToolExecutionResult | Promise<ToolExecutionResult>,
): ToolDefinition {
  return {
    tool, replaySafe,
    async execute(args, ctx) {
      try {
        const validated: Args = validateToolArguments(tool, {
          type: "toolCall", id: tool.name, name: tool.name, arguments: args,
        });
        // Dispatch exactly what the policy engine authorized, without pi-ai coercions.
        if (!isDeepStrictEqual(args, validated)) throw new Error(`Invalid argument types for ${tool.name}`);
        return await run(validated, ctx);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { text: message.split("\n\nReceived arguments:")[0]!, isError: true };
      }
    },
  };
}
