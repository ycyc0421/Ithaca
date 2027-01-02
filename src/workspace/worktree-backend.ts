import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DEFAULT_READ_DENY } from "../config/config.ts";
import { sha256Hex } from "../contracts/ids.ts";
import type { IthacaStore } from "../contracts/interfaces.ts";
import type {
  BranchRecord, Capability, IdentityRecord, ProposalPatchDraft, WorkspaceMode, WorkspaceOverlayMap, WorktreeManifest,
} from "../contracts/types.ts";
import { allowsPath, WORKSPACE_WRITE_DENY } from "../policy/capabilities.ts";
import { createWorkspaceView, diffPreview } from "./overlay-fs.ts";
import {
  allocateWorktree, copyFileCow, getMountFsType, inside, matchesDeliverPaths,
  removeWorktree, removeWorktreeDirectory, selectWorktreeBaseDir, workspaceDeny,
  type AllocateWorktreeOptions, type RemovableWorktreeBranch,
} from "./worktree-copy.ts";
export {
  allocateWorktree, copyFileCow, getMountFsType, matchesDeliverPaths,
  removeWorktree, removeWorktreeDirectory, selectWorktreeBaseDir, workspaceDeny,
  type AllocateWorktreeOptions, type RemovableWorktreeBranch,
};

export type BackendWorkspaceMode = WorkspaceMode | "git_worktree";
export type IsolatedBackendKind = "worktree_copy" | "git_worktree";

export function isIsolatedWorktree(mode: WorkspaceMode): mode is IsolatedBackendKind {
  return mode === "worktree_copy" || mode === "git_worktree";
}

export const LARGE_FILE_THRESHOLD_BYTES = 16 * 1024 * 1024;
const STREAM_HASH_CHUNK_BYTES = 64 * 1024;
const BINARY_PEEK_BYTES = 8 * 1024;
const STAT_RACE_WINDOW_MS = 20;

const DEFAULT_GIT_EXCLUDE_ENTRIES = [
  "node_modules/",
  ".venv/",
  ".lake/",
  "__pycache__/",
  ".pytest_cache/",
] as const;

const HARVEST_EXCLUDED_SEGMENTS = new Set([".git", "node_modules", "__pycache__", ".pytest_cache"]);
const FINGERPRINT_EXCLUDED_SEGMENTS = new Set([".git", "node_modules", ".ithaca"]);
const DEFAULT_WRITE_DENY_SET = new Set(["**/node_modules", "**/node_modules/**"]);

const SCRUBBED_GIT_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
] as const;

export const HARDENED_GIT_CONFIG_ARGS: readonly string[] = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "commit.gpgsign=false",
  "-c", "tag.gpgsign=false",
  "-c", "filter.lfs.smudge=",
  "-c", "filter.lfs.process=",
  "-c", "credential.helper=",
  "-c", "protocol.file.allow=never",
  "-c", "safe.directory=*",
  "-c", "user.name=Ithaca",
  "-c", "user.email=ithaca@local",
];

export interface FileStatEntry {
  size: number;
  mtimeMs: number;
  mode: number;
}

export type WorkspaceFingerprint = Record<string, FileStatEntry>;

export interface WorkspaceEscapeReport {
  escaped: boolean;
  touchedPaths: string[];
}

export interface WorktreeBackendManifest extends WorktreeManifest {
  backend?: IsolatedBackendKind;
  baseCommit?: string | null;
  stats?: Record<string, FileStatEntry>;
  largeFiles?: string[];
  deliverPaths?: string[];
  materializedNodeModules?: boolean;
}

export interface MaterializeBackendOptions {
  branch: BranchRecord;
  store: IthacaStore;
  workspaceRoot: string;
  sourceRoot: string;
  capabilities: Capability[];
  deny: string[];
  readDeny?: string[];
  identity?: IdentityRecord;
  parentManifest?: WorktreeBackendManifest;
  overlay: WorkspaceOverlayMap;
  requestedMode?: IsolatedBackendKind;
  deliverPaths?: string[];
  netChangesOnly?: boolean;
  materializeNodeModules?: boolean;
  gitBinary?: string;
}

export interface HarvestBackendOptions {
  branch: BranchRecord;
  store: IthacaStore;
  workspaceRoot: string;
  capabilities: Capability[];
  deny: string[];
  deliverPaths?: string[];
  netChangesOnly?: boolean;
}

export interface BwrapWrap {
  file: string;
  argsPrefix: string[];
}

const gitProbeCache = new Map<string, boolean>();
// A PID namespace also needs its own procfs, or /proc/self reports the host PID.
const BWRAP_PID_ARGS = ["--unshare-pid", "--proc", "/proc", "--die-with-parent"] as const;
const bwrapProbeCache = new Map<string, boolean>();
const bwrapPidProbeCache = new Map<string, boolean>();

function permissionDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM";
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isGitSegment(rel: string): boolean {
  return rel.split("/").some(part => part === ".git");
}

function isNodeModulesSegment(rel: string): boolean {
  return rel.split("/").some(part => part === "node_modules");
}

function hasSegment(rel: string, segments: Set<string>): boolean {
  return rel.split("/").some(part => segments.has(part));
}

