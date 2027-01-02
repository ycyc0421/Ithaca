import type { BranchRecord, Capability, WorkspaceMode } from "../contracts/types.ts";

export const WORKSPACE_WRITE_DENY = ["**/.git", "**/.git/**", "**/node_modules", "**/node_modules/**"];

export function artifactPathId(path: unknown): string | undefined {
  if (typeof path !== "string") return;
  return /^artifact:(.+)$/.exec(path)?.[1] ?? (/^ar_[0-9a-zA-Z_-]+$/.test(path) ? path : undefined);
}

export function hasStaleShellAccess(branch: BranchRecord, revokedScopes: string[]): boolean {
  if (!isIsolatedWorktree(branch.workspaceMode)) return false;
  const copiedDeny = branch.capabilities.flatMap(cap => cap.kind === "fs.read" ? cap.deny ?? [] : []);
  return revokedScopes.some(scope => scope.startsWith("path:") && !copiedDeny.includes(scope.slice(5)));
}

export function isIsolatedWorktree(mode: WorkspaceMode): boolean {
  return mode === "worktree_copy" || mode === "git_worktree";
}

// Keep relative and absolute roots in separate namespaces. Never consult cwd.
function normalize(path: string): string | undefined {
  if (!path || path.includes("\0") || path.includes("\\")) return undefined;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.pop()) return undefined;
    } else {
      parts.push(part);
    }
  }
  if (path.startsWith("/")) return "/" + parts.join("/");
  return parts.join("/") || ".";
}

function contains(root: string, path: string): boolean {
  if (root === ".") return !path.startsWith("/");
  if (root === "/") return path.startsWith("/");
  return path === root || path.startsWith(root + "/");
}

function intersectRoots(parent: string[], requested: string[], excluded: string[] = []): string[] {
  const roots = new Set<string>();
  const revoked = excluded.map(normalize);
  const children = requested.map(normalize);
  for (const base of parent.map(normalize)) {
    if (!base) continue;
    for (const child of children) {
      if (!child) continue;
      const root = contains(base, child) ? child : contains(child, base) ? base : undefined;
      if (!root) continue;
      // Write and commit grants cannot express exceptions under a wider root.
      if (revoked.some(path => path && (contains(path, root) || contains(root, path)))) continue;
      roots.add(root);
    }
  }
  return [...roots];
}

function union(a: string[] = [], b: string[] = []): string[] {
  return [...new Set([...a, ...b])];
}

export function intersectCapability(
  parent: Capability,
  requested: Capability,
  workspaceMode: WorkspaceMode,
  revokedPaths: string[],
  decrementForkDepth = true,
): Capability | undefined {
  const { kind } = parent;
  switch (kind) {
    case "fs.read": {
      if (requested.kind !== kind) return;
      const roots = intersectRoots(parent.roots, requested.roots);
      const deny = union(union(parent.deny, requested.deny), revokedPaths);
      if (roots.length) return { kind, roots, deny };
      return;
    }
    case "fs.write": {
      if (requested.kind !== kind) return;
      // Worktree writes are checked per path at authorization and again at harvest.
      const roots = intersectRoots(parent.roots, requested.roots, isIsolatedWorktree(workspaceMode) ? [] : revokedPaths);
      const direct = workspaceMode !== "virtual_overlay" &&
        parent.mode === "direct" && requested.mode === "direct";
      if (roots.length) return { kind, roots, mode: direct ? "direct" : "stage_patch" };
      return;
    }
    case "exec.bash": {
      if (requested.kind !== kind || workspaceMode === "virtual_overlay") return;
      const requestedAllow = requested.allow;
      let allow: string[] | undefined;
      if (parent.allow && requestedAllow) {
        allow = requestedAllow.filter((reqPattern) =>
          parent.allow!.some((parentPattern) =>
            parentPattern === reqPattern ||
            (parentPattern.includes("*") && !reqPattern.includes("*") && matchesGlob(reqPattern, parentPattern))
          )
        );
      } else {
        allow = parent.allow ?? requestedAllow;
      }
      return {
        kind,
        network: parent.network && requested.network,
        deny: union(parent.deny, requested.deny),
        ...(allow && { allow: [...allow] }),
      };
    }
    case "branch.fork": {
      if (requested.kind !== kind) return;
      const parentCeiling = decrementForkDepth ? parent.maxDepth - 1 : parent.maxDepth;
      const maxDepth = Math.min(parentCeiling, requested.maxDepth);
      if (maxDepth > 0 && parent.allowedRoles.includes("work") && requested.allowedRoles.includes("work")) {
        return { kind, allowedRoles: ["work"], maxDepth };
      }
      return;
    }
    case "commit.workspace": {
      if (requested.kind !== kind) return;
      const roots = intersectRoots(parent.roots, requested.roots, revokedPaths);
      if (roots.length) return { kind, roots };
      return;
    }
    case "commit.memory": {
      if (requested.kind !== kind) return;
      const scopes = parent.scopes.filter(scope => requested.scopes.includes(scope));
      if (scopes.length) return { kind, scopes, autoApprove: parent.autoApprove && requested.autoApprove };
    }
  }
}

// An asterisk matches any run of characters. Treat all other characters literally.
function matchesGlob(value: string, pattern: string): boolean {
  const candidates = pattern.startsWith("**/") ? [pattern, pattern.slice(3)] : [pattern];
  return candidates.some((candidate) => {
    const parts = candidate.split("*");
    const first = parts.shift()!;
    const last = parts.pop() ?? "";
    if (!value.startsWith(first) || !value.endsWith(last)) return false;
    let offset = first.length;
    for (const part of parts) {
      const next = value.indexOf(part, offset);
      if (next < 0) return false;
      offset = next + part.length;
    }
    return offset <= value.length - last.length;
  });
}

export function isPathRevoked(path: string | null, revokedScopes: string[]): boolean {
  if (!path) return false;
  const denied = revokedScopes.filter(scope => scope.startsWith("path:")).map(scope => scope.slice(5));
  if (!denied.length) return false;
  return path.split("\n").some(entry => entry.length > 0 && !allowsPath(entry, [".", "/"], denied));
}

export function allowsPath(path: unknown, roots: string[], deny: string[]): boolean {
  const target = typeof path === "string" ? normalize(path) : undefined;
  if (!target) return false;
  const normalizedRoots = roots.map(normalize).filter((r): r is string => Boolean(r));
  if (!normalizedRoots.some(root => contains(root, target))) return false;
  return !deny.some(pattern => {
    const prefix = normalize(pattern);
    if (!prefix) return false;
    if (contains(prefix, target)) return true;
    if (prefix.endsWith("/**") && prefix.length > 3 && contains(prefix.slice(0, -3), target)) return true;
    return prefix.includes("*") && matchesGlob(target, prefix);
  });
}

const SHELL_META_RE = /[;&|`$<>\r\n]/;

export function allowsCommand(command: unknown, capability: Extract<Capability, { kind: "exec.bash" }>): boolean {
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) return false;
  const text = command.trim();
  if (capability.deny?.some(pattern =>
    pattern.includes("*") ? matchesGlob(text, pattern) : text.includes(pattern)
  )) return false;
  if (!capability.allow) return true;
  if (SHELL_META_RE.test(text)) return false;
  return capability.allow.some(pattern =>
    pattern.includes("*") ? matchesGlob(text, pattern) : text === pattern || text.startsWith(pattern + " ")
  );
}
