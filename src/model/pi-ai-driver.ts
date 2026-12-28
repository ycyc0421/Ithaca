import type { Models } from "@earendil-works/pi-ai";
import type { ModelCallInput, ModelCallResult, ModelDriver } from "../contracts/interfaces.ts";

export class PiAiModelDriver implements ModelDriver {
  private readonly models: Models;

  constructor(models: Models) {
    this.models = models;
  }

  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    const { provider, modelId } = input.modelRef;
    const model = this.models.getModel(provider, modelId);
    if (!model) throw new Error(`Model not configured: ${provider}/${modelId}`);

    let capturedPayload: unknown;
    const message = await this.models.completeSimple(model, input.projected.context, {
      signal: input.signal,
      toolChoice: input.projected.toolChoice,
      onPayload(payload) {
        capturedPayload = payload;
        input.onPayload?.(payload);
      },
    });
    return { message, capturedPayload };
  }
}
