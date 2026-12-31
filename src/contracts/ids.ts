import { createHash } from "node:crypto";
import { uuidv7 } from "@earendil-works/pi-ai";
import { estimateTextAndImageContentTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { Context, ImageContent, Message } from "@earendil-works/pi-ai";

export type IdPrefix =
  | "id"
  | "sf"
  | "br"
  | "an"
  | "ev"
  | "ti"
  | "ar"
  | "ib"
  | "pr"
  | "pi"
  | "rc"
  | "mc"
  | "ln"
  | "rn";

export function newId(prefix: IdPrefix): string {
  return `${prefix}_${uuidv7()}`;
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function sortDeep(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sortDeep);
  }
  const out: Record<string, unknown> = {};
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    const v = record[key];
    if (v !== undefined) {
      out[key] = sortDeep(v);
    }
  }
  return out;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

export function requestFingerprint(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function estimateTokens(text: string): number {
  // Twelfths of a token keep mixed strings exact until the final rounding.
  let units = text.length * 3;
  for (const _ of text.matchAll(/[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/g)) {
    units += 5;
  }
  return Math.ceil(units / 12);
}

function wireMessage(message: Message, images: ImageContent[]) {
  if (message.role === "assistant") {
    const content = message.content.map(block =>
      block.type === "thinking" ? { type: block.type, thinking: block.thinking } : block);
    return { role: message.role, content };
  }
  if (message.role === "toolResult") {
    const { role, toolCallId, toolName, content, isError } = message;
    const blocks = content.map(block => {
      if (block.type !== "image") return block;
      images.push(block);
      return { type: block.type, mimeType: block.mimeType };
    });
    return { role, toolCallId, toolName, content: blocks, isError };
  }
  const { timestamp, ...wire } = message;
  return wire;
}

/** Estimate billed content without altering replay messages or filtering tool arguments. */
export function estimateWireTokens(input: Context | Message): number {
  const images: ImageContent[] = [];
  const wire = "messages" in input
    ? {
        ...input,
        ...(input.tools ? { tools: input.tools.map(({ name, description, parameters }) => ({ name, description, parameters })) } : {}),
        messages: input.messages.map(message => wireMessage(message, images)),
      }
    : wireMessage(input, images);
  return estimateTokens(canonicalJson(wire)) + estimateTextAndImageContentTokens(images);
}
