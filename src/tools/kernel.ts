import type { JsonObject } from "@earendil-works/pi-ai";
import type { ToolRuntimeContext } from "../contracts/interfaces.ts";
import { defineTool, lines, nonempty, parameters, positive, sliceLines, strings } from "./definition.ts";

const inspectArtifact = defineTool<{ artifactId: string; offset?: number; limit?: number }>({
  name: "inspect_artifact", description: "Read artifact lines.",
  parameters: parameters({ artifactId: nonempty, ...lines }, ["artifactId"]),
}, true, ({ artifactId, offset, limit }, ctx) => {
  const text = ctx.store.readArtifactContent(artifactId);
  if (text === null) throw new Error(`Artifact not found: ${artifactId}`);
  return { text: sliceLines(text, offset, limit), isError: false, artifactRefs: [artifactId] };
});

function visible(ctx: ToolRuntimeContext, identityId: string, secrecy: string[]): boolean {
  return identityId === ctx.identity.id && secrecy.every(scope =>
    !ctx.identity.revokedScopes.includes(scope) &&
    (scope === "public" || (ctx.surface.allowedScopes.includes(scope) && ctx.branch.secrecyCeiling.includes(scope)))
  );
}

const readCard = defineTool<{ cardId: string }>({
  name: "read_card", description: "Read a memory card.",
  parameters: parameters({ cardId: nonempty }, ["cardId"]),
}, true, ({ cardId }, ctx) => {
  const card = ctx.store.getMemoryCard(cardId);
  if (!card || card.status === "revoked" || !visible(ctx, card.identityId, card.secrecy)) {
    throw new Error(`Card unavailable: ${cardId}`);
  }
  return { text: JSON.stringify(card), isError: false, taintAdded: card.secrecy };
});

const searchHistory = defineTool<{ query: string; limit?: number }>({
  name: "search_history", description: "Find recent matching events.",
  parameters: parameters({ query: nonempty, limit: positive }, ["query"]),
}, true, ({ query, limit = 10 }, ctx) => {
  const head = ctx.branch.headEventId;
  const matches = [];
  const taint = new Set<string>();
  const needle = query.toLowerCase();
  for (const event of head ? ctx.store.getAncestry(head).toReversed() : []) {
    if (!visible(ctx, event.identityId, event.secrecy)) continue;
    const text = JSON.stringify(event.payload);
    const index = text.toLowerCase().indexOf(needle);
    if (index < 0) continue;
    matches.push({ eventId: event.id, kind: event.kind, snippet: text.slice(Math.max(0, index - 100), index + 200) });
    for (const scope of event.secrecy) taint.add(scope);
    if (matches.length >= limit) break;
  }
  return { text: JSON.stringify(matches), isError: false, taintAdded: [...taint] };
});

const optionalId = { anyOf: [nonempty, { type: "null" }] };
const cardDraft = parameters({
  scope: { type: "string", enum: ["personal", "project", "working", "public"] },
  audienceId: nonempty, title: nonempty, body: nonempty, pinned: { type: "boolean" },
  supersedesCardId: optionalId, lineageId: optionalId, tags: strings, derivedFrom: strings,
  validUnder: { type: "object", additionalProperties: { type: "string" } },
}, ["scope", "audienceId", "title", "body"]);

const emitDigest = defineTool<JsonObject>({
  name: "emit_digest", description: "Submit a conclusion with evidence.",
  parameters: parameters({
    conclusion: nonempty, evidenceRefs: strings,
    proposedCards: { type: "array", items: cardDraft }, openRisks: strings,
  }, ["conclusion", "evidenceRefs"]),
}, false, args => ({ text: JSON.stringify(args), isError: false }));

const emitCompact = defineTool<JsonObject>({
  name: "emit_compact", description: "Submit a checkpoint summary.",
  parameters: parameters({
    summary: nonempty, activeConstraints: strings, openQuestions: strings, coveredThroughEventId: nonempty,
  }, ["summary", "activeConstraints", "openQuestions"]),
}, false, args => ({ text: JSON.stringify(args), isError: false }));

export const kernelTools = [inspectArtifact, readCard, searchHistory, emitDigest, emitCompact];
