import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import type { ModelCallInput, ModelCallResult, ModelDriver } from "../contracts/interfaces.ts";
import type { BranchRole } from "../contracts/types.ts";

type AssistantOptions = Partial<Omit<AssistantMessage, "role" | "content">>;
type ScriptMatcher = (input: ModelCallInput) => AssistantMessage | Promise<AssistantMessage>;
export type ScriptedResponse = AssistantMessage | ScriptMatcher;

export function assistantText(text: string, opts: AssistantOptions = {}): AssistantMessage {
  return structuredClone({ ...fauxAssistantMessage(text, { timestamp: 0 }), ...opts });
}

export function assistantToolCalls(
  calls: Array<{ id?: string; name: string; arguments: JsonObject }>,
  opts: AssistantOptions = {},
): AssistantMessage {
  const content = calls.map((call, index) =>
    fauxToolCall(call.name, call.arguments, { id: call.id ?? `call_${index + 1}` }),
  );
  return structuredClone({
    ...fauxAssistantMessage(content, { timestamp: 0 }), ...opts, stopReason: "toolUse",
  });
}

export class ScriptedModelDriver implements ModelDriver {
  readonly capturedCalls: ModelCallInput[] = [];
  private readonly queues = new Map<string, ScriptedResponse[]>();
  private readonly matcher?: ScriptMatcher;

  constructor(script: ScriptedResponse[] | ScriptMatcher = []) {
    if (typeof script === "function") this.matcher = script;
    else this.enqueue(...script);
  }

  private append(key: string, responses: ScriptedResponse[]): this {
    const queue = this.queues.get(key) ?? [];
    queue.push(...responses);
    this.queues.set(key, queue);
    return this;
  }

  enqueue(...responses: ScriptedResponse[]): this {
    return this.append("default", responses);
  }

  enqueueForRole(role: BranchRole, ...responses: ScriptedResponse[]): this {
    return this.append(`role:${role}`, responses);
  }

  enqueueForBranch(branchId: string, ...responses: ScriptedResponse[]): this {
    return this.append(`branch:${branchId}`, responses);
  }

  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    const { branch, projected, modelRef } = input;
    this.capturedCalls.push({ ...input, ...structuredClone({ branch, projected, modelRef }) });
    input.signal?.throwIfAborted();
    const capturedPayload = structuredClone({ ...projected.context, toolChoice: projected.toolChoice });
    input.onPayload?.(capturedPayload);
    const step = this.queues.get(`branch:${branch.id}`)?.shift()
      ?? this.queues.get(`role:${input.role ?? branch.role}`)?.shift()
      ?? this.queues.get("default")?.shift()
      ?? this.matcher;
    if (!step) throw new Error(`No scripted response for ${branch.role} branch ${branch.id}`);
    const message = typeof step === "function" ? await step(input) : step;
    input.signal?.throwIfAborted();
    if (input.onStreamEvent) {
      for (const block of message.content) {
        if (block.type === "thinking" && block.thinking) {
          input.onStreamEvent({ type: "thinking_delta", delta: block.thinking });
        } else if (block.type === "text" && block.text) {
          input.onStreamEvent({ type: "text_delta", delta: block.text });
        } else if (block.type === "toolCall") {
          input.onStreamEvent({ type: "toolcall_start", name: block.name });
        }
      }
    }
    return { message: structuredClone(message), capturedPayload };
  }
}
