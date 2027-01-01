import { isAbsolute, relative, resolve, sep } from "node:path";
import type { JsonObject } from "@earendil-works/pi-ai";
import { PolicyDeniedError } from "../contracts/interfaces.ts";
import type { Capability } from "../contracts/types.ts";
import { allowsPath } from "../policy/capabilities.ts";
import { stripNullOptionalArgs } from "../tools/definition.ts";

export const FILE_PATH_TOOLS = new Set(["read", "write", "edit", "ls", "find", "grep"]);

/**
 * Recursively remove `key: null` entries for optional properties whose schema
 * does not explicitly permit `null`, while preserving `null` on required or
 * explicitly nullable properties so validation still catches real errors.
 */
export function stripNullOptionalToolArgs(parametersSchema: unknown, args: JsonObject): JsonObject {
  return stripNullOptionalArgs(parametersSchema, args);
}

function relativeWithinRoot(target: string, root: string): string | undefined {
  const rel = relative(resolve(root), resolve(target));
  if (!rel || rel === ".") return ".";
  if (rel === ".." || rel.startsWith(".." + sep) || rel.startsWith("../") || isAbsolute(rel)) {
    return undefined;
  }
  return rel.split("\\").join("/");
}

function collectLogicalRoots(
  logicalWorkspaceRoot: string | readonly string[] | null | undefined,
  excludeRoot?: string,
): string[] {
  const rawList = typeof logicalWorkspaceRoot === "string"
    ? [logicalWorkspaceRoot]
    : Array.isArray(logicalWorkspaceRoot)
      ? logicalWorkspaceRoot
      : [];
  const excluded = excludeRoot ? resolve(excludeRoot) : null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    if (typeof item !== "string" || item.trim().length === 0) continue;
    const resolved = resolve(item);
    if (resolved === excluded || seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

/**
 * Map absolute file-tool paths inside the branch's physical root or the task's
 * logical workspace root(s) to workspace-relative paths so isolated worktree
 * branches read/write their own copy instead of failing or touching the parent.
 */
export function normalizeFileToolArgs(
  toolName: string,
  args: JsonObject,
  branchRoot: string,
  logicalWorkspaceRoot?: string | readonly string[] | null,
): { effectiveArgs: JsonObject; externalAbsolutePath?: string } {
  if (toolName === "branch" && Array.isArray(args.paths)) {
    const logicalRoots = collectLogicalRoots(logicalWorkspaceRoot, branchRoot);
    const mappedPaths = args.paths.map((item) => {
      if (typeof item !== "string") return item;
      const trimmed = item.trim();
      if (!trimmed) return item;
      if (isAbsolute(trimmed)) {
        const branchRel = relativeWithinRoot(trimmed, branchRoot);
        if (branchRel !== undefined && branchRel !== ".") return branchRel;
        for (const logicalRoot of logicalRoots) {
          const logicalRel = relativeWithinRoot(trimmed, logicalRoot);
          if (logicalRel !== undefined && logicalRel !== ".") return logicalRel;
        }
        return trimmed;
      }
      const stripped = trimmed.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
      if (!stripped || stripped === ".") return trimmed;
      const segments = stripped.split("/");
      if (segments.some(seg => !seg || seg === ".." || seg === ".")) return trimmed;
      return stripped;
    });
    return { effectiveArgs: { ...args, paths: mappedPaths } };
  }
  if (!FILE_PATH_TOOLS.has(toolName) || typeof args.path !== "string") {
    return { effectiveArgs: args };
  }
  const trimmed = args.path.trim();
  if (!trimmed || !isAbsolute(trimmed)) return { effectiveArgs: args };

  const branchRel = relativeWithinRoot(trimmed, branchRoot);
  if (branchRel !== undefined) {
    return { effectiveArgs: { ...args, path: branchRel } };
  }

  for (const logicalRoot of collectLogicalRoots(logicalWorkspaceRoot, branchRoot)) {
    const logicalRel = relativeWithinRoot(trimmed, logicalRoot);
    if (logicalRel !== undefined) {
      return { effectiveArgs: { ...args, path: logicalRel } };
    }
  }

  return { effectiveArgs: args, externalAbsolutePath: trimmed };
}

/**
 * Normalize model-supplied `fork({ scopePaths })` against the parent branch's
 * physical workspace root and the task's logical workspace root(s).
 * - Absolute paths inside any root (e.g. `/app/src` under `/app`) become relative (`src`).
 * - If any entry equals a workspace root (`.`) or points outside all roots (e.g. `/results`),
 *   return `undefined` so capability attenuation inherits the parent's workspace roots cleanly.
 */
export function normalizeScopePathsForWorkspace(
  scopePaths: string[] | undefined,
  branchRoot: string,
  logicalWorkspaceRoot?: string | readonly string[] | null,
): string[] | undefined {
  if (!scopePaths?.length) return undefined;
  const root = resolve(branchRoot);
  const logicalRoots = collectLogicalRoots(logicalWorkspaceRoot, root);
  const normalized = new Set<string>();
  for (const raw of scopePaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let rel: string | undefined;
    if (isAbsolute(trimmed)) {
      rel = relativeWithinRoot(trimmed, root);
      if (rel === undefined) {
        for (const logicalRoot of logicalRoots) {
          rel = relativeWithinRoot(trimmed, logicalRoot);
          if (rel !== undefined) break;
        }
      }
    } else {
      rel = relativeWithinRoot(resolve(root, trimmed), root);
    }
    if (rel === undefined || rel === ".") return undefined;
    normalized.add(rel);
  }
  return normalized.size > 0 ? [...normalized] : undefined;
}

/**
 * Normalize and policy-check `fork({ deliverPaths })` entries.
 * - `undefined` stays `undefined` (inherit all staged changes).
 * - `[]` stays `[]` (report-only scratch).
 * - Absolute paths inside `branchRoot` or `logicalWorkspaceRoot` map to relative paths.
 * - Harmless leading `./` and trailing `/` are stripped on relative paths.
 * - External paths, `..` traversal, empty internal segments, backslashes, NUL bytes,
 *   and entries outside write policy throw `PolicyDeniedError`.
 */
export function normalizeDeliverPaths(
  paths: string[] | undefined,
  capabilities: Capability[],
  deny: string[],
  roots?: { branchRoot?: string | null; logicalWorkspaceRoot?: string | readonly string[] | null },
): string[] | undefined {
  if (paths === undefined) return undefined;
  if (paths.length === 0) return [];
  const normalized = new Set<string>();
  const writeRoots = capabilities.flatMap(cap => cap.kind === "fs.write" ? cap.roots : []);
  const candidateRoots = [
    ...(typeof roots?.branchRoot === "string" && roots.branchRoot.trim().length > 0 ? [resolve(roots.branchRoot)] : []),
    ...collectLogicalRoots(roots?.logicalWorkspaceRoot, roots?.branchRoot ?? undefined),
  ];

  for (const raw of paths) {
    if (typeof raw !== "string") {
      throw new PolicyDeniedError("deliverPaths entries must stay within the workspace root: " + String(raw));
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("\\") || trimmed.includes("\0")) {
      throw new PolicyDeniedError("deliverPaths entries must stay within the workspace root: " + raw);
    }
    let candidate = trimmed;
    if (isAbsolute(candidate)) {
      let mapped: string | undefined;
      for (const root of candidateRoots) {
        const rel = relativeWithinRoot(candidate, root);
        if (rel !== undefined) {
          mapped = rel;
          break;
        }
      }
      if (mapped === undefined) {
        throw new PolicyDeniedError("deliverPaths entries must stay within the workspace root: " + raw);
      }
      candidate = mapped;
    } else {
      const stripped = candidate.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
      if (!stripped || stripped === ".") {
        candidate = ".";
      } else {
        const segments = stripped.split("/");
        if (segments.some(segment => !segment || segment === ".." || segment === ".")) {
          throw new PolicyDeniedError("deliverPaths entries must stay within the workspace root: " + raw);
        }
        candidate = stripped;
      }
    }

    if (candidate.includes("*")) {
      const segments = candidate.split("/");
      const firstGlob = segments.findIndex(segment => segment.includes("*"));
      const basePrefix = firstGlob > 0 ? segments.slice(0, firstGlob).join("/") : ".";
      if (!allowsPath(candidate, ["."], deny) || !allowsPath(basePrefix, writeRoots, deny)) {
        throw new PolicyDeniedError("deliverPaths entry is outside the branch write policy: " + candidate);
      }
    } else if (!allowsPath(candidate, writeRoots, deny)) {
      throw new PolicyDeniedError("deliverPaths entry is outside the branch write policy: " + candidate);
    }
    normalized.add(candidate);
  }
  return [...normalized];
}
