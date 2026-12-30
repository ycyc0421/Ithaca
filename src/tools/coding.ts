import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type {
  ToolExecutionResult, ToolRuntimeContext, WorkspaceWriteResult,
} from "../contracts/interfaces.ts";
import { allowsCommand, allowsPath, artifactPathId, hasStaleShellAccess, intersectCapability } from "../policy/capabilities.ts";
import { branchSecrecy } from "../policy/audience.ts";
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

function continuation(id: string, line: number, byteOffset = 0): string {
  const extra = byteOffset ? `, byteOffset: ${byteOffset}` : "";
  return `read({ path: ${JSON.stringify("artifact:" + id)}, offset: ${line}, limit: 400${extra} })`;
}

function output(ctx: ToolRuntimeContext, text: string, isError: boolean, path?: string): ToolExecutionResult {
  const max = ctx.identity.config.inlineReadMaxBytes ?? 40_960;
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return { text, isError };

  const artifact = ctx.store.createArtifact({
    identityId: ctx.identity.id, branchId: ctx.branch.id, kind: "tool_output",
    path, content: text, secrecy: branchSecrecy(ctx.branch), evidenceKind: "tool_observation",
  });
  const size = Math.max(1, Math.floor(max / 2));
  // Keep both cuts on UTF-8 boundaries.
  let end = size;
  let start = bytes.length - size;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  const head = bytes.toString("utf8", 0, end);
  const tail = bytes.toString("utf8", start);
  const nextLine = head.split("\n").length;
  const omitted = start - end;
  let omittedLines = bytes[start - 1] === 10 ? 0 : 1;
  for (let i = end; i < start; i++) {
    if (bytes[i] === 10) omittedLines++;
  }
  return {
    text: `${head}\n…\n${tail}\n[${omitted} bytes omitted across ${omittedLines} line(s). Continue with ${continuation(artifact.id, nextLine)}]`,
    artifactRefs: [artifact.id], isError,
  };
}

// Keep continuation offsets relative to the original artifact, even for a single very long line.
function artifactPage(ctx: ToolRuntimeContext, id: string, offset = 1, limit = 400, byteOffset = 0): ToolExecutionResult {
  if (!ctx.readArtifact) throw new Error("Artifact unavailable");
  const { content, secrecy } = ctx.readArtifact(id);
  const bytes = Buffer.from(content);
  let start = 0;
  for (let line = 1; line < offset; line++) {
    const newline = bytes.indexOf(10, start);
    start = newline < 0 ? bytes.length : newline + 1;
    if (start === bytes.length) break;
  }
  const lineStart = start;
  start += byteOffset;
  if (start > bytes.length || (bytes[start]! & 0xc0) === 0x80) throw new Error("Invalid artifact byte offset");
  const max = Math.max(4, ctx.identity.config.inlineReadMaxBytes ?? 40_960);
  let end = Math.min(start + max, bytes.length);
  while (end > start && (bytes[end]! & 0xc0) === 0x80) end--;
  let next = lineStart;
  let line = offset;
  for (let i = start; i < end; i++) {
    if (bytes[i] !== 10) continue;
    next = i + 1;
    line++;
    if (line - offset === limit) {
      end = next;
      break;
    }
  }
  if (end < bytes.length && next > start) end = next;
  let text = bytes.toString("utf8", start, end).replace(/\n$/, "");
  if (end < bytes.length) text += `\n[Continue with ${continuation(id, line, end - next)}]`;
  return { text, isError: false, taintAdded: secrecy, artifactRefs: [id] };
}