function normalizeDenyPattern(pattern: string): string {
  return pattern.replace(/^(?:\.\/|\/)+/, "") || ".";
}

export function workspaceReadDeny(identity: IdentityRecord, capabilities: Capability[]): string[] {
  return [
    ...DEFAULT_READ_DENY,
    ...[...identity.defaultCapabilities, ...capabilities].flatMap(cap => cap.kind === "fs.read" ? cap.deny ?? [] : []),
    ...identity.revokedScopes.filter(tag => tag.startsWith("path:")).map(tag => tag.slice(5)),
  ].map(normalizeDenyPattern);
}

export function sanitizedGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of SCRUBBED_GIT_ENV_VARS) {
    delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  return env;
}

export function probeGitSupport(gitBinary = "git"): boolean {
  const cached = gitProbeCache.get(gitBinary);
  if (cached !== undefined) return cached;
  try {
    const result = spawnSync(gitBinary, ["--version"], {
      stdio: "ignore",
      env: sanitizedGitEnv(),
      timeout: 5_000,
    });
    const ok = result.status === 0 && !result.error;
    gitProbeCache.set(gitBinary, ok);
    return ok;
  } catch {
    gitProbeCache.set(gitBinary, false);
    return false;
  }
}

function runGit(gitBinary: string, cwd: string, args: string[]) {
  return spawnSync(gitBinary, [...HARDENED_GIT_CONFIG_ARGS, ...args], {
    cwd,
    env: sanitizedGitEnv(),
    encoding: "utf8",
    timeout: 60_000,
  });
}

function runGitBuffer(gitBinary: string, cwd: string, args: string[]) {
  return spawnSync(gitBinary, [...HARDENED_GIT_CONFIG_ARGS, ...args], {
    cwd,
    env: sanitizedGitEnv(),
    maxBuffer: LARGE_FILE_THRESHOLD_BYTES + 1024 * 1024,
    timeout: 60_000,
  });
}

