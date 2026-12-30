import type { BranchRecord, EventRecord, MemoryCardRecord, RevocationPayload, SurfaceRecord } from "../contracts/types.ts";

type Audience = Pick<SurfaceRecord, "id" | "audienceKind">;

export function canonicalAudienceId(surface: Audience): string {
  return surface.audienceKind === "private" ? "audience:private" : `audience:${surface.id}`;
}

export function sharesInbox(a: SurfaceRecord, b: SurfaceRecord) {
  return a.identityId === b.identityId && (a.id === b.id ||
    (a.audienceKind === "private" && b.audienceKind === "private"));
}

export function isPrivateAudience(audienceId: string) {
  return /^(?:audience:)?private(?::|$)/.test(audienceId);
}

export function branchSecrecy(branch: BranchRecord) {
  return branch.taint.length ? branch.taint : branch.secrecyCeiling;
}

export function revocationForSurface(surface: SurfaceRecord, payload: RevocationPayload): RevocationPayload {
  if (surface.audienceKind === "private") return payload;
  const revokedScopes = payload.revokedScopes.filter(scope =>
    !isPrivateAudience(scope) && surface.allowedScopes.includes(scope) &&
    (!scope.startsWith("path:") || !!surface.workspaceRoot));
  if (revokedScopes.length === payload.revokedScopes.length) return payload;
  return { revokedScopes, policyVersion: payload.policyVersion };
}

// Older databases can contain identity-wide revocations, including copies in split histories.
export function eventForSurface(surface: SurfaceRecord, event: EventRecord): EventRecord {
  if (surface.audienceKind === "private") return event;
  const { payload } = event;
  if (event.kind === "revocation" && "revokedScopes" in payload) {
    return { ...event, payload: revocationForSurface(surface, payload) };
  }
  if (event.kind === "carry" && "originalKind" in payload && payload.originalKind === "revocation") {
    return { ...event, payload: { ...payload, text: "Policy updated" } };
  }
  return event;
}

export function matchesAudience(audienceId: string, surface: Audience): boolean {
  if (audienceId === "public") return true;
  if (isPrivateAudience(audienceId)) return surface.audienceKind === "private";
  return audienceId === surface.id || audienceId === `audience:${surface.id}`;
}

export function matchesWorkspace(card: Pick<MemoryCardRecord, "scope" | "workspaceKey">, workspaceKey?: string) {
  if (card.scope === "project" || card.scope === "working") {
    return workspaceKey !== undefined && card.workspaceKey === workspaceKey;
  }
  return card.workspaceKey == null || card.workspaceKey === workspaceKey;
}