const read = defineTool<{ path: string; offset?: number; limit?: number; byteOffset?: number }>({
  name: "read", description: "Read text file lines, view an image (png/jpg/webp/gif), or paginate a truncated output artifact (artifact:<id>).",
  parameters: parameters({ path: nonempty, ...lines, byteOffset: { ...positive, description: "Resume within a long artifact line." } }, ["path"]),
}, true, ({ path, offset, limit, byteOffset }, ctx) => {
  const id = artifactPathId(path);
  if (id) return artifactPage(ctx, id, offset, limit, byteOffset);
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

const legacyBash = defineTool<{ command: string; timeoutMs?: number }>({
  name: "bash", description: "Run a command with bash -c in the workspace root (fresh shell per call; cd and exports do not persist). Returns stdout, then stderr, plus exit status on failure or empty output; long output is middle-truncated with a read(artifact:<id>) continuation. Timeout kills the process group. Start background servers or jobs detached with stdio redirected (nohup CMD >/tmp/job.log 2>&1 </dev/null &) and inspect the log separately.",
  parameters: parameters({ command: nonempty, timeoutMs: { ...positive, maximum: 600_000, description: "Timeout in milliseconds (default 120000, maximum 600000)." } }, ["command"]),
}, false, ({ command, timeoutMs }, ctx) => {
  if (ctx.workspace.mode === "virtual_overlay") {
    return { text: "Shell execution is disabled in virtual_overlay mode.", isError: true };
  }
  if (ctx.identity.revokedScopes.includes("cap:bash")) {
    return { text: "Shell execution has been revoked.", isError: true };
  }
  // A local shell can read every file already present in the copy. After a
  // new path revocation, only a fresh fork can guarantee physical filtering.
  if (hasStaleShellAccess(ctx.branch, ctx.identity.revokedScopes)) {
    return { text: "Path access changed. Fork a fresh worktree before running shell commands.", isError: true };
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
  const boundedTimeout = Math.min(timeoutMs ?? 120_000, 600_000);
  ctx.signal?.throwIfAborted();
  return new Promise<ToolExecutionResult>((resolve, reject) => {
    const started = performance.now();
    const child = spawn(existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh", ["-c", command], {
      cwd: ctx.workspace.rootDir, detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let remaining = 8 * 1024 * 1024;
    let dropped = 0;
    let timedOut = false;
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      const size = Math.min(remaining, chunk.length);
      if (size) chunks.push(chunk.subarray(0, size));
      remaining -= size;
      dropped += chunk.length - size;
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    let stopping = false;
    const stop = () => {
      const pid = child.pid;
      if (!pid || stopping) return;
      stopping = true;
      try { process.kill(-pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
      // The shell may exit before a descendant that ignores SIGTERM.
      setTimeout(() => {
        try { process.kill(-pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }, 2_000).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, boundedTimeout);
    ctx.signal?.addEventListener("abort", stop, { once: true });
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(drainTimer);
      ctx.signal?.removeEventListener("abort", stop);
    };
    child.once("error", error => {
      settled = true;
      cleanup();
      reject(error);
    });
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ctx.signal?.throwIfAborted();
        const parts = [Buffer.concat(stdout).toString("utf8"), Buffer.concat(stderr).toString("utf8")];
        if (dropped) parts.push(`[${dropped} bytes discarded at capture limit]`);
        const durationMs = performance.now() - started;
        const elapsed = durationMs >= 5_000 && !timedOut ? `${Math.round(durationMs / 1000)}s` : "";
        const suffix = elapsed ? ` (${elapsed})` : "";
        if (timedOut) parts.push(`[timed out after ${boundedTimeout / 1000}s]`);
        else if (signal) parts.push(`[signal: ${signal}]${suffix}`);
        else if (code !== 0) parts.push(`[exit code: ${code}]${suffix}`);
        else if (elapsed && parts.some(Boolean)) parts.push(`[completed in ${elapsed}]`);
        const text = parts.filter(Boolean).join("\n") || `(exit 0, no output${elapsed ? ", " + elapsed : ""})`;
        resolve(output(ctx, text, timedOut || code !== 0 || !!signal));
      } catch (cause) {
        reject(cause);
      }
    };
    child.once("close", finish);
    child.once("exit", (code, signal) => {
      if (settled) return;
      cleanup();
      // An otherwise finished shell can leave its pipes open in a background job.
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, 250);
    });
  });
});

interface ShellArgs {
  command?: string;
  sessionId?: string;
  background?: boolean;
  yieldMs?: number;
  stdin?: string;
  closeStdin?: boolean;
  stdinMode?: "closed" | "pipe" | "tty";
  signal?: "SIGINT" | "SIGTERM" | "SIGKILL";
  timeoutMs?: number;
  workspace?: "branch" | "scratch";
}

export interface CodingToolOptions {
  shellSurface?: "s1" | "s2" | "s3";
  defaultYieldMs?: number;
  enableScratch?: boolean;
}

function effectiveShellCapabilities(ctx: ToolRuntimeContext, command: string) {
  const revokedPaths = ctx.identity.revokedScopes.filter(tag => tag.startsWith("path:")).map(tag => tag.slice(5));
  return ctx.identity.defaultCapabilities
    .filter(cap => cap.kind === "exec.bash")
    .flatMap(grant => ctx.branch.capabilities
      .filter(cap => cap.kind === "exec.bash")
      .map(request => intersectCapability(grant, request, ctx.branch.workspaceMode, revokedPaths)))
    .filter(cap => cap?.kind === "exec.bash" && allowsCommand(command, cap));
}

function shellText(result: {
  status: string;
  output: string;
  sessionId?: string;
  exitCode?: number | null;
  signalName?: string | null;
  timedOut?: boolean;
  revoked?: boolean;
}, ctx: ToolRuntimeContext): ToolExecutionResult {
  const parts = [result.output];
  if (result.status === "running") parts.push("[sessionId: " + (result.sessionId ?? "") + "]");
  else if (result.revoked) parts.push("[shell session revoked]");
  else if (result.timedOut) parts.push("[timed out and process group terminated]");
  else if (result.signalName) parts.push("[signal: " + result.signalName + "]");
  else if (result.exitCode !== undefined && result.exitCode !== 0) parts.push("[exit code: " + String(result.exitCode) + "]");
  const text = parts.filter(Boolean).join("\n") || "(exit 0, no output)";
  return output(ctx, text, !!result.revoked || !!result.timedOut || (result.exitCode !== undefined && result.exitCode !== 0) || !!result.signalName);
}

function shellSchema(surface: "s1" | "s2" | "s3", enableScratch: boolean) {
  const yieldMs = { type: "integer", minimum: 0, maximum: 86_400_000 };
  if (surface === "s3") {
    const properties: Record<string, object> = {
      command: nonempty,
      yieldMs,
      stdinMode: { type: "string", enum: ["closed", "pipe", "tty"] },
      timeoutMs: { ...positive, maximum: 600_000, description: "Optional hard-kill timer." },
    };
    if (enableScratch) properties.workspace = { type: "string", enum: ["branch", "scratch"] };
    return parameters(properties, ["command"]);
  }
  const properties: Record<string, object> = {
    command: nonempty,
    sessionId: nonempty,
    yieldMs,
    stdin: { type: "string" },
    closeStdin: { type: "boolean" },
    stdinMode: { type: "string", enum: ["closed", "pipe", "tty"] },
    signal: { type: "string", enum: ["SIGINT", "SIGTERM", "SIGKILL"] },
    timeoutMs: { ...positive, maximum: 600_000, description: "Optional hard-kill timer." },
  };
  if (surface === "s2") properties.background = { type: "boolean" };
  if (enableScratch) properties.workspace = { type: "string", enum: ["branch", "scratch"] };
  return parameters(properties, []);
}

function shellDescription(surface: "s1" | "s2" | "s3", defaultYieldMs: number) {
  const stdin = " stdinMode may be closed, pipe, or tty.";
  if (surface === "s2") {
    return "Run a shell command in the workspace. Commands wait for completion by default. Set background:true to return after yieldMs (default 2000ms) while the process continues under its sessionId. Calling with sessionId continues that session." + stdin + " timeoutMs is an optional hard-kill timer.";
  }
  if (surface === "s3") {
    return "Run a shell command in the workspace. The default observation window is " + defaultYieldMs + "ms. Yielding returns a sessionId without killing the process. Continue with bash_session." + stdin + " timeoutMs is an optional hard-kill timer.";
  }
  return "Run a shell command in the workspace. yieldMs is the primary observation window (default " + defaultYieldMs + "ms). Yielding returns a sessionId without killing the process. Calling with sessionId and no yieldMs waits until exit with streaming silent heartbeats. timeoutMs is an optional hard-kill timer only when actual termination is desired." + stdin;
}

function createShellTools(options: CodingToolOptions = {}) {
  const surface = options.shellSurface ?? "s1";
  const defaultYieldMs = options.defaultYieldMs ?? 120_000;
  const enableScratch = options.enableScratch ?? false;
  async function executeShell(args: ShellArgs, ctx: ToolRuntimeContext): Promise<ToolExecutionResult> {
    if (!ctx.processManager) {
      if (!args.command) return { text: "A command is required.", isError: true };
      return legacyBash.execute({ command: args.command, ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}) }, ctx);
    }
    if (ctx.workspace.mode === "virtual_overlay") return { text: "Shell execution is disabled in virtual_overlay mode.", isError: true };
    if (ctx.identity.revokedScopes.includes("cap:bash")) return { text: "Shell execution has been revoked.", isError: true };
    if (hasStaleShellAccess(ctx.branch, ctx.identity.revokedScopes)) return { text: "Path access changed. Fork a fresh worktree before running shell commands.", isError: true };
    const live = args.sessionId ? ctx.processManager.getAuthSnapshot(args.sessionId) : undefined;
    const command = args.command ?? live?.command;
    if (!command) return { text: "A command or live sessionId is required.", isError: true };
    const effective = effectiveShellCapabilities(ctx, command);
    if (!effective.length) return { text: "Shell execution is not authorized.", isError: true };
    if (!effective.some(cap => cap?.kind === "exec.bash" && cap.network)) {
      return { text: "Shell execution with network:false requires an isolated network sandbox.", isError: true };
    }
    ctx.signal?.throwIfAborted();
    const manager = ctx.processManager;
    const deadlineAt = ctx.deadlineAt ?? null;
    const hardTimeoutMs = args.timeoutMs === undefined ? undefined : Math.min(args.timeoutMs, 600_000);
    if (args.sessionId) {
      if (!live || live.identityId !== ctx.identity.id || live.surfaceId !== ctx.surface.id || live.branchId !== ctx.branch.id ||
          live.executionGeneration !== ctx.branch.executionGeneration || hasStaleShellAccess(ctx.branch, ctx.identity.revokedScopes)) {
        return { text: "Shell session is unavailable or no longer authorized.", isError: true };
      }
      const result = await manager.continueSession({
        sessionId: args.sessionId, identityId: ctx.identity.id, surfaceId: ctx.surface.id, branchId: ctx.branch.id,
        executionGeneration: ctx.branch.executionGeneration, stdin: args.stdin, closeStdin: args.closeStdin, signal: args.signal,
        ...(args.yieldMs !== undefined ? { yieldMs: args.yieldMs } : {}), hardTimeoutMs, deadlineAt, abortSignal: ctx.signal,
      });
      return shellText(result, ctx);
    }
    const sendsInitialStdin = args.stdin !== undefined && args.stdin !== "";
    if (sendsInitialStdin && args.stdinMode !== "pipe" && args.stdinMode !== "tty") {
      return { text: "Sending stdin requires stdinMode 'pipe' or 'tty'.", isError: true };
    }
    const hasInitialStdin = sendsInitialStdin ||
      (args.closeStdin === true && (args.stdinMode === "pipe" || args.stdinMode === "tty"));
    const completesByDefault = surface === "s2" && args.background !== true && args.yieldMs === undefined;
    const yieldMs = args.yieldMs ?? (surface === "s2" && args.background ? 2_000 : defaultYieldMs);
    const cwd = ctx.shellWorkspaceRoot?.(ctx.branch, args.workspace) ?? ctx.workspace.rootDir;
    const result = await manager.startSession({
      identityId: ctx.identity.id, surfaceId: ctx.surface.id, branchId: ctx.branch.id,
      executionGeneration: ctx.branch.executionGeneration, command,
      cwd,
      stdinMode: args.stdinMode,
      yieldMs: hasInitialStdin ? 0 : (completesByDefault ? 86_400_000 : yieldMs),
      hardTimeoutMs, deadlineAt, abortSignal: ctx.signal,
      wrapCommand: ctx.wrapCommand?.(ctx.branch, command, cwd),
    });
    if (result.status === "running" && (hasInitialStdin || completesByDefault)) {
      const continued = await manager.continueSession({
        sessionId: result.sessionId, identityId: ctx.identity.id, surfaceId: ctx.surface.id, branchId: ctx.branch.id,
        executionGeneration: ctx.branch.executionGeneration,
        ...(sendsInitialStdin ? { stdin: args.stdin } : {}),
        ...(args.closeStdin !== undefined ? { closeStdin: args.closeStdin } : {}),
        ...(completesByDefault ? {} : { yieldMs }),
        hardTimeoutMs, deadlineAt, abortSignal: ctx.signal,
      });
      return shellText({ ...continued, output: result.output + continued.output }, ctx);
    }
    return shellText(result, ctx);
  }
  const bash = defineTool<ShellArgs>({
    name: "bash",
    description: shellDescription(surface, defaultYieldMs),
    parameters: shellSchema(surface, enableScratch),
  }, false, executeShell);
  const bashSession = defineTool<ShellArgs>({
    name: "bash_session",
    description: "Continue a yielded shell session. Without yieldMs, wait until exit with streaming silent heartbeats.",
    parameters: parameters({
      sessionId: nonempty,
      yieldMs: { type: "integer", minimum: 0, maximum: 86_400_000 },
      stdin: { type: "string" },
      closeStdin: { type: "boolean" },
      signal: { type: "string", enum: ["SIGINT", "SIGTERM", "SIGKILL"] },
      timeoutMs: { ...positive, maximum: 600_000, description: "Optional hard-kill timer." },
    }, ["sessionId"]),
  }, false, executeShell);
  return { bash, bashSession };
}

export function createCodingTools(options: CodingToolOptions = {}) {
  const { bash, bashSession } = createShellTools(options);
  return [read, ls, find, grep, write, edit, bash, bashSession];
}

export const codingTools = createCodingTools();
