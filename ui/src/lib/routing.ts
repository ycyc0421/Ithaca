/**
 * URL routing for a one-window-per-desk app. There is exactly one route,
 * `/desk/:deskId`; everything else funnels into it.
 */

export type RouteDecision =
  | { kind: "auth"; href: string }
  | { kind: "desk"; deskId: string }
  | { kind: "root" };

export function decideRoute(pathname: string, search: string): RouteDecision {
  const params = new URLSearchParams(search);
  const token = params.get("token");
  if (token) {
    // Let the daemon trade the token for an HttpOnly cookie, then come back
    // to the same path without the token in the address bar or history.
    const next = pathname && pathname.startsWith("/") && !pathname.startsWith("//") ? pathname : "/";
    return {
      kind: "auth",
      href: `/auth/bootstrap?token=${encodeURIComponent(token)}&next=${encodeURIComponent(next)}`,
    };
  }
  const deskId = deskIdFromPath(pathname);
  if (deskId) return { kind: "desk", deskId };
  return { kind: "root" };
}

export function deskIdFromPath(pathname: string): string | null {
  const m = /^\/desk\/([^/]+)\/?$/.exec(pathname);
  if (!m || !m[1]) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

export function deskPath(deskId: string): string {
  return `/desk/${encodeURIComponent(deskId)}`;
}
