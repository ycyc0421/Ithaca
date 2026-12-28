import { execFile } from "node:child_process";
import type {
  ToolExecutionResult, ToolRuntimeContext, WorkspaceWriteResult,
} from "../contracts/interfaces.ts";
import { defineTool, lines, nonempty, parameters, positive, sliceLines } from "./definition.ts";

function output(ctx: ToolRuntimeContext, text: string, isError: boolean, path?: string): ToolExecutionResult {
  const max = ctx.identity.config.inlineReadMaxBytes ?? 4096;
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return { text, isError };

  const artifact = ctx.store.createArtifact({
    identityId: ctx.identity.id, branchId: ctx.branch.id, kind: "tool_output",
    path, content: text, secrecy: ctx.branch.taint, evidenceKind: "tool_observation",
  });
  const size = Math.min(512, Math.max(1, Math.floor(max / 2)));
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
  const { content } = ctx.workspace.readFile(path);
  return {
    ...output(ctx, sliceLines(content, offset, limit), false, path),
    updatedOverlay: ctx.workspace.getOverlay(),
  };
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
  parameters: parameters({ command: nonempty, timeoutMs: { ...positive, maximum: 120_000 } }, ["command"]),
}, false, ({ command, timeoutMs }, ctx) => {
  if (ctx.workspace.mode === "virtual_overlay") {
    return { text: "Shell execution is disabled in virtual_overlay mode.", isError: true };
  }
  const boundedTimeout = Math.min(timeoutMs ?? 15_000, 120_000);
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

export const codingTools = [read, write, edit, bash];
