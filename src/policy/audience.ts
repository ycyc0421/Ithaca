import type { SurfaceRecord } from "../contracts/types.ts";

export function matchesAudience(audienceId: string, surface: SurfaceRecord): boolean {
  return audienceId === "public" || audienceId === surface.id || audienceId === `audience:${surface.id}`;
}