function initializeNestedOrphanGitBaseline(opts: {
  originSubdir: string;
  targetSubdir: string;
  subdirPrefix: string;
  subdirLargeFiles: string[];
  gitBinary: string;
  includeNodeModules: boolean;
  readable: (rel: string) => boolean;
}): string | null {
  const { originSubdir, targetSubdir, subdirPrefix, subdirLargeFiles, gitBinary, includeNodeModules, readable } = opts;
  const lsRes = runGitBuffer(gitBinary, originSubdir, ["ls-tree", "-r", "-z", "--full-tree", "HEAD"]);
  if (lsRes.error || lsRes.status !== 0 || !Buffer.isBuffer(lsRes.stdout)) {
    // Source nested repo has no HEAD commit (e.g. unborn branch); fall back to current filtered tree.
    return initializeOrphanGitRepo(targetSubdir, subdirLargeFiles, gitBinary);
  }
  const largeSet = new Set(subdirLargeFiles);
  const stageParent = dirname(dirname(targetSubdir));
  const stageDir = mkdtempSync(join(stageParent, ".ithaca-gitstage-"));
  try {
    const entries = lsRes.stdout.toString("utf8").split("\0").filter(Boolean);
    const pendingLinks: Array<{ innerRel: string; target: string }> = [];
    for (const entry of entries) {
      const tabIdx = entry.indexOf("\t");
      if (tabIdx <= 0) continue;
      const meta = entry.slice(0, tabIdx).trim().split(/\s+/);
      const innerRel = entry.slice(tabIdx + 1);
      const [mode, objType, objSha] = meta;
      if (!mode || !objType || !objSha || objType !== "blob" || !innerRel) continue;
      if (innerRel.includes("\\") || isAbsolute(innerRel) || innerRel.split("/").some(p => !p || p === "." || p === "..")) {
        continue;
      }
      if (isGitSegment(innerRel) || (!includeNodeModules && isNodeModulesSegment(innerRel))) continue;
      if (largeSet.has(innerRel)) continue;
      const fullRel = subdirPrefix + innerRel;
      if (!readable(fullRel)) continue;

      const sizeRes = runGit(gitBinary, originSubdir, ["cat-file", "-s", objSha]);
      const byteLen = Number(sizeRes.stdout?.trim());
      if (sizeRes.error || sizeRes.status !== 0 || !Number.isFinite(byteLen) || byteLen > LARGE_FILE_THRESHOLD_BYTES) {
        continue;
      }
      const blobRes = runGitBuffer(gitBinary, originSubdir, ["cat-file", "blob", objSha]);
      if (blobRes.error || blobRes.status !== 0 || !Buffer.isBuffer(blobRes.stdout)) continue;

      if (mode === "120000") {
        pendingLinks.push({ innerRel, target: blobRes.stdout.toString("utf8") });
        continue;
      }
      const dst = join(stageDir, innerRel);
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, blobRes.stdout, { mode: mode === "100755" ? 0o755 : 0o644 });
    }
    for (const { innerRel, target } of pendingLinks) {
      if (!target || isAbsolute(target)) continue;
      const dst = join(stageDir, innerRel);
      const resolvedTarget = resolve(dirname(dst), target);
      if (!inside(stageDir, resolvedTarget)) continue;
      const targetInnerRel = relative(stageDir, resolvedTarget).split("\\").join("/");
      if (!readable(subdirPrefix + targetInnerRel)) continue;
      if (lstatSync(dst, { throwIfNoEntry: false })) continue;
      mkdirSync(dirname(dst), { recursive: true });
      symlinkSync(target, dst);
    }

    const head = initializeOrphanGitRepo(stageDir, subdirLargeFiles, gitBinary);
    if (!head) return null;
    const targetGitDir = join(targetSubdir, ".git");
    rmSync(targetGitDir, { recursive: true, force: true });
    renameSync(join(stageDir, ".git"), targetGitDir);
    // Sync index to HEAD without touching targetSubdir's dirty working-tree files so `git diff` yields cumulative edits vs HEAD.
    runGit(gitBinary, targetSubdir, ["reset", "-q", "HEAD"]);
    return head;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function escapeGitignorePath(rel: string): string {
  return rel.replace(/([\\*?[\]])/g, "\\$1");
}

function writeGitExclude(worktreeDir: string, largeFiles: Iterable<string>): void {
  const infoDir = join(worktreeDir, ".git", "info");
  mkdirSync(infoDir, { recursive: true });
  const lines: string[] = [...DEFAULT_GIT_EXCLUDE_ENTRIES];
  const sortedLarge = [...new Set(largeFiles)].sort(compareCodeUnits);
  for (const rel of sortedLarge) {
    lines.push("/" + escapeGitignorePath(rel));
  }
  writeFileSync(join(infoDir, "exclude"), lines.join("\n") + "\n", "utf8");
}

function initializeOrphanGitRepo(
  worktreeDir: string,
  largeFiles: Iterable<string>,
  gitBinary: string,
): string | null {
  const gitDir = join(worktreeDir, ".git");
  const initRes = runGit(gitBinary, worktreeDir, ["init", "-q"]);
  if (initRes.error || initRes.status !== 0) {
    rmSync(gitDir, { recursive: true, force: true });
    return null;
  }
  writeGitExclude(worktreeDir, largeFiles);
  const addRes = runGit(gitBinary, worktreeDir, ["add", "-A"]);
  if (addRes.error || addRes.status !== 0) {
    rmSync(gitDir, { recursive: true, force: true });
    return null;
  }
  const commitRes = runGit(gitBinary, worktreeDir, ["commit", "-q", "--allow-empty", "-m", "ithaca-base"]);
  if (commitRes.error || commitRes.status !== 0) {
    rmSync(gitDir, { recursive: true, force: true });
    return null;
  }
  const headRes = runGit(gitBinary, worktreeDir, ["rev-parse", "HEAD"]);
  const head = headRes.stdout?.trim();
  if (headRes.error || headRes.status !== 0 || !head) {
    rmSync(gitDir, { recursive: true, force: true });
    return null;
  }
  return head;
}

function discoverNestedGitRoots(
  source: string,
  allowDir: (rel: string) => boolean,
  dir = "",
  found: string[] = [],
): string[] {
  let entries;
  try {
    entries = readdirSync(join(source, dir), { withFileTypes: true });
  } catch (error) {
    if (permissionDenied(error) || (error as NodeJS.ErrnoException).code === "ENOENT") return found;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const rel = dir ? dir + "/" + entry.name : entry.name;
    if (!allowDir(rel)) continue;
    if (lstatSync(join(source, rel, ".git"), { throwIfNoEntry: false }) !== undefined) {
      found.push(rel);
    }
    discoverNestedGitRoots(source, allowDir, rel, found);
  }
  return found;
}

function* walkDir(
  root: string,
  skipEntry: (rel: string) => boolean,
  dir = "",
): Generator<{ rel: string; path: string; link: boolean }> {
  let entries;
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true });
  } catch (error) {
    if (permissionDenied(error) || (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const rel = dir ? dir + "/" + entry.name : entry.name;
    if (skipEntry(rel)) continue;
    if (entry.isDirectory()) yield* walkDir(root, skipEntry, rel);
    else if (entry.isFile() || entry.isSymbolicLink()) {
      yield { rel, path: join(root, rel), link: entry.isSymbolicLink() };
    }
  }
}

function readCopyFile(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if (permissionDenied(error)) return null;
    throw error;
  }
}

function textFile(bytes: Buffer): boolean {
  return !bytes.includes(0) && isUtf8(bytes);
}

