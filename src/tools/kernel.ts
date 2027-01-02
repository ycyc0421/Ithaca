import { isUtf8 } from "node:buffer";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { ToolRuntimeContext } from "../contracts/interfaces.ts";
import { eventForSurface, matchesAudience, matchesWorkspace, sharesInbox } from "../policy/audience.ts";
import { isPathRevoked } from "../policy/capabilities.ts";
import { hasRevokedCardPath } from "../policy/passive-recall.ts";
import { defineTool, lines, nonempty, parameters, positive, sliceLines, strings } from "./definition.ts";

function visible(ctx: ToolRuntimeContext, identityId: string, secrecy: string[]): boolean {
  return identityId === ctx.identity.id && secrecy.every(scope =>
    !ctx.identity.revokedScopes.includes(scope) &&
    (scope === "public" || (ctx.surface.allowedScopes.includes(scope) && ctx.branch.secrecyCeiling.includes(scope)))
  );
}

const inspectArtifact = defineTool<{ artifactId: string; offset?: number; limit?: number }>({
  name: "inspect_artifact", description: "Read artifact lines.",
  parameters: parameters({ artifactId: nonempty, ...lines }, ["artifactId"]),
}, true, ({ artifactId, offset, limit }, ctx) => {
  const artifact = ctx.store.getArtifact(artifactId);
  if (!artifact || !visible(ctx, artifact.identityId, artifact.secrecy) || isPathRevoked(artifact.path, ctx.identity.revokedScopes)) {
    throw new Error(`Artifact unavailable: ${artifactId}`);
  }
  const branch = artifact.branchId === ctx.branch.id ? ctx.branch : ctx.store.getBranch?.(artifact.branchId);
  const origin = branch?.surfaceId === ctx.surface.id ? ctx.surface : branch && ctx.store.getSurface?.(branch.surfaceId);
  if (!origin || !sharesInbox(ctx.surface, origin)) {
    throw new Error(`Artifact unavailable: ${artifactId}`);
  }
  const bytes = ctx.store.readArtifactBytes ? ctx.store.readArtifactBytes(artifactId) : null;
  if (bytes !== null && (bytes.includes(0) || !isUtf8(bytes))) {
    return {
      text: `[binary artifact: ${bytes.length} bytes, sha256 ${artifact.sha256}]`,
      isError: false,
      artifactRefs: [artifactId],
      taintAdded: artifact.secrecy,
    };
  }
  const text = bytes !== null ? bytes.toString("utf8") : ctx.store.readArtifactContent(artifactId);
  if (text === null) throw new Error(`Artifact not found: ${artifactId}`);
  const sliced = sliceLines(text, offset, limit);
  const maxBytes = ctx.identity.config.inlineReadMaxBytes ?? 4096;
  const buf = Buffer.from(sliced);
  if (buf.length <= maxBytes) {
    return { text: sliced, isError: false, artifactRefs: [artifactId], taintAdded: artifact.secrecy };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return {
    text: `${buf.toString("utf8", 0, end)}\n… [truncated to ${maxBytes} bytes; pass offset/limit to page]`,
    isError: false,
    artifactRefs: [artifactId],
    taintAdded: artifact.secrecy,
  };
});

const readCard = defineTool<{ cardId: string }>({
  name: "read_card", description: "Read a memory card.",
  parameters: parameters({ cardId: nonempty }, ["cardId"]),
}, true, ({ cardId }, ctx) => {
  const card = ctx.store.getMemoryCard(cardId);
  const allowCandidate = ctx.branch.role === "audit";
  if (
    !card ||
    card.status === "revoked" ||
    (!allowCandidate && card.status === "candidate") ||
    !matchesAudience(card.audienceId, ctx.surface) ||
    !matchesWorkspace(card, ctx.surface.workspaceRoot ?? undefined) ||
    hasRevokedCardPath(card, ctx.identity.revokedScopes) ||
    !visible(ctx, card.identityId, card.secrecy)
  ) {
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
    const text = JSON.stringify(eventForSurface(ctx.surface, event).payload);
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
    folds: { type: "array", minItems: 1, items: parameters({
      fromTurn: positive, toTurn: positive, summary: nonempty,
    }, ["fromTurn", "toTurn", "summary"]) },
  }, ["summary", "activeConstraints", "openQuestions", "folds"]),
}, false, args => ({ text: JSON.stringify(args), isError: false }));

export const kernelTools = [inspectArtifact, readCard, searchHistory, emitDigest, emitCompact];
