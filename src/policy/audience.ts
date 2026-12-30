import type { MemoryCardRecord, SurfaceRecord } from "../contracts/types.ts";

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
