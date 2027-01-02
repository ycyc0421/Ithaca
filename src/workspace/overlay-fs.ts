import { isUtf8 } from "node:buffer";
import {
  accessSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { newId, sha256Hex } from "../contracts/ids.ts";
import { allowsPath, WORKSPACE_WRITE_DENY } from "../policy/capabilities.ts";
import { PolicyDeniedError } from "../contracts/interfaces.ts";
import type {
  IthacaStore, WorkspaceFindResult, WorkspaceGrepMatch, WorkspaceGrepResult, WorkspaceImage,
  WorkspaceListEntry, WorkspaceListResult, WorkspaceReadResult, WorkspaceView, WorkspaceWriteResult,
} from "../contracts/interfaces.ts";
import type {
  OverlayEntry, ProposalPatchDraft, ScopeTag, WorkspaceMode, WorkspaceOverlayMap,
} from "../contracts/types.ts";

export interface WorkspaceOptions {
  mode: WorkspaceMode;
  rootDir: string;
  /** One authorized direct-mode file, never a root for traversal or patch application. */
  externalFile?: string;
  overlay?: WorkspaceOverlayMap;
  artifactStore?: Pick<IthacaStore, "createArtifact" | "readArtifactContent"> & Partial<Pick<IthacaStore, "readArtifactBytes">>;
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

function atomicWrite(path: string, content: string | Buffer, canReplace?: () => boolean, executable?: boolean): boolean {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.ithaca.tmp.${newId("id")}`);
  const mode = lstatSync(path, { throwIfNoEntry: false })?.mode;
  const fd = openSync(temp, "wx", 0o600);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, content);
      let permissions = mode === undefined ? 0o666 & ~process.umask() : mode & 0o777;
      if (executable === true && !(permissions & 0o111)) {
        permissions |= ((permissions & 0o444) >> 2) || 0o100;
      }
      if (executable === false) permissions &= ~0o111;
      fchmodSync(fd, permissions);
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

export function diffPreview(rel: string, base: string | null, target: string | null, mode: "preview" | "full" = "preview"): string {
  const full = mode === "full";
  // Keep proposal previews small. Inspection artifacts retain entire changed lines,
  // including the distinction between a final newline and an unterminated line.
  function lines(text: string | null) {
    if (text === null || (full && !text)) return [];
    if (!full) return text.split("\n");
    const parts = text.split("\n");
    if (text.endsWith("\n")) parts.pop();
    else parts[parts.length - 1] += "\n\\ No newline at end of file";
    return parts;
  }
  const oldLines = lines(base);
  const newLines = lines(target);
  let start = 0;
  while (start < oldLines.length && oldLines[start] === newLines[start]) start++;
  let endOld = oldLines.length;
  let endNew = newLines.length;
  while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) {
    endOld--;
    endNew--;
  }
  const range = (end: number) => `${full && start === end ? start : start + 1},${end - start}`;
  const preview = [
    `--- ${base === null ? "/dev/null" : "a/" + rel}`,
    `+++ ${target === null ? "/dev/null" : "b/" + rel}`,
    `@@ -${range(endOld)} +${range(endNew)} @@`,
  ];
  function append(lines: string[], end: number, prefix: string) {
    const stop = full ? end : Math.min(end, start + 8);
    for (let i = start; i < stop; i++) {
      const line = lines[i]!;
      preview.push(prefix + (!full && line.length > 160 ? line.slice(0, 160) + "…" : line));
    }
    if (stop < end) preview.push("…");
  }
  append(oldLines, endOld, "-");
  append(newLines, endNew, "+");
  return preview.join("\n");
}

const SKIP_WALK_DIRS = new Set([".git", "node_modules"]);
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;

function toPosix(p: string): string {
  return sep === "/" ? p : p.replaceAll(sep, "/");
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += escapeRegex(ch);
    }
  }
  re += "$";
  return new RegExp(re);
}

function matchesFileGlob(relPath: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed === "*" || trimmed === "**" || trimmed === "**/*") return true;
  const re = globToRegExp(trimmed);
  if (trimmed.includes("/")) return re.test(relPath);
  const base = relPath.includes("/") ? relPath.slice(relPath.lastIndexOf("/") + 1) : relPath;
  return re.test(base) || re.test(relPath);
}

const maxImageBytes = 10 * 1024 * 1024;

function imageType(bytes: Buffer): WorkspaceImage["mimeType"] | null {
  if (bytes.toString("latin1", 0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const gif = bytes.toString("latin1", 0, 6);
  if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

function isLikelyBinary(bytes: Buffer): boolean {
  const checkLen = Math.min(bytes.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (bytes[i] === 0) return true;
  }
  return !isUtf8(bytes);
}

export function removeResolvedPatches(
  overlay: WorkspaceOverlayMap, patches: ProposalPatchDraft[], appliedPaths: string[] = [],
) {
  let changed = false;
  for (const path of appliedPaths) {
    const entry = overlay[path];
    if (entry && !entry.stagedArtifactId && !entry.deleted) {
      delete overlay[path];
      changed = true;
    }
  }
  for (const patch of patches) {
    const entry = overlay[patch.relativePath];
    if (!entry) continue;
    const inherited = !entry.deleted && patch.inheritedArtifactId && patch.inheritedArtifactId === entry.stagedArtifactId;
    const exact = entry.baseSha256 === patch.baseSha256 && entry.stagedArtifactId === patch.stagedArtifactId &&
      entry.stagedSha256 === patch.targetSha256 && entry.deleted === (patch.operation === "delete");
    if (inherited || exact) {
      delete overlay[patch.relativePath];
      changed = true;
    }
  }
  return changed;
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

  private resolvePath(input: string, allowLinks = true) {
    const deny = () => new PolicyDeniedError(`Unsafe workspace path: ${input}`);
    if (realpathSync(this.rootDir) !== this.rootDir) throw deny();
    if (allowLinks && this.mode === "direct" && input === this.options.externalFile && isAbsolute(input)) {
      const path = resolve(input);
      for (let current = path; current !== dirname(current); current = dirname(current)) {
        if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw deny();
      }
      return { path, rel: path };
    }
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
        if (!allowLinks) throw deny();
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

  private writeTarget(input: string, allowLinks: boolean) {
    const target = this.resolvePath(input, allowLinks);
    if (isAbsolute(target.rel)) return target;
    if (!allowsPath(toPosix(target.rel), ["."], WORKSPACE_WRITE_DENY) ||
        !allowsPath(toPosix(relative(this.rootDir, resolve(this.rootDir, input))), ["."], WORKSPACE_WRITE_DENY)) {
      throw new PolicyDeniedError(`Protected workspace path: ${input}`);
    }
    return target;
  }

  // Atomic replacement and deletion both need a writable parent. For a new
  // subtree, mkdir needs access to the nearest directory that already exists.
  checkPatchParent(input: string) {
    let dir = dirname(this.writeTarget(input, false).path);
    while (dir !== this.rootDir && !lstatSync(dir, { throwIfNoEntry: false })) dir = dirname(dir);
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) {
      throw new PolicyDeniedError(`Unsafe patch parent: ${input}`);
    }
    accessSync(dir, constants.W_OK | constants.X_OK);
  }

  // A patch path names one regular file. Reject redirected paths and special
  // files before reading bytes, including FIFOs that would block the harness.
  readPatchBase(input: string, maxBytes = Infinity): Buffer | null {
    const { path, rel } = this.writeTarget(input, false);
    if (rel !== input) throw new PolicyDeniedError(`Non-canonical patch path: ${input}`);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile()) throw new PolicyDeniedError(`Invalid patch target: ${input}`);
    if (stat.size > maxBytes) throw new RangeError(`Patch base exceeds ${maxBytes} bytes`);
    return readDisk(path);
  }

  inspectPatch(patch: ProposalPatchDraft) {
    const bytes = this.readPatchBase(patch.relativePath);
    const hash = bytes === null ? null : sha256Hex(bytes);
    const executable = bytes !== null && (lstatSync(join(this.rootDir, patch.relativePath)).mode & 0o111) !== 0;
    const satisfied = hash === patch.targetSha256 &&
      (hash === null || patch.executable === undefined || executable === patch.executable);
    const baseline = hash === patch.baseSha256 &&
      (hash === null || patch.baseExecutable === undefined || executable === patch.baseExecutable);
    return { hash, satisfied, conflict: !satisfied && !baseline };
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
    const binary = bytes !== null && isLikelyBinary(bytes);
    return {
      baseSha256: bytes === null ? null : sha256Hex(bytes),
      baseArtifactId: bytes === null || binary ? null : this.save(rel, bytes.toString("utf8")),
      ...(binary ? { binary: true } : {}),
      stagedArtifactId: null, stagedSha256: null, deleted: false,
    };
  }

  private resolveBrowseTarget(input?: string): { path: string; rel: string } {
    const raw = input === undefined || input === "" || input === "." ? "." : input;
    const deny = () => new PolicyDeniedError(`Unsafe workspace path: ${raw}`);
    if (realpathSync(this.rootDir) !== this.rootDir) throw deny();
    const resolved = resolve(this.rootDir, raw);
    const relRaw = relative(this.rootDir, resolved);
    if (isAbsolute(relRaw) || relRaw === ".." || relRaw.startsWith(".." + sep)) throw deny();
    if (!relRaw) return { path: this.rootDir, rel: "." };

    let current = this.rootDir;
    for (const part of relRaw.split(sep)) {
      current = join(current, part);
      const st = lstatSync(current, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) {
        try {
          current = realpathSync(current);
        } catch {
          throw deny();
        }
        const check = relative(this.rootDir, current);
        if (isAbsolute(check) || check === ".." || check.startsWith(".." + sep)) throw deny();
      }
    }
    const finalRel = relative(this.rootDir, current);
    if (isAbsolute(finalRel) || finalRel === ".." || finalRel.startsWith(".." + sep)) throw deny();
    return { path: current, rel: finalRel ? toPosix(finalRel) : "." };
  }

  private safeSymlinkKind(absPath: string): "file" | "dir" | null {
    try {
      const real = realpathSync(absPath);
      const rel = relative(this.rootDir, real);
      if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return null;
      const st = statSync(real);
      if (st.isDirectory()) return "dir";
      if (st.isFile()) return "file";
      return null;
    } catch {
      return null;
    }
  }

  private activeStagedOverlayPaths(): string[] {
    if (this.mode !== "virtual_overlay") return [];
    const paths: string[] = [];
    for (const [rel, entry] of Object.entries(this.overlay)) {
      if (!entry.deleted && entry.stagedArtifactId !== null) paths.push(toPosix(rel));
    }
    return paths;
  }

  private isHiddenRel(rel: string): boolean {
    return rel.split("/").some((part) => part.startsWith("."));
  }

  listDir(relativePath?: string, opts?: {
    limit?: number;
    showHidden?: boolean;
    filterPath?: (relativePath: string) => boolean;
  }): WorkspaceListResult {
    const { path: targetAbs, rel: targetRel } = this.resolveBrowseTarget(relativePath);
    const limit = Math.max(1, Math.min(opts?.limit ?? 200, 1000));
    const showHidden = opts?.showHidden === true;
    const filterPath = opts?.filterPath;
    const virtual = this.mode === "virtual_overlay";

    const byName = new Map<string, WorkspaceListEntry>();
    let foundDir = false;

    const diskStat = lstatSync(targetAbs, { throwIfNoEntry: false });
    if (diskStat) {
      const isDir = diskStat.isDirectory() || (diskStat.isSymbolicLink() && this.safeSymlinkKind(targetAbs) === "dir");
      if (!isDir) {
        throw Object.assign(new Error(`ENOTDIR: not a directory, '${targetRel}'`), { code: "ENOTDIR" });
      }
      foundDir = true;
      for (const dirent of readdirSync(targetAbs, { withFileTypes: true })) {
        const name = dirent.name;
        if (!showHidden && name.startsWith(".")) continue;
        const entryRel = targetRel === "." ? name : `${targetRel}/${name}`;
        if (filterPath && !filterPath(entryRel)) continue;

        let kind: "file" | "dir" | null = null;
        if (dirent.isSymbolicLink()) {
          kind = this.safeSymlinkKind(join(targetAbs, name));
        } else if (dirent.isDirectory()) {
          kind = "dir";
        } else if (dirent.isFile()) {
          kind = "file";
        }
        if (!kind) continue;

        const overlayEntry = virtual ? this.overlay[entryRel] : undefined;
        if (kind === "file" && overlayEntry?.deleted) continue;
        byName.set(name, {
          name,
          relativePath: entryRel,
          kind,
          ...(overlayEntry?.stagedArtifactId ? { staged: true } : {}),
        });
      }
    }

    if (virtual) {
      const prefix = targetRel === "." ? "" : `${targetRel}/`;
      for (const stagedRel of this.activeStagedOverlayPaths()) {
        if (prefix && !stagedRel.startsWith(prefix)) continue;
        const rest = prefix ? stagedRel.slice(prefix.length) : stagedRel;
        if (!rest) continue;
        const slash = rest.indexOf("/");
        const name = slash < 0 ? rest : rest.slice(0, slash);
        if (!showHidden && name.startsWith(".")) continue;
        const entryRel = targetRel === "." ? name : `${targetRel}/${name}`;
        if (filterPath && !filterPath(entryRel)) continue;
        foundDir = true;
        const kind: "file" | "dir" = slash < 0 ? "file" : "dir";
        const existing = byName.get(name);
        if (!existing) {
          byName.set(name, { name, relativePath: entryRel, kind, staged: true });
        } else if (kind === "file") {
          existing.staged = true;
        }
      }
    }

    if (!foundDir) {
      throw Object.assign(new Error(`ENOENT: no such directory, '${targetRel}'`), { code: "ENOENT" });
    }

    const sorted = [...byName.values()].sort((a, b) =>
      a.kind !== b.kind ? (a.kind === "dir" ? -1 : 1) : a.name.localeCompare(b.name),
    );
    const truncated = sorted.length > limit;
    return {
      relativePath: targetRel,
      entries: truncated ? sorted.slice(0, limit) : sorted,
      truncated,
    };
  }

  private collectFiles(opts: {
    targetAbs: string;
    targetRel: string;
    showHidden: boolean;
    filterPath?: (relativePath: string) => boolean;
    maxFiles?: number;
  }): { files: string[]; truncated: boolean } {
    const { targetAbs, targetRel, showHidden, filterPath } = opts;
    const maxFiles = opts.maxFiles ?? 5000;
    const virtual = this.mode === "virtual_overlay";
    const found = new Set<string>();
    const visitedDirs = new Set<string>();
    let truncated = false;
    let foundAnyRoot = false;

    const visitDir = (absDir: string, relDir: string) => {
      if (found.size >= maxFiles) {
        truncated = true;
        return;
      }
      let realDir: string;
      try {
        realDir = realpathSync(absDir);
      } catch {
        return;
      }
      if (visitedDirs.has(realDir)) return;
      visitedDirs.add(realDir);

      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const dirent of entries) {
        if (found.size >= maxFiles) {
          truncated = true;
          return;
        }
        const name = dirent.name;
        if (!showHidden && name.startsWith(".")) continue;
        const entryRel = relDir === "." ? name : `${relDir}/${name}`;
        if (filterPath && !filterPath(entryRel)) continue;

        let kind: "file" | "dir" | null = null;
        if (dirent.isSymbolicLink()) {
          kind = this.safeSymlinkKind(join(absDir, name));
        } else if (dirent.isDirectory()) {
          kind = "dir";
        } else if (dirent.isFile()) {
          kind = "file";
        }
        if (!kind) continue;

        if (kind === "dir") {
          if (SKIP_WALK_DIRS.has(name)) continue;
          visitDir(join(absDir, name), entryRel);
        } else {
          if (virtual && this.overlay[entryRel]?.deleted) continue;
          found.add(entryRel);
        }
      }
    };

    const st = lstatSync(targetAbs, { throwIfNoEntry: false });
    if (st) {
      const kind = st.isSymbolicLink()
        ? this.safeSymlinkKind(targetAbs)
        : st.isDirectory()
          ? "dir"
          : st.isFile()
            ? "file"
            : null;
      if (kind === "file") {
        foundAnyRoot = true;
        if (!(virtual && this.overlay[targetRel]?.deleted) && (!filterPath || filterPath(targetRel))) {
          found.add(targetRel);
        }
      } else if (kind === "dir") {
        foundAnyRoot = true;
        visitDir(targetAbs, targetRel);
      }
    }

    if (virtual) {
      const prefix = targetRel === "." ? "" : `${targetRel}/`;
      for (const stagedRel of this.activeStagedOverlayPaths()) {
        if (targetRel !== "." && stagedRel !== targetRel && !stagedRel.startsWith(prefix)) continue;
        const relativeToRoot =
          stagedRel === targetRel ? "" : prefix ? stagedRel.slice(prefix.length) : stagedRel;
        if (!showHidden && relativeToRoot && this.isHiddenRel(relativeToRoot)) continue;
        if (filterPath && !filterPath(stagedRel)) continue;
        foundAnyRoot = true;
        if (found.size >= maxFiles && !found.has(stagedRel)) {
          truncated = true;
          continue;
        }
        found.add(stagedRel);
      }
    }

    if (!foundAnyRoot) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, '${targetRel}'`), { code: "ENOENT" });
    }

    return { files: [...found].sort((a, b) => a.localeCompare(b)), truncated };
  }

  findFiles(opts?: {
    path?: string;
    pattern?: string;
    limit?: number;
    showHidden?: boolean;
    filterPath?: (relativePath: string) => boolean;
  }): WorkspaceFindResult {
    const { path: targetAbs, rel: targetRel } = this.resolveBrowseTarget(opts?.path);
    const limit = Math.max(1, Math.min(opts?.limit ?? 200, 1000));
    const pattern = opts?.pattern ?? "*";
    const showHidden = opts?.showHidden === true;
    const walked = this.collectFiles({
      targetAbs,
      targetRel,
      showHidden,
      filterPath: opts?.filterPath,
    });
    const matched: string[] = [];
    let truncated = walked.truncated;
    for (const rel of walked.files) {
      if (!matchesFileGlob(rel, pattern)) continue;
      if (matched.length >= limit) {
        truncated = true;
        break;
      }
      matched.push(rel);
    }
    return { files: matched, truncated };
  }

  grepFiles(opts: {
    pattern: string;
    path?: string;
    glob?: string;
    ignoreCase?: boolean;
    literal?: boolean;
    limit?: number;
    filterPath?: (relativePath: string) => boolean;
  }): WorkspaceGrepResult {
    if (!opts.pattern) throw new Error("grep pattern must be non-empty");
    let regex: RegExp;
    try {
      const source = opts.literal ? escapeRegex(opts.pattern) : opts.pattern;
      regex = new RegExp(source, opts.ignoreCase ? "i" : "");
    } catch (error) {
      throw new Error(`Invalid grep regex "${opts.pattern}": ${error instanceof Error ? error.message : String(error)}`);
    }

    const { path: targetAbs, rel: targetRel } = this.resolveBrowseTarget(opts.path);
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
    const walked = this.collectFiles({
      targetAbs,
      targetRel,
      showHidden: false,
      filterPath: opts.filterPath,
    });

    const virtual = this.mode === "virtual_overlay";
    const matches: WorkspaceGrepMatch[] = [];
    let truncated = walked.truncated;
    let filesSearched = 0;

    for (const rel of walked.files) {
      if (opts.glob && !matchesFileGlob(rel, opts.glob)) continue;
      let content: string | null = null;
      let fromOverlay = false;

      const entry = virtual ? this.overlay[rel] : undefined;
      if (entry) {
        if (entry.deleted || entry.binary) continue;
        const id = entry.stagedArtifactId ?? entry.baseArtifactId;
        const hash = entry.stagedArtifactId !== null ? entry.stagedSha256 : entry.baseSha256;
        if (id && hash) {
          content = this.load(id, hash);
          fromOverlay = entry.stagedArtifactId !== null;
        }
      }
      if (content === null) {
        let absPath: string;
        try {
          absPath = this.resolvePath(rel).path;
        } catch {
          continue;
        }
        let st;
        try {
          st = statSync(absPath);
        } catch {
          continue;
        }
        if (!st.isFile() || st.size > MAX_GREP_FILE_BYTES) continue;
        let bytes: Buffer;
        try {
          bytes = readFileSync(absPath);
        } catch {
          continue;
        }
        if (isLikelyBinary(bytes)) continue;
        content = bytes.toString("utf8");
      }

      filesSearched++;
      const lines = content.split("\n");
      for (let idx = 0; idx < lines.length; idx++) {
        const rawLine = lines[idx]!;
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!regex.test(line)) continue;
        if (matches.length >= limit) {
          truncated = true;
          return { matches, truncated, filesSearched };
        }
        matches.push({
          relativePath: rel,
          lineNumber: idx + 1,
          line: line.length > 300 ? line.slice(0, 300) + "…" : line,
          fromOverlay,
        });
      }
    }

    return { matches, truncated, filesSearched };
  }

  private readTarget(relativePath: string, filterPath?: (path: string) => boolean) {
    const { path, rel } = this.resolvePath(relativePath);
    const readable = isAbsolute(rel)
      ? rel === this.options.externalFile && (!filterPath || filterPath("."))
      : filterPath?.(relativePath) && filterPath(toPosix(rel));
    if (filterPath && !readable) {
      throw new PolicyDeniedError(`Read denied: ${relativePath}`);
    }
    const entry = this.mode === "virtual_overlay" ? this.overlay[rel] : undefined;
    if (entry?.deleted) {
      throw Object.assign(new Error(`ENOENT: no such file, '${rel}'`), { code: "ENOENT" });
    }
    return { path, rel, entry };
  }

  private stagedBytes(id: string, hash: string | null) {
    const raw = this.options.artifactStore?.readArtifactBytes?.(id);
    if (!raw || sha256Hex(raw) !== hash) throw new Error(`Artifact hash mismatch: ${id}`);
    return raw;
  }

  readImageFile(relativePath: string, filterPath?: (path: string) => boolean): WorkspaceImage | null {
    const { path, rel, entry } = this.readTarget(relativePath, filterPath);
    const checkSize = (size: number) => {
      if (size > maxImageBytes) throw new Error(`Image ${rel} exceeds the 10 MiB limit.`);
    };
    let bytes: Buffer;
    const id = entry?.stagedArtifactId ?? entry?.baseArtifactId;
    if (entry && id) {
      const hash = entry.stagedArtifactId ? entry.stagedSha256 : entry.baseSha256;
      bytes = entry.binary ? this.stagedBytes(id, hash) : Buffer.from(this.load(id, hash));
    } else {
      // Probe just the signature before allocating a full image or falling back to text.
      const fd = openSync(path, "r");
      try {
        const header = Buffer.alloc(12);
        const count = readSync(fd, header, 0, header.length, 0);
        if (!imageType(header.subarray(0, count))) return null;
        checkSize(fstatSync(fd).size);
        bytes = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    const mimeType = imageType(bytes);
    if (!mimeType) return null;
    checkSize(bytes.length);
    if (this.mode === "virtual_overlay" && !entry) this.overlay[rel] = this.baseline(rel, bytes);
    return { relativePath: toPosix(rel), mimeType, byteLength: bytes.length, base64Data: bytes.toString("base64") };
  }

  readFile(relativePath: string, filterPath?: (path: string) => boolean): WorkspaceReadResult {
    const { path, rel, entry } = this.readTarget(relativePath, filterPath);
    if (entry?.binary && entry.stagedArtifactId !== null) {
      const sha256 = entry.stagedSha256;
      if (sha256 === null) throw new Error(`Missing workspace hash for ${rel}`);
      const raw = this.stagedBytes(entry.stagedArtifactId, sha256);
      return {
        content: `[binary file: ${raw.length} bytes, sha256 ${sha256}]`,
        sha256,
        byteLength: raw.length,
        fromOverlay: true,
      };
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
    if (this.mode === "virtual_overlay" && !entry) this.overlay[rel] = this.baseline(rel, bytes);
    return {
      content: bytes.toString("utf8"), sha256: sha256Hex(bytes),
      byteLength: bytes.length, fromOverlay: false,
    };
  }

  writeFile(relativePath: string, content: string): WorkspaceWriteResult {
    const { path, rel } = this.writeTarget(relativePath, true);
    if (this.mode !== "virtual_overlay") {
      atomicWrite(path, content);
      return { relativePath: rel, staged: false, overlay: this.getOverlay() };
    }
    const base = this.overlay[rel] ?? this.baseline(rel, readDisk(path));
    const entry = {
      ...base, binary: false, stagedArtifactId: this.save(rel, content),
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
    const base = !entry.binary && baseArtifactId ? this.load(baseArtifactId, baseSha256) : null;
    const target = deleted || entry.binary || !stagedArtifactId ? null : content ?? this.load(stagedArtifactId, stagedSha256);
    const operation = deleted ? "delete" : baseSha256 === null ? "create" : "modify";
    return {
      relativePath: rel, operation, baseSha256,
      binary: entry.binary, executable: entry.executable, baseExecutable: entry.baseExecutable,
      targetSha256: deleted ? null : stagedSha256,
      stagedArtifactId: deleted ? null : stagedArtifactId,
      diffPreview: entry.binary
        ? `binary ${operation} ${rel}`
        : baseSha256 && base === null
          ? `${operation} ${rel} (baseline ${baseSha256})`
          : diffPreview(rel, base, target),
    };
  }

  buildPendingPatchDrafts(): ProposalPatchDraft[] {
    const patches: ProposalPatchDraft[] = [];
    for (const [rel, entry] of Object.entries(this.overlay)) {
      const sameMode = entry.executable === undefined || entry.executable === entry.baseExecutable;
      if (!entry.deleted && (!entry.stagedArtifactId || (sameMode && entry.stagedSha256 === entry.baseSha256))) continue;
      patches.push(this.draft(rel, entry));
    }
    return patches;
  }

  applyPatchToOverlay(patch: ProposalPatchDraft): ReturnType<WorkspaceView["applyPatchToDisk"]> {
    if (this.mode !== "virtual_overlay") return this.applyPatchToDisk(patch);
    let currentHash: string | null = null;
    let currentExec = false;
    try {
      const { rel } = this.writeTarget(patch.relativePath, patch.operation !== "delete");
      const existing = this.overlay[rel];
      let base: OverlayEntry;
      if (existing) {
        currentHash = existing.deleted ? null : (existing.stagedArtifactId !== null ? existing.stagedSha256 : existing.baseSha256);
        currentExec = !existing.deleted && (existing.executable ?? existing.baseExecutable ?? false);
        base = {
          baseSha256: existing.baseSha256,
          baseArtifactId: existing.baseArtifactId,
          ...(existing.binary !== undefined ? { binary: existing.binary } : {}),
          ...(existing.baseExecutable !== undefined ? { baseExecutable: existing.baseExecutable } : {}),
          stagedArtifactId: null,
          stagedSha256: null,
          deleted: false,
        };
      } else {
        const diskBytes = this.readPatchBase(rel);
        currentHash = diskBytes === null ? null : sha256Hex(diskBytes);
        currentExec = diskBytes !== null && (lstatSync(join(this.rootDir, rel)).mode & 0o111) !== 0;
        base = {
          ...this.baseline(rel, diskBytes),
          ...(diskBytes !== null ? { baseExecutable: currentExec } : {}),
        };
      }
      const satisfied = currentHash === patch.targetSha256 &&
        (currentHash === null || patch.executable === undefined || currentExec === patch.executable);
      if (satisfied) {
        return { outcome: "already_satisfied", beforeSha256: currentHash, afterSha256: currentHash };
      }
      const matchesBase = currentHash === patch.baseSha256 &&
        (currentHash === null || patch.baseExecutable === undefined || currentExec === patch.baseExecutable);
      if (!matchesBase) {
        return {
          outcome: "conflict",
          beforeSha256: currentHash,
          afterSha256: currentHash,
          errorText: "File changed in target workspace since fork baseline",
        };
      }
      if (patch.operation === "delete") {
        this.overlay[rel] = { ...base, stagedArtifactId: null, stagedSha256: null, deleted: true };
        return { outcome: "accepted", beforeSha256: currentHash, afterSha256: null };
      }
      if (!patch.stagedArtifactId || !patch.targetSha256) {
        return { outcome: "error", beforeSha256: currentHash, afterSha256: currentHash, errorText: "Missing staged artifact" };
      }
      const store = this.options.artifactStore;
      let nextArtifactId = patch.stagedArtifactId;
      if (store?.readArtifactBytes) {
        const raw = store.readArtifactBytes(patch.stagedArtifactId);
        if (!raw || sha256Hex(raw) !== patch.targetSha256) {
          return { outcome: "error", beforeSha256: currentHash, afterSha256: currentHash, errorText: "Invalid staged artifact" };
        }
        if (this.options.identityId && this.options.branchId) {
          nextArtifactId = store.createArtifact({
            identityId: this.options.identityId,
            branchId: this.options.branchId,
            kind: "staged_file",
            path: rel,
            content: patch.binary ? raw : raw.toString("utf8"),
            secrecy: this.options.secrecy ?? [],
            evidenceKind: "tool_observation",
          }).id;
        }
      } else {
        this.load(patch.stagedArtifactId, patch.targetSha256);
      }
      this.overlay[rel] = {
        ...base,
        binary: Boolean(patch.binary),
        ...(patch.executable !== undefined ? { executable: patch.executable } : {}),
        stagedArtifactId: nextArtifactId,
        stagedSha256: patch.targetSha256,
        deleted: false,
      };
      return { outcome: "accepted", beforeSha256: currentHash, afterSha256: patch.targetSha256 };
    } catch (error) {
      return {
        outcome: "error",
        beforeSha256: currentHash,
        afterSha256: currentHash,
        errorText: error instanceof Error ? error.message : String(error),
      };
    }
  }

  applyPatchToDisk(patch: ProposalPatchDraft): ReturnType<WorkspaceView["applyPatchToDisk"]> {
    const { path } = this.writeTarget(patch.relativePath, false);
    let beforeSha256: string | null = null;
    const target = patch.operation === "delete" ? null : patch.targetSha256;
    const unchanged = ({ hash, satisfied }: ReturnType<VirtualOverlayWorkspace["inspectPatch"]>) => ({
      outcome: satisfied ? "already_satisfied" as const : "conflict" as const,
      beforeSha256: hash, afterSha256: hash,
      ...(!satisfied && { errorText: "File changed on disk since baseline" }),
    });
    try {
      let current = this.inspectPatch(patch);
      beforeSha256 = current.hash;
      let candidate: string | Buffer | null = null;
      if (patch.operation !== "delete") {
        if (!patch.stagedArtifactId) throw new Error("Missing staged artifact ID");
        const store = this.options.artifactStore;
        if (store?.readArtifactBytes) {
          candidate = store.readArtifactBytes(patch.stagedArtifactId);
          if (!candidate || sha256Hex(candidate) !== target) throw new Error("Invalid staged artifact");
        } else {
          candidate = this.load(patch.stagedArtifactId, target);
        }
        if (this.resolvePath(patch.relativePath, false).path !== path) {
          throw new PolicyDeniedError("Workspace path changed during patch");
        }
      }
      if (current.satisfied || current.conflict) return unchanged(current);

      if (candidate === null) {
        unlinkSync(path);
      } else {
        // Recheck after artifact I/O and fsync, before replacing the original inode.
        const replaced = atomicWrite(path, candidate, () => {
          if (this.resolvePath(patch.relativePath, false).path !== path) {
            throw new PolicyDeniedError("Workspace path changed during patch");
          }
          current = this.inspectPatch(patch);
          return !current.conflict && !current.satisfied;
        }, patch.executable);
        if (!replaced) return unchanged(current);
      }
      const { hash: afterSha256, satisfied } = this.inspectPatch(patch);
      if (!satisfied) {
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
