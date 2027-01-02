import type { ModelCallInput } from "../src/contracts/interfaces.ts";
import { ScriptedModelDriver } from "../src/model/scripted.ts";

/** Give older scenario fixtures valid ContextView responses while keeping explicit folds intact. */
export class CompactionFixtureDriver extends ScriptedModelDriver {
  override async complete(input: ModelCallInput) {
    const result = await super.complete(input);
    if (input.role !== "compact") return result;
    const message = result.message;
    if (message.content.length !== 1 || message.content[0]?.type !== "text") return result;
    let parsed;
    try {
      parsed = JSON.parse(message.content[0].text);
    } catch {
      return result;
    }
    if (!parsed || typeof parsed.summary !== "string" || parsed.folds !== undefined) return result;
    const manifest = input.projected.compactionManifest;
    const suffix = String(input.projected.context.messages.at(-1)?.content);
    if (suffix.includes('Optional "folds"')) return result;
    const protectedId = suffix.match(/Keep the original initial user task event (\S+) verbatim/)?.[1];
    const protectedIndex = manifest?.eventIds.indexOf(protectedId ?? "") ?? -1;
    const turns = manifest?.turns ?? [];
    const foldable = turns.flatMap((turn, index) => {
      const from = manifest!.eventIds.indexOf(turn.fromEventId);
      const to = manifest!.eventIds.indexOf(turn.toEventId);
      return protectedIndex >= from && protectedIndex <= to ? [] : [index + 1];
    });
    const first = foldable[0];
    if (first === undefined) return result;
    parsed.folds = [{ fromTurn: first, toTurn: foldable.at(-1), summary: parsed.summary }];
    return { ...result, message: { ...message, content: [{ type: "text" as const, text: JSON.stringify(parsed) }] } };
  }
}
