import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { newId, sha256Hex } from "../contracts/ids.ts";
import { PolicyDeniedError } from "../contracts/interfaces.ts";
import type {
  IthacaStore, WorkspaceReadResult, WorkspaceView, WorkspaceWriteResult,
} from "../contracts/interfaces.ts";
import type {
  OverlayEntry, ProposalPatchDraft, ScopeTag, WorkspaceMode, WorkspaceOverlayMap,
} from "../contracts/types.ts";

export interface WorkspaceOptions {
  mode: WorkspaceMode;
  rootDir: string;
  overlay?: WorkspaceOverlayMap;
  artifactStore?: Pick<IthacaStore, "createArtifact" | "readArtifactContent">;
  identityId?: string;
  branchId?: string;
  secrecy?: ScopeTag[];
}

// In-memory snapshots can be passed to a child without retaining discarded workspaces.
const memorySnapshots = new WeakMap<WorkspaceOverlayMap, Map<string, string>>();

function readDisk(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function diskHash(path: string): string | null {
  const bytes = readDisk(path);
  return bytes === null ? null : sha256Hex(bytes);
}

function atomicWrite(path: string, content: string, canReplace?: () => boolean): boolean {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.ithaca.tmp.${newId("id")}`);
  const mode = lstatSync(path, { throwIfNoEntry: false })?.mode;
  const fd = openSync(temp, "wx", mode);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (canReplace && !canReplace()) return false;
    renameSync(temp, path);
    renamed = true;
    return true;
  } finally {
    if (!renamed) unlinkSync(temp);
  }
}

function diffPreview(rel: string, base: string | null, target: string | null): string {
  const oldLines = base?.split("\n") ?? [];
  const newLines = target?.split("\n") ?? [];
  let start = 0;
  while (start < oldLines.length && oldLines[start] === newLines[start]) start++;
  let endOld = oldLines.length;
  let endNew = newLines.length;
  while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) {
    endOld--;
    endNew--;
  }
  const preview = [
    `--- ${base === null ? "/dev/null" : "a/" + rel}`,
    `+++ ${target === null ? "/dev/null" : "b/" + rel}`,
    `@@ -${start + 1},${endOld - start} +${start + 1},${endNew - start} @@`,
  ];
  function append(lines: string[], end: number, prefix: string) {
    for (const line of lines.slice(start, Math.min(end, start + 8))) {
      preview.push(prefix + (line.length > 160 ? line.slice(0, 160) + "…" : line));
    }
    if (end - start > 8) preview.push("…");
  }
  append(oldLines, endOld, "-");
  append(newLines, endNew, "+");
  return preview.join("\n");
}

export class VirtualOverlayWorkspace implements WorkspaceView {
  readonly mode: WorkspaceMode;
  readonly rootDir: string;
  private readonly options: WorkspaceOptions;
  private readonly overlay: WorkspaceOverlayMap = Object.create(null);
  private readonly memory: Map<string, string>;

  constructor(options: WorkspaceOptions) {
    this.options = { ...options, secrecy: options.secrecy?.slice() };
    this.mode = options.mode;
    this.rootDir = realpathSync(options.rootDir);
    this.memory = (options.overlay && memorySnapshots.get(options.overlay)) ?? new Map();
    for (const [path, entry] of Object.entries(options.overlay ?? {})) {
      this.overlay[this.resolvePath(path).rel] = structuredClone(entry);
    }
  }

  private resolvePath(input: string) {
    const deny = () => new PolicyDeniedError(`Unsafe workspace path: ${input}`);
    if (realpathSync(this.rootDir) !== this.rootDir) throw deny();
    const withinRoot = (path: string) => {
      const rel = relative(this.rootDir, path);
      if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) throw deny();
      return rel;
    };
    const rel = withinRoot(resolve(this.rootDir, input));
    let path = this.rootDir;
    for (const part of rel.split(sep)) {
      path = join(path, part);
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
        try {
          path = realpathSync(path);
        } catch {
          // A dangling link could point at an outside file created later.
          throw deny();
        }
        withinRoot(path);
      }
    }
    return { path, rel: withinRoot(path) };
  }

  private save(rel: string, content: string): string {
    const { artifactStore, identityId, branchId, secrecy } = this.options;
    if (artifactStore) {
      if (!identityId || !branchId) throw new Error("Workspace artifacts require identityId and branchId");
      return artifactStore.createArtifact({
        identityId, branchId, kind: "staged_file", path: rel, content,
        secrecy: secrecy ?? [], evidenceKind: "tool_observation",
      }).id;
    }
    const id = newId("ar");
    this.memory.set(id, content);
    return id;
  }

  private load(id: string, hash: string | null): string {
    const store = this.options.artifactStore;
    const content = store ? store.readArtifactContent(id) : this.memory.get(id);
    if (content == null) throw new Error(`Missing workspace artifact: ${id}`);
    if (sha256Hex(content) !== hash) throw new Error(`Artifact hash mismatch: ${id}`);
    return content;
  }

  getOverlay(): WorkspaceOverlayMap {
    const snapshot = structuredClone(this.overlay);
    if (!this.options.artifactStore) memorySnapshots.set(snapshot, this.memory);
    return snapshot;
  }

  private baseline(rel: string, bytes: Buffer | null): OverlayEntry {
    return {
      baseSha256: bytes === null ? null : sha256Hex(bytes),
      baseArtifactId: bytes === null ? null : this.save(rel, bytes.toString("utf8")),
      stagedArtifactId: null, stagedSha256: null, deleted: false,
    };
  }

  readFile(relativePath: string): WorkspaceReadResult {
    const { path, rel } = this.resolvePath(relativePath);
    const virtual = this.mode === "virtual_overlay";
    const entry = virtual ? this.overlay[rel] : undefined;
    if (entry?.deleted) {
      throw Object.assign(new Error(`ENOENT: no such file, '${rel}'`), { code: "ENOENT" });
    }
    const id = entry?.stagedArtifactId ?? entry?.baseArtifactId;
    if (entry && id) {
      const staged = entry.stagedArtifactId !== null;
      const sha256 = staged ? entry.stagedSha256 : entry.baseSha256;
      if (sha256 === null) throw new Error(`Missing workspace hash for ${rel}`);
      const content = this.load(id, sha256);
      return { content, sha256, byteLength: Buffer.byteLength(content), fromOverlay: staged };
    }
    const bytes = readFileSync(path);
    if (virtual && !entry) this.overlay[rel] = this.baseline(rel, bytes);
    return {
      content: bytes.toString("utf8"), sha256: sha256Hex(bytes),
      byteLength: bytes.length, fromOverlay: false,
    };
  }

  writeFile(relativePath: string, content: string): WorkspaceWriteResult {
    const { path, rel } = this.resolvePath(relativePath);
    if (this.mode !== "virtual_overlay") {
      atomicWrite(path, content);
      return { relativePath: rel, staged: false, overlay: this.getOverlay() };
    }
    const base = this.overlay[rel] ?? this.baseline(rel, readDisk(path));
    const entry = {
      ...base, stagedArtifactId: this.save(rel, content),
      stagedSha256: sha256Hex(content), deleted: false,
    };
    const patchDraft = this.draft(rel, entry, content);
    this.overlay[rel] = entry;
    return { relativePath: rel, staged: true, overlay: this.getOverlay(), patchDraft };
  }

  editFile(relativePath: string, oldText: string, newText: string): WorkspaceWriteResult {
    const { content } = this.readFile(relativePath);
    const index = content.indexOf(oldText);
    if (index < 0) throw new Error(`oldText not found in ${relativePath}`);
    if (!oldText || content.indexOf(oldText, index + 1) >= 0) {
      throw new Error(`Ambiguous oldText in ${relativePath}: expected one match`);
    }
    const updated = content.slice(0, index) + newText + content.slice(index + oldText.length);
    return this.writeFile(relativePath, updated);
  }

  private draft(rel: string, entry: OverlayEntry, content?: string): ProposalPatchDraft {
    const { baseSha256, baseArtifactId, stagedArtifactId, stagedSha256, deleted } = entry;
    const base = baseArtifactId ? this.load(baseArtifactId, baseSha256) : null;
    const target = deleted || !stagedArtifactId ? null : content ?? this.load(stagedArtifactId, stagedSha256);
    const operation = deleted ? "delete" : baseSha256 === null ? "create" : "modify";
    return {
      relativePath: rel, operation, baseSha256,
      targetSha256: deleted ? null : stagedSha256,
      stagedArtifactId: deleted ? null : stagedArtifactId,
      diffPreview: baseSha256 && base === null
        ? `${operation} ${rel} (baseline ${baseSha256})`
        : diffPreview(rel, base, target),
    };
  }

  buildPendingPatchDrafts(): ProposalPatchDraft[] {
    const patches: ProposalPatchDraft[] = [];
    for (const [rel, entry] of Object.entries(this.overlay)) {
      if (!entry.deleted && (!entry.stagedArtifactId || entry.stagedSha256 === entry.baseSha256)) continue;
      patches.push(this.draft(rel, entry));
    }
    return patches;
  }

  applyPatchToDisk(patch: ProposalPatchDraft): ReturnType<WorkspaceView["applyPatchToDisk"]> {
    const { path } = this.resolvePath(patch.relativePath);
    let beforeSha256: string | null = null;
    const target = patch.operation === "delete" ? null : patch.targetSha256;
    const unchanged = (hash: string | null): ReturnType<WorkspaceView["applyPatchToDisk"]> => {
      if (hash === target) return { outcome: "already_satisfied", beforeSha256: hash, afterSha256: hash };
      return {
        outcome: "conflict", beforeSha256: hash, afterSha256: hash,
        errorText: "File changed on disk since baseline",
      };
    };
    try {
      beforeSha256 = diskHash(path);
      let candidate: string | null = null;
      if (patch.operation !== "delete") {
        if (!patch.stagedArtifactId) throw new Error("Missing staged artifact ID");
        candidate = this.load(patch.stagedArtifactId, target);
        if (this.resolvePath(patch.relativePath).path !== path) {
          throw new PolicyDeniedError("Workspace path changed during patch");
        }
      }
      if (beforeSha256 === target || beforeSha256 !== patch.baseSha256) return unchanged(beforeSha256);

      if (candidate === null) {
        unlinkSync(path);
      } else {
        // Recheck after artifact I/O and fsync, before replacing the original inode.
        let current = beforeSha256;
        const replaced = atomicWrite(path, candidate, () => {
          if (this.resolvePath(patch.relativePath).path !== path) {
            throw new PolicyDeniedError("Workspace path changed during patch");
          }
          current = diskHash(path);
          return current === beforeSha256;
        });
        if (!replaced) return unchanged(current);
      }
      const afterSha256 = diskHash(path);
      if (afterSha256 !== target) {
        return { outcome: "error", beforeSha256, afterSha256, errorText: "Patch verification failed" };
      }
      return { outcome: "accepted", beforeSha256, afterSha256 };
    } catch (error) {
      if (error instanceof PolicyDeniedError) throw error;
      return {
        outcome: "error", beforeSha256, afterSha256: beforeSha256,
        errorText: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

export function createWorkspaceView(options: WorkspaceOptions): VirtualOverlayWorkspace {
  return new VirtualOverlayWorkspace(options);
}
