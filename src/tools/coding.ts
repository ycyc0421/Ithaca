import { execFile } from "node:child_process";
import type {
  ToolExecutionResult, ToolRuntimeContext, WorkspaceWriteResult,
} from "../contracts/interfaces.ts";
import { allowsCommand, allowsPath, intersectCapability } from "../policy/capabilities.ts";
import { defineTool, lines, nonempty, parameters, positive, sliceLines } from "./definition.ts";

function buildReadPathFilter(ctx: ToolRuntimeContext): (relativePath: string) => boolean {
  const revokedPaths = ctx.identity.revokedScopes
    .filter((tag) => tag.startsWith("path:"))
    .map((tag) => tag.slice(5));
  const effectiveReadCaps: Array<{ roots: string[]; deny: string[] }> = [];
  for (const grant of ctx.identity.defaultCapabilities) {
    if (grant.kind !== "fs.read") continue;
    for (const req of ctx.branch.capabilities) {
      if (req.kind !== "fs.read") continue;
      const merged = intersectCapability(grant, req, ctx.branch.workspaceMode, revokedPaths, false);
      if (merged && merged.kind === "fs.read") {
        effectiveReadCaps.push({ roots: merged.roots, deny: merged.deny ?? [] });
      }
    }
  }
  return (relativePath: string) =>
    effectiveReadCaps.some((cap) => allowsPath(relativePath, cap.roots, cap.deny));
}

function output(ctx: ToolRuntimeContext, text: string, isError: boolean, path?: string): ToolExecutionResult {
  const max = ctx.identity.config.inlineReadMaxBytes ?? 24_576;
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return { text, isError };

  const artifact = ctx.store.createArtifact({
    identityId: ctx.identity.id, branchId: ctx.branch.id, kind: "tool_output",
    path, content: text, secrecy: ctx.branch.taint, evidenceKind: "tool_observation",
  });
  const size = Math.max(1, Math.floor(max / 2));
  // Keep both cuts on UTF-8 boundaries.
  let end = size;
  let start = bytes.length - size;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  const head = bytes.toString("utf8", 0, end);
  const tail = bytes.toString("utf8", start);
  return {
    text: `${head}\n…\n${tail}\n[artifact: ${artifact.id}]`,
    artifactRefs: [artifact.id], isError,
  };
}

const read = defineTool<{ path: string; offset?: number; limit?: number }>({
  name: "read", description: "Read file lines.",
  parameters: parameters({ path: nonempty, ...lines }, ["path"]),
}, true, ({ path, offset, limit }, ctx) => {
  const filterPath = buildReadPathFilter(ctx);
  if (ctx.skillContent !== undefined) {
    if (!filterPath(path)) throw new Error(`Read denied: ${path}`);
    return output(ctx, sliceLines(ctx.skillContent, offset, limit), false, path);
  }
  const image = ctx.workspace.readImageFile?.(path, filterPath);
  if (image) {
    const { relativePath, mimeType, base64Data, byteLength } = image;
    return {
      text: `Read image ${relativePath} (${mimeType}, ${byteLength} bytes).`,
      images: [{ type: "image", data: base64Data, mimeType }],
      isError: false,
      updatedOverlay: ctx.workspace.getOverlay(),
    };
  }
  const { content } = ctx.workspace.readFile(path, filterPath);
  return {
    ...output(ctx, sliceLines(content, offset, limit), false, path),
    updatedOverlay: ctx.workspace.getOverlay(),
  };
});

const ls = defineTool<{ path?: string; limit?: number; showHidden?: boolean }>({
  name: "ls", description: "List directory entries.",
  parameters: parameters({
    path: { type: "string" },
    limit: { ...positive, maximum: 1000 },
    showHidden: { type: "boolean" },
  }, []),
}, true, ({ path, limit, showHidden }, ctx) => {
  const res = ctx.workspace.listDir(path, {
    limit,
    showHidden,
    filterPath: buildReadPathFilter(ctx),
  });
  if (!res.entries.length) {
    return { text: `(empty directory: ${res.relativePath})`, isError: false };
  }
  const rows = res.entries.map((entry) => {
    const suffix = entry.kind === "dir" ? "/" : "";
    const tag = entry.staged ? " [staged]" : "";
    return `${entry.name}${suffix}${tag}`;
  });
  if (res.truncated) rows.push("… (truncated)");
  return output(ctx, rows.join("\n"), false, res.relativePath);
});

const find = defineTool<{ pattern?: string; path?: string; limit?: number; showHidden?: boolean }>({
  name: "find", description: "Find files by glob pattern.",
  parameters: parameters({
    pattern: { type: "string" },
    path: { type: "string" },
    limit: { ...positive, maximum: 1000 },
    showHidden: { type: "boolean" },
  }, []),
}, true, ({ pattern, path, limit, showHidden }, ctx) => {
  const res = ctx.workspace.findFiles({
    pattern,
    path,
    limit,
    showHidden,
    filterPath: buildReadPathFilter(ctx),
  });
  if (!res.files.length) return { text: "(no matching files)", isError: false };
  const rows = [...res.files];
  if (res.truncated) rows.push("… (truncated)");
  return output(ctx, rows.join("\n"), false, path ?? ".");
});