function streamSha256Hex(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(STREAM_HASH_CHUNK_BYTES);
    while (true) {
      const read = readSync(fd, buf, 0, buf.length, null);
      if (read === 0) break;
      hash.update(buf.subarray(0, read));
    }
    return hash.digest("hex");
  } catch (error) {
    if (permissionDenied(error) || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function peekIsBinary(path: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.allocUnsafe(BINARY_PEEK_BYTES);
    const read = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, read).includes(0);
  } catch (error) {
    if (permissionDenied(error)) return true;
    throw error;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function toStatEntry(stat: { size: number; mtimeMs: number; mode: number }): FileStatEntry {
  return { size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 };
}

function copyLinkSafe(
  source: string,
  path: string,
  dest: string,
  allowTarget: (rel: string) => boolean,
): void {
  // An overlay may already have materialized this path as a directory.
  if (lstatSync(dest, { throwIfNoEntry: false })) return;
  const link = readlinkSync(path);
  if (isAbsolute(link) || !inside(source, resolve(dirname(path), link))) return;
  let target: string;
  try {
    target = realpathSync(path);
  } catch {
    return;
  }
  const rel = relative(source, target);
  if (!inside(source, target) || isGitSegment(rel) || !allowTarget(rel)) return;
  const stat = statSync(target);
  if (!stat.isFile() && !stat.isDirectory()) return;
  mkdirSync(dirname(dest), { recursive: true });
  symlinkSync(relative(dirname(path), target) || ".", dest);
}

function resolveMaterializeReadDeny(options: MaterializeBackendOptions): string[] {
  if (options.readDeny) return options.readDeny.map(normalizeDenyPattern);
  if (options.identity) return workspaceReadDeny(options.identity, options.capabilities);
  return options.deny
    .map(normalizeDenyPattern)
    .filter(pattern => !DEFAULT_WRITE_DENY_SET.has(pattern));
}

export function materializeIsolatedWorktree(options: MaterializeBackendOptions): WorktreeBackendManifest {
  const {
    branch,
    store,
    capabilities,
    parentManifest,
    overlay,
    deliverPaths,
  } = options;
  const includeNodeModules = options.materializeNodeModules ?? true;
  const gitBinary = options.gitBinary ?? "git";
  const requestedMode: IsolatedBackendKind = options.requestedMode ?? "git_worktree";
  const source = realpathSync(options.sourceRoot);
  const dir = branch.workspaceRef!;
  const readDeny = resolveMaterializeReadDeny(options);
  const roots = capabilities.flatMap(cap => cap.kind === "fs.read" ? cap.roots : []);
  const readable = (rel: string) => allowsPath(rel, roots, readDeny);
  const allowWalkEntry = (rel: string) => {
    if (isGitSegment(rel)) return false;
    if (!includeNodeModules && isNodeModulesSegment(rel)) return false;
    return allowsPath(rel, ["."], readDeny);
  };

  const hashes: Record<string, string> = Object.create(null);
  const largeFileHashes: Record<string, string | null> = Object.create(null);
  const forkBaseline: Record<string, { sha256: string | null; executable: boolean }> = Object.create(null);
  const stats: Record<string, FileStatEntry> = Object.create(null);
  const binary = new Set<string>();
  const executable = new Set<string>();
  const largeFiles = new Set<string>();
  const inheritedArtifacts: Record<string, string> = Object.create(null);

  if (parentManifest) {
    for (const [rel, hash] of Object.entries(parentManifest.hashes)) {
      if (!isGitSegment(rel) && readable(rel)) hashes[rel] = hash;
    }
    for (const [rel, hash] of Object.entries(parentManifest.largeFileHashes ?? {})) {
      if (!isGitSegment(rel) && readable(rel)) largeFileHashes[rel] = hash;
    }
    for (const rel of parentManifest.executable ?? []) {
      if (!isGitSegment(rel) && readable(rel)) executable.add(rel);
    }
    for (const rel of parentManifest.binary) {
      if (!isGitSegment(rel) && readable(rel)) binary.add(rel);
    }
    for (const rel of parentManifest.largeFiles ?? []) {
      if (!isGitSegment(rel) && readable(rel)) largeFiles.add(rel);
    }
  }

  const links: Array<{ rel: string; path: string; inNodeModules: boolean }> = [];
  for (const entry of walkDir(source, rel => !allowWalkEntry(rel))) {
    const { rel, path, link } = entry;
    if (!readable(rel)) continue;
    const inNodeModules = isNodeModulesSegment(rel);
    if (link) {
      links.push({ rel, path, inNodeModules });
      continue;
    }
    let srcStat;
    try {
      srcStat = statSync(path);
    } catch (error) {
      if (permissionDenied(error) || (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const mode = srcStat.mode & 0o777;
    const isLarge = srcStat.size > LARGE_FILE_THRESHOLD_BYTES;

    if (inNodeModules) {
      // Materialize allowed node_modules files via CoW without polluting hashes/stats or git.
      const dest = join(dir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileCow(path, dest, mode);
      continue;
    }

    const inherited = Object.hasOwn(overlay, rel) ? overlay[rel] : undefined;
    if (inherited?.deleted || inherited?.stagedArtifactId) {
      if (!parentManifest && !isLarge) {
        const bytes = readCopyFile(path);
        if (bytes) {
          if (mode & 0o111) executable.add(rel);
          hashes[rel] = sha256Hex(bytes);
          if (!textFile(bytes)) binary.add(rel);
        }
      } else if (!parentManifest && isLarge) {
        if (mode & 0o111) executable.add(rel);
        largeFiles.add(rel);
        largeFileHashes[rel] = streamSha256Hex(path);
        if (peekIsBinary(path)) binary.add(rel);
      }
      continue;
    }

    const dest = join(dir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    if (!copyFileCow(path, dest, mode)) continue;

    if (isLarge) {
      const destHash = streamSha256Hex(dest);
      forkBaseline[rel] = { sha256: destHash, executable: (mode & 0o111) !== 0 };
      if (!parentManifest) {
        if (mode & 0o111) executable.add(rel);
        largeFiles.add(rel);
        largeFileHashes[rel] = destHash;
        if (peekIsBinary(path)) binary.add(rel);
        stats[rel] = toStatEntry(statSync(dest));
      } else {
        largeFiles.add(rel);
        if (!Object.hasOwn(largeFileHashes, rel)) largeFileHashes[rel] = destHash;
        if (options.netChangesOnly) stats[rel] = toStatEntry(statSync(dest));
      }
      continue;
    }

    const bytes = readCopyFile(dest);
    if (!bytes) continue;
    const hash = sha256Hex(bytes);
    forkBaseline[rel] = { sha256: hash, executable: (mode & 0o111) !== 0 };
    if (!parentManifest) {
      if (mode & 0o111) executable.add(rel);
      hashes[rel] = hash;
      if (!textFile(bytes)) binary.add(rel);
      stats[rel] = toStatEntry(statSync(dest));
    } else if (
      options.netChangesOnly ||
      (Object.hasOwn(hashes, rel) &&
        hashes[rel] === hash &&
        (!parentManifest.executable || ((mode & 0o111) !== 0) === executable.has(rel)))
    ) {
      // Only fast-skip inherited files whose content and mode match the effective baseline.
      stats[rel] = toStatEntry(statSync(dest));
    }
  }

  for (const [rel, entry] of Object.entries(overlay)) {
    if (isGitSegment(rel) || (!includeNodeModules && isNodeModulesSegment(rel)) || !readable(rel)) continue;
    if (!entry.deleted && !entry.stagedArtifactId) continue;
    if (entry.stagedArtifactId) inheritedArtifacts[rel] = entry.stagedArtifactId;
    const dest = resolve(dir, rel);
    if (relative(dir, dest) !== rel || !inside(dir, dest)) throw new Error("Unsafe inherited overlay path");
    delete stats[rel];
    largeFiles.delete(rel);
    delete largeFileHashes[rel];
    if (entry.baseSha256 === null) {
      delete hashes[rel];
      executable.delete(rel);
      binary.delete(rel);
    } else {
      hashes[rel] = entry.baseSha256;
      if (entry.baseExecutable === true) executable.add(rel);
      else if (entry.baseExecutable === false) executable.delete(rel);
    }
    if (entry.deleted) {
      delete forkBaseline[rel];
      continue;
    }
    const content = store.readArtifactBytes(entry.stagedArtifactId!);
    if (content === null || sha256Hex(content) !== entry.stagedSha256) throw new Error("Invalid inherited artifact");
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, { flag: "wx" });
    const original = lstatSync(join(source, rel), { throwIfNoEntry: false });
    let perms = original?.isFile() ? original.mode & 0o777 : 0o666 & ~process.umask();
    if (entry.executable === true && !(perms & 0o111)) perms |= ((perms & 0o444) >> 2) || 0o100;
    else if (entry.executable === false) perms &= ~0o111;
    chmodSync(dest, perms);
    forkBaseline[rel] = { sha256: entry.stagedSha256, executable: (perms & 0o111) !== 0 };
    if (options.netChangesOnly) stats[rel] = toStatEntry(statSync(dest));
  }

  // Install links last so no copy or overlay write can traverse them.
  for (const { rel, path, inNodeModules } of links) {
    if (Object.hasOwn(overlay, rel)) continue;
    copyLinkSafe(
      source,
      path,
      join(dir, rel),
      targetRel => (inNodeModules || includeNodeModules || !isNodeModulesSegment(targetRel)) && readable(targetRel),
    );
  }

  let backend: IsolatedBackendKind = "worktree_copy";
  let baseCommit: string | null = null;
  const gitSupported = probeGitSupport(gitBinary);
  if (requestedMode === "git_worktree" && gitSupported) {
    const commit = initializeOrphanGitRepo(dir, largeFiles, gitBinary);
    if (commit) {
      backend = "git_worktree";
      baseCommit = commit;
    }
  }
  const originRoot = parentManifest ? resolve(options.workspaceRoot) : source;
  const sourceHasRootGit = lstatSync(join(originRoot, ".git"), { throwIfNoEntry: false }) !== undefined;
  if (gitSupported && (requestedMode === "worktree_copy" || !sourceHasRootGit)) {
    const nestedGitRoots = discoverNestedGitRoots(originRoot, rel => allowsPath(rel, ["."], readDeny));
    nestedGitRoots.sort((a, b) => {
      const depthDiff = a.split("/").length - b.split("/").length;
      return depthDiff !== 0 ? depthDiff : compareCodeUnits(a, b);
    });
    for (const subdir of nestedGitRoots) {
      if (!lstatSync(join(dir, subdir), { throwIfNoEntry: false })?.isDirectory()) continue;
      const prefix = subdir + "/";
      const subdirLargeFiles: string[] = [];
      for (const rel of largeFiles) {
        if (rel.startsWith(prefix)) subdirLargeFiles.push(rel.slice(prefix.length));
      }
      initializeNestedOrphanGitBaseline({
        originSubdir: join(originRoot, subdir),
        targetSubdir: join(dir, subdir),
        subdirPrefix: prefix,
        subdirLargeFiles,
        gitBinary,
        includeNodeModules,
        readable,
      });
    }
  }

  return {
    workspaceKey: resolve(options.workspaceRoot),
    hashes,
    ...(Object.keys(largeFileHashes).length > 0 ? { largeFileHashes } : {}),
    forkBaseline,
    ...(options.netChangesOnly ? { netChangesOnly: true } : {}),
    inheritedArtifacts,
    binary: [...binary],
    executable: parentManifest && !parentManifest.executable ? undefined : [...executable],
    backend,
    baseCommit,
    stats,
    largeFiles: [...largeFiles].sort(compareCodeUnits),
    ...(deliverPaths !== undefined ? { deliverPaths: [...deliverPaths] } : {}),
    materializedNodeModules: includeNodeModules,
  };
}

function baselineLargeFileHash(workspaceRoot: string, rel: string): string | null {
  try {
    const wsReal = realpathSync(workspaceRoot);
    const full = resolve(wsReal, rel);
    if (!inside(wsReal, full)) return null;
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    const real = realpathSync(full);
    if (!inside(wsReal, real)) return null;
    return streamSha256Hex(real);
  } catch {
    return null;
  }
}

export function harvestIsolatedWorktree(
  options: HarvestBackendOptions,
  manifest: WorktreeBackendManifest,
): ProposalPatchDraft[] {
  const { branch, store, capabilities, workspaceRoot } = options;
  const dir = branch.workspaceRef!;
  if (realpathSync(dir) !== dir || manifest.workspaceKey !== resolve(workspaceRoot)) {
    throw new Error("Worktree project or directory changed");
  }

  const effectiveDeliverPaths = options.deliverPaths !== undefined ? options.deliverPaths : manifest.deliverPaths;
  if (Array.isArray(effectiveDeliverPaths) && effectiveDeliverPaths.length === 0) {
    return [];
  }

  const useNetBaseline = Boolean((options.netChangesOnly ?? manifest.netChangesOnly) && manifest.forkBaseline);
  const writeDeny = [...new Set([...WORKSPACE_WRITE_DENY, ...options.deny].map(normalizeDenyPattern))];
  const writeRoots = capabilities.flatMap(cap => cap.kind === "fs.write" ? cap.roots : []);
  const binary = new Set(manifest.binary);
  const executable = useNetBaseline
    ? new Set(Object.entries(manifest.forkBaseline!).filter(([, v]) => v.executable).map(([k]) => k))
    : new Set(manifest.executable);
  const hasExecutableBaseline = useNetBaseline || Boolean(manifest.executable);
  const largeFiles = new Set(manifest.largeFiles ?? []);
  const stats = manifest.stats;
  const remainingHashes = useNetBaseline
    ? new Map(
        Object.entries(manifest.forkBaseline!)
          .filter(([rel, v]) => !largeFiles.has(rel) && v.sha256 !== null)
          .map(([rel, v]) => [rel, v.sha256!]),
      )
    : new Map(Object.entries(manifest.hashes));
  const remainingLarge = useNetBaseline
    ? new Set([...largeFiles].filter(rel => Object.hasOwn(manifest.forkBaseline!, rel)))
    : new Set(largeFiles);
  const resolveLargeBase = (rel: string): string | null => {
    if (useNetBaseline && Object.hasOwn(manifest.forkBaseline!, rel)) {
      return manifest.forkBaseline![rel]!.sha256;
    }
    if (manifest.largeFileHashes && Object.hasOwn(manifest.largeFileHashes, rel)) {
      return manifest.largeFileHashes[rel]!;
    }
    return baselineLargeFileHash(workspaceRoot, rel);
  };
  const target = createWorkspaceView({ mode: "direct", rootDir: workspaceRoot });
  const patches: ProposalPatchDraft[] = [];

  const deliverable = (rel: string): boolean => {
    if (hasSegment(rel, HARVEST_EXCLUDED_SEGMENTS)) return false;
    if (!allowsPath(rel, writeRoots, writeDeny)) return false;
    if (effectiveDeliverPaths !== undefined) {
      return matchesDeliverPaths(rel, effectiveDeliverPaths, writeDeny);
    }
    return true;
  };

  function record(
    rel: string,
    baseSha256: string | null,
    bytes: Buffer | null,
    targetSha256: string | null,
    isExecutable?: boolean,
  ) {
    const operation = bytes === null ? "delete" : baseSha256 === null ? "create" : "modify";
    const isBinary = bytes ? !textFile(bytes) : binary.has(rel);
    const content = isBinary ? bytes : bytes?.toString("utf8") ?? null;
    const baseExecutable = baseSha256 && hasExecutableBaseline ? executable.has(rel) : undefined;
    let base: string | null = null;
    try {
      if (baseSha256 && !isBinary && !binary.has(rel)) {
        const original = target.readPatchBase(rel);
        if (original && sha256Hex(original) === baseSha256) base = original.toString("utf8");
      }
    } catch {
      // A changed path is still reviewable by hash. Join revalidates the target.
    }
    const stagedArtifactId = content === null ? null : store.createArtifact({
      identityId: branch.identityId,
      branchId: branch.id,
      kind: "staged_file",
      path: rel,
      content,
      secrecy: branch.taint.length ? branch.taint : branch.secrecyCeiling,
      evidenceKind: "tool_observation",
    }).id;
    let preview: string;
    if (isBinary) {
      const size = bytes ? bytes.length + " bytes, " : "";
      const hash = (targetSha256 ?? baseSha256)!.slice(0, 12);
      preview = `binary ${operation} ${rel} (${size}sha256 ${hash})`;
    } else if (baseSha256 && base === null) {
      preview = operation + " " + rel + " (baseline " + baseSha256 + ")";
    } else {
      preview = diffPreview(rel, base, typeof content === "string" ? content : null);
    }
    if (isExecutable !== undefined && isExecutable !== (baseExecutable ?? false)) {
      preview += isExecutable ? "\nmode +x" : "\nmode -x";
    }
    patches.push({
      relativePath: rel,
      operation,
      baseSha256,
      targetSha256,
      stagedArtifactId,
      binary: isBinary,
      baseExecutable,
      executable: isExecutable,
      ...(Object.hasOwn(manifest.inheritedArtifacts, rel) && { inheritedArtifactId: manifest.inheritedArtifacts[rel] }),
      diffPreview: preview,
    });
  }

  const nowMs = Date.now();
  const skipWalkEntry = (rel: string) =>
    hasSegment(rel, HARVEST_EXCLUDED_SEGMENTS) || !allowsPath(rel, ["."], writeDeny);

  for (const { rel, path, link } of walkDir(dir, skipWalkEntry)) {
    const base = remainingHashes.get(rel) ?? null;
    remainingHashes.delete(rel);
    const isLarge = remainingLarge.delete(rel);
    if (link || !deliverable(rel)) continue;

    let st;
    try {
      st = statSync(path);
    } catch (error) {
      if (permissionDenied(error) || (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const mode = st.mode & 0o777;
    const isExecutable = (mode & 0o111) !== 0;
    const prevStat = stats && Object.hasOwn(stats, rel) ? stats[rel] : undefined;
    const statUnchanged =
      prevStat !== undefined &&
      prevStat.size === st.size &&
      prevStat.mode === mode &&
      prevStat.mtimeMs === st.mtimeMs &&
      Math.abs(nowMs - st.mtimeMs) > STAT_RACE_WINDOW_MS;

    if (statUnchanged && (base !== null || isLarge)) {
      continue;
    }

    if (isLarge || st.size > LARGE_FILE_THRESHOLD_BYTES) {
      const currentHash = streamSha256Hex(path);
      if (!currentHash) continue;
      const effectiveBase = base ?? (isLarge ? resolveLargeBase(rel) : null);
      if (
        effectiveBase !== null &&
        currentHash === effectiveBase &&
        (!hasExecutableBaseline || isExecutable === executable.has(rel))
      ) {
        continue;
      }
      const bytes = readCopyFile(path);
      if (!bytes) continue;
      record(rel, effectiveBase, bytes, currentHash, isExecutable);
      continue;
    }

    const bytes = readCopyFile(path);
    if (!bytes) continue;
    const hash = sha256Hex(bytes);
    if (hash !== base || (hasExecutableBaseline && isExecutable !== executable.has(rel))) {
      record(rel, base, bytes, hash, isExecutable);
    }
  }

  const worktree = createWorkspaceView({ mode: "direct", rootDir: dir });
  for (const [rel, base] of remainingHashes) {
    remainingLarge.delete(rel);
    if (!deliverable(rel)) continue;
    try {
      // A replacement symlink, directory or device is never a deletion.
      if (worktree.readPatchBase(rel) !== null) continue;
    } catch {
      continue;
    }
    record(rel, base, null, null);
  }

  for (const rel of remainingLarge) {
    if (!deliverable(rel)) continue;
    try {
      if (worktree.readPatchBase(rel) !== null) continue;
    } catch {
      continue;
    }
    const baseHash = resolveLargeBase(rel);
    if (!baseHash) continue;
    record(rel, baseHash, null, null);
  }

  return patches.sort((a, b) => compareCodeUnits(a.relativePath, b.relativePath));
}

export function captureWorkspaceFingerprint(
  workspaceRoot: string,
  deny: string[] = [],
): WorkspaceFingerprint {
  const root = realpathSync(workspaceRoot);
  const normalizedDeny = deny.map(normalizeDenyPattern);
  const fingerprint: WorkspaceFingerprint = Object.create(null);
  const skipEntry = (rel: string) =>
    hasSegment(rel, FINGERPRINT_EXCLUDED_SEGMENTS) ||
    (normalizedDeny.length > 0 && !allowsPath(rel, ["."], normalizedDeny));

  for (const { rel, path } of walkDir(root, skipEntry)) {
    try {
      const stat = lstatSync(path);
      fingerprint[rel] = toStatEntry(stat);
    } catch (error) {
      if (permissionDenied(error) || (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return fingerprint;
}

export function detectWorkspaceEscape(
  before: WorkspaceFingerprint,
  after: WorkspaceFingerprint,
): WorkspaceEscapeReport {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const rel of Object.keys(before)) {
    seen.add(rel);
    const prev = before[rel]!;
    const next = Object.hasOwn(after, rel) ? after[rel] : undefined;
    if (!next || prev.size !== next.size || prev.mtimeMs !== next.mtimeMs || prev.mode !== next.mode) {
      touched.push(rel);
    }
  }
  for (const rel of Object.keys(after)) {
    if (!seen.has(rel)) {
      touched.push(rel);
    }
  }
  touched.sort(compareCodeUnits);
  return { escaped: touched.length > 0, touchedPaths: touched };
}

export function probeBwrapSupport(
  worktreeBaseDir?: string,
  options?: { bwrapBinary?: string },
): boolean {
  const bwrapBinary = options?.bwrapBinary ?? "bwrap";
  const baseDir = worktreeBaseDir?.trim() || tmpdir();
  const cacheKey = `${bwrapBinary}\0${resolve(baseDir)}`;
  const cached = bwrapProbeCache.get(cacheKey);
  if (cached !== undefined) return cached;

  let dirA: string | null = null;
  let dirB: string | null = null;
  try {
    mkdirSync(baseDir, { recursive: true });
    const baseReal = realpathSync(baseDir);
    dirA = mkdtempSync(join(baseReal, "ithaca-bwrap-a-"));
    dirB = mkdtempSync(join(baseReal, "ithaca-bwrap-b-"));
    const result = spawnSync(
      bwrapBinary,
      ["--dev-bind", "/", "/", "--bind", dirA, dirB, "--", "true"],
      { stdio: "ignore", timeout: 5_000 },
    );
    const ok = result.status === 0 && !result.error;
    bwrapProbeCache.set(cacheKey, ok);
    return ok;
  } catch {
    bwrapProbeCache.set(cacheKey, false);
    return false;
  } finally {
    if (dirA) rmSync(dirA, { recursive: true, force: true });
    if (dirB) rmSync(dirB, { recursive: true, force: true });
  }
}

export function probeBwrapPidSupport(
  worktreeBaseDir?: string,
  options?: { bwrapBinary?: string },
): boolean {
  const bwrapBinary = options?.bwrapBinary ?? "bwrap";
  const baseDir = worktreeBaseDir?.trim() || tmpdir();
  const cacheKey = `${bwrapBinary}\0${resolve(baseDir)}`;
  const cached = bwrapPidProbeCache.get(cacheKey);
  if (cached !== undefined) return cached;
  if (!probeBwrapSupport(worktreeBaseDir, options)) {
    bwrapPidProbeCache.set(cacheKey, false);
    return false;
  }
  let dirA: string | null = null;
  let dirB: string | null = null;
  try {
    const baseReal = realpathSync(baseDir);
    dirA = mkdtempSync(join(baseReal, "ithaca-bwrap-pida-"));
    dirB = mkdtempSync(join(baseReal, "ithaca-bwrap-pidb-"));
    const result = spawnSync(
      bwrapBinary,
      ["--dev-bind", "/", "/", ...BWRAP_PID_ARGS, "--bind", dirA, dirB, "--", "true"],
      { stdio: "ignore", timeout: 5_000 },
    );
    const ok = result.status === 0 && !result.error;
    bwrapPidProbeCache.set(cacheKey, ok);
    return ok;
  } catch {
    bwrapPidProbeCache.set(cacheKey, false);
    return false;
  } finally {
    if (dirA) rmSync(dirA, { recursive: true, force: true });
    if (dirB) rmSync(dirB, { recursive: true, force: true });
  }
}

export function buildBwrapWrap(
  worktreeDir: string,
  workspaceRoot: string,
  bwrapBinary = "bwrap",
  options?: { isolatePid?: boolean },
): BwrapWrap {
  const wtReal = realpathSync(worktreeDir);
  const wsReal = realpathSync(workspaceRoot);
  const pidArgs = options?.isolatePid && probeBwrapPidSupport(dirname(wtReal), { bwrapBinary })
    ? BWRAP_PID_ARGS
    : [];
  return {
    file: bwrapBinary,
    argsPrefix: [
      "--dev-bind", "/", "/",
      ...pidArgs,
      "--bind", wtReal, wsReal,
      "--chdir", wsReal,
      "--",
    ],
  };
}

/**
 * Best-effort Linux /proc sweep killing detached fast-path background writers
 * (e.g. `nohup ... &`) whose cwd remains inside an isolated `ithaca-wt-*` directory
 * so a revoked/completed branch worktree is quiescent before harvesting.
 */
export function reapIsolatedWorktreeProcesses(worktreeDir: string): number {
  if (process.platform !== "linux" || !worktreeDir.includes("ithaca-wt-")) return 0;
  let targetReal: string;
  try {
    targetReal = realpathSync(worktreeDir);
  } catch {
    return 0;
  }
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return 0;
  }
  let killed = 0;
  const selfPid = process.pid;
  for (const name of entries) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    const pid = Number(name);
    if (pid === selfPid) continue;
    try {
      const cwdReal = realpathSync(`/proc/${name}/cwd`);
      if (cwdReal === targetReal || inside(targetReal, cwdReal)) {
        process.kill(pid, "SIGKILL");
        killed++;
      }
    } catch {
      // Process exited or belongs to another UID.
    }
  }
  return killed;
}
