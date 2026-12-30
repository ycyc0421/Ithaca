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

export class PiAiModelDriver implements ModelDriver {
  private readonly models: Models;

  constructor(models: Models) {
    this.models = models;
  }

  describeModel(ref: ModelRef): AvailableModelInfo | null {
    const model = this.models.getModel(ref.provider, ref.modelId);
    return model ? describeModel(model) : null;
  }

  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    const { provider, modelId } = input.modelRef;
    const model = this.models.getModel(provider, modelId);
    if (!model) throw new Error(`Model not configured: ${provider}/${modelId}`);

    let capturedPayload: unknown;
    const reasoning = resolveReasoning(model, input.reasoningEffort);
    const stream = this.models.streamSimple(model, input.projected.context, {
      signal: input.signal,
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