const grep = defineTool<{
  pattern: string;
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  limit?: number;
}>({
  name: "grep", description: "Search file contents by regex or literal text.",
  parameters: parameters({
    pattern: nonempty,
    path: { type: "string" },
    glob: { type: "string" },
    ignoreCase: { type: "boolean" },
    literal: { type: "boolean" },
    limit: { ...positive, maximum: 500 },
  }, ["pattern"]),
}, true, ({ pattern, path, glob, ignoreCase, literal, limit }, ctx) => {
  const res = ctx.workspace.grepFiles({
    pattern,
    path,
    glob,
    ignoreCase,
    literal,
    limit,
    filterPath: buildReadPathFilter(ctx),
  });
  if (!res.matches.length) {
    return { text: `(no matches across ${res.filesSearched} file(s))`, isError: false };
  }
  const rows = res.matches.map((m) => `${m.relativePath}:${m.lineNumber}: ${m.line}`);
  if (res.truncated) rows.push(`… (truncated at ${res.matches.length} matches across ${res.filesSearched} file(s))`);
  return output(ctx, rows.join("\n"), false, path ?? ".");
});

function writeStatus(result: WorkspaceWriteResult): ToolExecutionResult {
  return {
    text: `${result.staged ? "Staged" : "Wrote"} ${result.relativePath}.`,
    isError: false, updatedOverlay: result.overlay,
  };
}

const write = defineTool<{ path: string; content: string }>({
  name: "write", description: "Create or replace a file.",
  parameters: parameters({ path: nonempty, content: { type: "string" } }, ["path", "content"]),
}, false, ({ path, content }, ctx) => writeStatus(ctx.workspace.writeFile(path, content)));

const edit = defineTool<{ path: string; oldText: string; newText: string }>({
  name: "edit", description: "Replace one unique exact match.",
  parameters: parameters({
    path: nonempty, oldText: nonempty, newText: { type: "string" },
  }, ["path", "oldText", "newText"]),
}, false, ({ path, oldText, newText }, ctx) => writeStatus(ctx.workspace.editFile(path, oldText, newText)));

const bash = defineTool<{ command: string; timeoutMs?: number }>({
  name: "bash", description: "Run a shell command in the workspace.",
  parameters: parameters({ command: nonempty, timeoutMs: { ...positive, maximum: 600_000 } }, ["command"]),
}, false, ({ command, timeoutMs }, ctx) => {
  if (ctx.workspace.mode === "virtual_overlay") {
    return { text: "Shell execution is disabled in virtual_overlay mode.", isError: true };
  }
  if (ctx.identity.revokedScopes.includes("cap:bash")) {
    return { text: "Shell execution has been revoked.", isError: true };
  }
  // A local shell can read every file already present in the copy. After a
  // new path revocation, only a fresh fork can guarantee physical filtering.
  if (ctx.branch.workspaceMode === "worktree_copy") {
    const copiedDeny = ctx.branch.capabilities.flatMap(cap => cap.kind === "fs.read" ? cap.deny ?? [] : []);
    if (ctx.identity.revokedScopes.some(scope => scope.startsWith("path:") && !copiedDeny.includes(scope.slice(5)))) {
      return { text: "Path access changed. Fork a fresh worktree before running shell commands.", isError: true };
    }
  }
  const grants = ctx.identity.defaultCapabilities.filter(cap => cap.kind === "exec.bash");
  const requests = ctx.branch.capabilities.filter(cap => cap.kind === "exec.bash");
  const effective = grants.flatMap(grant => requests.map(request =>
    intersectCapability(grant, request, ctx.branch.workspaceMode, []),
  )).filter(cap => cap?.kind === "exec.bash" && allowsCommand(command, cap));
  if (!effective.length) return { text: "Shell execution is not authorized.", isError: true };
  if (!effective.some(cap => cap?.kind === "exec.bash" && cap.network)) {
    return { text: "Shell execution with network:false requires an isolated network sandbox.", isError: true };
  }
  const boundedTimeout = Math.min(timeoutMs ?? 60_000, 600_000);
  return new Promise<ToolExecutionResult>((resolve, reject) => {
    execFile("/bin/sh", ["-c", command], {
      cwd: ctx.workspace.rootDir, timeout: boundedTimeout, signal: ctx.signal,
      maxBuffer: 1024 * 1024, encoding: "utf8",
    }, (error, stdout, stderr) => {
      const status = error?.killed ? "Command timed out or was killed." : `Command failed (${error?.code ?? error?.signal}).`;
      const text = [stdout, stderr, error && status].filter(Boolean).join("\n");
      try {
        resolve(output(ctx, text, !!error));
      } catch (cause) {
        reject(cause);
      }
    });
  });
});

export const codingTools = [read, ls, find, grep, write, edit, bash];
