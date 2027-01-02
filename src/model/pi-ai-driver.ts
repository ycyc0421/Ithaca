import { setTimeout as delay } from "node:timers/promises";
import { clampThinkingLevel, type Api, type Model, type Models, type ThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelCallInput, ModelCallResult, ModelDriver } from "../contracts/interfaces.ts";
import type { AvailableModelInfo, ModelRef, ReasoningEffort } from "../contracts/types.ts";
import { describeModel } from "../config/models.ts";

/**
 * Resolve a requested thinking depth against what the model is configured to accept: pi-ai's
 * `clampThinkingLevel` picks the nearest supported level; non-reasoning models and `off` send none.
 */
export function resolveReasoning(model: Model<Api>, effort: ReasoningEffort | undefined): ThinkingLevel | undefined {
  if (!effort || !model.reasoning) return undefined;
  const level = clampThinkingLevel(model, effort);
  return level === "off" ? undefined : level;
}

const retryDelays = [1_000, 3_000, 7_000, 15_000, 25_000];

export function isContextOverflow(error: unknown): boolean {
  const detail = error && typeof error === "object" ? error : undefined;
  if (detail && "status" in detail && Number(detail.status) === 413) return true;
  const message = detail && "message" in detail ? detail.message : error;
  const code = detail && "code" in detail ? detail.code : "";
  return /context_length_exceeded|maximum context length|exceeds the context window|exceeds the maximum number of tokens|token count exceeds|prompt is too long|too many tokens|request entity too large|\b413\b/i
    .test(`${code} ${message}`);
}

const transientStatus = new Set([408, 429, 500, 502, 503, 504, 529]);

function isTransient(error: unknown): boolean {
  if (isContextOverflow(error)) return false;
  const detail = error && typeof error === "object" ? error : undefined;
  if (detail && "name" in detail && detail.name === "AbortError") return false;
  const message = String(detail && "message" in detail ? detail.message : error);
  if (/invalid[ _]prompt|usage[ _]policy|policy[ _]violation|content[ _]filter|invalid[ _]request/i.test(message)) return false;
  if (/insufficient_quota|quota exceeded|billing|\b(?:400|401|403|404)\b/i.test(message)) return false;
  const status = detail && "status" in detail ? detail.status : message.match(/\b[45]\d\d\b/)?.[0];
  if (status != null) return transientStatus.has(Number(status));
  const code = detail && "code" in detail ? String(detail.code) : "";
  const transport = /ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR|socket hang up|fetch failed|\bnetwork\b/i;
  const upstream = /server_error|stream ended before|before a terminal response|ended before it was complete|\bincomplete\b|overloaded|rate[ _-]limit|too many requests/i;
  return transport.test(message) || transport.test(code) || upstream.test(message);
}

export class PiAiModelDriver implements ModelDriver {
  private readonly models: Models;
  private readonly defaultReasoningEffort?: ReasoningEffort;

  private readonly delays?: readonly number[];

  constructor(models: Models, defaultReasoningEffort?: ReasoningEffort, delays?: readonly number[]) {
    this.delays = delays;
    this.models = models;
    this.defaultReasoningEffort = defaultReasoningEffort;
  }

  getContextWindow({ provider, modelId }: ModelRef) {
    return this.models.getModel(provider, modelId)?.contextWindow;
  }

  supportsImages({ provider, modelId }: ModelRef): boolean {
    return this.models.getModel(provider, modelId)?.input?.includes("image") ?? true;
  }

  describeModel(ref: ModelRef): AvailableModelInfo | null {
    const model = this.models.getModel(ref.provider, ref.modelId);
    return model ? describeModel(model) : null;
  }

  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    const { provider, modelId } = input.modelRef;
    const model = this.models.getModel(provider, modelId);
    if (!model) throw new Error(`Model not configured: ${provider}/${modelId}`);

    for (let attempt = 0; ; attempt++) {
      input.signal?.throwIfAborted();
      const wait = (this.delays ?? retryDelays)[attempt];
      try {
        const result = await this.streamOnce(model, input);
        if (result.message.stopReason !== "error" || input.signal?.aborted ||
            wait === undefined || !isTransient(result.message.errorMessage)) return result;
      } catch (error) {
        if (input.signal?.aborted || wait === undefined || !isTransient(error)) throw error;
      }
      input.onStreamEvent?.({ type: "reset" });
      const jittered = this.delays ? wait : Math.round(wait * (0.8 + Math.random() * 0.4));
      await delay(jittered, undefined, { signal: input.signal });
    }
  }

  private async streamOnce(model: Model<Api>, input: ModelCallInput): Promise<ModelCallResult> {
    let capturedPayload: unknown;
    const reasoning = resolveReasoning(model, input.reasoningEffort ?? this.defaultReasoningEffort);
    const stream = this.models.streamSimple(model, input.projected.context, {
      signal: input.signal,
      maxRetries: 0, // The driver owns the retry budget, including errors returned in-band.
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.disableContinuation ? { disableContinuation: true } : {}),
      toolChoice: input.projected.toolChoice,
      ...(reasoning ? { reasoning } : {}),
      onPayload(payload) {
        capturedPayload = payload;
        input.onPayload?.(payload);
      },
    });

    for await (const event of stream) {
      if (!input.onStreamEvent) continue;
      if (event.type === "text_delta") {
        input.onStreamEvent({ type: "text_delta", delta: event.delta });
      } else if (event.type === "thinking_delta") {
        input.onStreamEvent({ type: "thinking_delta", delta: event.delta });
      } else if (event.type === "toolcall_start") {
        const block = event.partial.content[event.contentIndex];
        const name = block && block.type === "toolCall" ? block.name : undefined;
        input.onStreamEvent({ type: "toolcall_start", ...(name ? { name } : {}) });
      }
    }

    const message = await stream.result();
    return { message, capturedPayload };
  }
}
