import type { Models } from "@earendil-works/pi-ai";
import type { ModelCallInput, ModelCallResult, ModelDriver } from "../contracts/interfaces.ts";
import type { ReasoningEffort } from "../contracts/types.ts";

export class PiAiModelDriver implements ModelDriver {
  private readonly models: Models;
  private readonly defaultReasoningEffort?: ReasoningEffort;

  constructor(models: Models, defaultReasoningEffort?: ReasoningEffort) {
    this.models = models;
    this.defaultReasoningEffort = defaultReasoningEffort;
  }

  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    const { provider, modelId } = input.modelRef;
    const model = this.models.getModel(provider, modelId);
    if (!model) throw new Error(`Model not configured: ${provider}/${modelId}`);

    const reasoning = input.reasoningEffort ?? this.defaultReasoningEffort;
    let capturedPayload: unknown;
    const stream = this.models.streamSimple(model, input.projected.context, {
      signal: input.signal,
      toolChoice: input.projected.toolChoice,
      ...(reasoning && reasoning !== "off" ? { reasoning } : {}),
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
