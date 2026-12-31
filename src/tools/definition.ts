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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaAllowsNull(node: unknown): boolean {
  if (!isPlainObject(node)) return false;
  if (node.type === "null" || (Array.isArray(node.type) && node.type.includes("null"))) return true;
  if ((Object.hasOwn(node, "const") && node.const === null) || (Array.isArray(node.enum) && node.enum.includes(null))) {
    return true;
  }
  if (Array.isArray(node.anyOf) && node.anyOf.some(schemaAllowsNull)) return true;
  return Array.isArray(node.oneOf) && node.oneOf.some(schemaAllowsNull);
}

function findSingleBranch(
  schema: Record<string, unknown>,
  predicate: (branch: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = schema[key];
    if (!Array.isArray(branches)) continue;
    const matches = branches.filter((branch): branch is Record<string, unknown> => isPlainObject(branch) && predicate(branch));
    if (matches.length === 1) return matches[0];
  }
  return undefined;
}

export function stripNullOptionalArgs<T>(schema: unknown, args: T): T {
  if (!isPlainObject(schema)) return args;
  if (isPlainObject(args)) {
    const objSchema = schema.type === "object" || isPlainObject(schema.properties)
      ? schema
      : findSingleBranch(schema, branch => branch.type === "object" || isPlainObject(branch.properties));
    if (!objSchema) return args;
    const required = new Set(
      Array.isArray(objSchema.required) ? objSchema.required.filter((key): key is string => typeof key === "string") : [],
    );
    const properties = isPlainObject(objSchema.properties) ? objSchema.properties : {};
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
      const propSchema = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (value === null) {
        if (propSchema !== undefined && !required.has(key) && !schemaAllowsNull(propSchema)) continue;
        Object.defineProperty(out, key, { value: null, enumerable: true, writable: true, configurable: true });
      } else if (propSchema !== undefined) {
        Object.defineProperty(out, key, {
          value: stripNullOptionalArgs(propSchema, value),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
      }
    }
    return out as T;
  }
  if (Array.isArray(args)) {
    const arrSchema = isPlainObject(schema.items)
      ? schema
      : findSingleBranch(schema, branch => branch.type === "array" || isPlainObject(branch.items));
    if (arrSchema && isPlainObject(arrSchema.items)) {
      return args.map((item) => stripNullOptionalArgs(arrSchema.items, item)) as T;
    }
  }
  return args;
}

export function defineTool<Args>(
  tool: Tool,
  replaySafe: boolean,
  run: (args: Args, ctx: ToolRuntimeContext) => ToolExecutionResult | Promise<ToolExecutionResult>,
): ToolDefinition {
  const effectiveTool: Tool = tool.constrainedSampling !== undefined
    ? tool
    : { ...tool, constrainedSampling: { type: "json_schema", strict: "prefer" } };
  return {
    tool: effectiveTool, replaySafe,
    async execute(args, ctx) {
      try {
        const cleaned = stripNullOptionalArgs(effectiveTool.parameters, args);
        const validated: Args = validateToolArguments(effectiveTool, {
          type: "toolCall", id: effectiveTool.name, name: effectiveTool.name, arguments: cleaned,
        });
        // Dispatch exactly what the policy engine authorized, without pi-ai coercions.
        if (!isDeepStrictEqual(cleaned, validated)) throw new Error(`Invalid argument types for ${effectiveTool.name}`);
        return await run(validated, ctx);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { text: message.split("\n\nReceived arguments:")[0]!, isError: true };
      }
    },
  };
}
