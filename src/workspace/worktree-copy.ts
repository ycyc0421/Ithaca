import { isUtf8 } from "node:buffer";
import {
  accessSync, chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_READ_DENY } from "../config/config.ts";
import { sha256Hex } from "../contracts/ids.ts";
import type { IthacaStore } from "../contracts/interfaces.ts";
import type {
  BranchRecord, Capability, IdentityRecord, ProposalPatchDraft, WorkspaceMode, WorkspaceOverlayMap, WorktreeManifest,
} from "../contracts/types.ts";
import { allowsPath, WORKSPACE_WRITE_DENY } from "../policy/capabilities.ts";
import { createWorkspaceView, diffPreview } from "./overlay-fs.ts";

export interface AllocateWorktreeOptions {
  worktreeBaseDir?: string;
  ithacaHome?: string;
  env?: NodeJS.ProcessEnv;
}

export type RemovableWorktreeBranch = Pick<BranchRecord, "id" | "workspaceRef"> & {
  workspaceMode: WorkspaceMode | "git_worktree";
};

export function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

function unescapeMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

export function getMountFsType(targetPath: string, mountsContent?: string): string | null {
  let content = mountsContent;
  if (content === undefined) {
    if (process.platform !== "linux") return null;
    try {
      content = readFileSync("/proc/mounts", "utf8");
    } catch {
      return null;
    }
  }
  const normalizedTarget = resolve(targetPath);
  let bestMountLen = -1;
  let bestFsType: string | null = null;
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    const fields = line.split(/\s+/);
    const mountRaw = fields[1];
    const fsType = fields[2];
    if (!mountRaw || !fsType) continue;
    const mountPoint = unescapeMountPath(mountRaw);
    const matches = mountPoint === "/"
      ? normalizedTarget.startsWith("/")
      : normalizedTarget === mountPoint || normalizedTarget.startsWith(mountPoint + "/");
    if (matches && mountPoint.length > bestMountLen) {
      bestMountLen = mountPoint.length;
      bestFsType = fsType;
    }
  }
  return bestFsType;
}

function isWritableDir(dir: string): boolean {
  try {
    const stat = statSync(dir);
    if (!stat.isDirectory()) return false;
    accessSync(dir, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function selectWorktreeBaseDir(workspaceRoot: string, options?: AllocateWorktreeOptions): string {
  const root = realpathSync(workspaceRoot);
  const env = options?.env ?? process.env;
  const ithacaHomeRaw = options?.ithacaHome?.trim();
  const explicitRaw = options?.worktreeBaseDir?.trim() || env.ITHACA_WORKTREE_DIR?.trim();

  if (explicitRaw) {
    mkdirSync(explicitRaw, { recursive: true });
    const real = realpathSync(explicitRaw);
    accessSync(real, constants.W_OK | constants.X_OK);
    let insideIthacaWorktrees = false;
    if (ithacaHomeRaw) {
      try {
        const ithacaWt = realpathSync(join(ithacaHomeRaw, "worktrees"));
        insideIthacaWorktrees = inside(ithacaWt, real);
      } catch {
        insideIthacaWorktrees = false;
      }
    }
    if (inside(root, real) && !insideIthacaWorktrees) {
      throw new Error("Worktree base directory must be outside workspace");
    }
    return real;
  }

  if (ithacaHomeRaw) {
    const candidate = join(ithacaHomeRaw, "worktrees");
    mkdirSync(candidate, { recursive: true });
    const real = realpathSync(candidate);
    accessSync(real, constants.W_OK | constants.X_OK);
    return real;
  }

  const temp = realpathSync(tmpdir());
  if (process.platform === "linux" && getMountFsType(temp) === "tmpfs") {
    try {
      const varTmp = realpathSync("/var/tmp");
      if (isWritableDir(varTmp) && getMountFsType(varTmp) !== "tmpfs" && !inside(root, varTmp)) {
        return varTmp;
      }
    } catch {
      // Fall through to os.tmpdir().
    }
  }

  const parent = inside(root, temp) ? dirname(root) : temp;
  if (inside(root, parent)) throw new Error("No temporary directory outside workspace");
  return parent;
}

export function allocateWorktree(
  workspaceRoot: string,
  branchId: string,
  options?: AllocateWorktreeOptions,
): string {
  const parent = selectWorktreeBaseDir(workspaceRoot, options);
  return mkdtempSync(join(parent, `ithaca-wt-${branchId}-`));
}

function permissionDenied(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM";
}

function isFicloneFallbackError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EXDEV" || code === "EINVAL" || code === "ENOSYS";
}

export function copyFileCow(src: string, dst: string, mode?: number): boolean {
  try {
    copyFileSync(src, dst, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
  } catch (error) {
    if (permissionDenied(error)) return false;
    if (isFicloneFallbackError(error)) {
      try {
        copyFileSync(src, dst);
      } catch (fallbackError) {
        try {
          unlinkSync(dst);
        } catch {
          // Ignore cleanup errors for partial destination files.
        }
        if (permissionDenied(fallbackError)) return false;
        throw fallbackError;
      }
    } else {
      throw error;
    }
  }
  if (mode !== undefined) {
    chmodSync(dst, mode);
  }
  return true;
}

function prepareRemoval(dir: string, root: boolean, inGit = false) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  // Unlinking needs permissions on the directory only. Leave regular files
  // outside .git alone since a build may have hard-linked them from an external cache.
  if (stat.uid === process.getuid?.() && (stat.mode & 0o700) !== 0o700) {
    chmodSync(dir, stat.mode | 0o700);
  }
  if (root) {
    const modules = join(dir, "node_modules");
    if (lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(modules);
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = join(dir, entry.name);
    if (entry.isDirectory()) {
      prepareRemoval(child, false, inGit || entry.name === ".git");
    } else if (inGit && entry.isFile()) {
      // Isolated worktree .git objects/packfiles (0o444) are owned by this worktree only.
      const fileStat = lstatSync(child, { throwIfNoEntry: false });
      if (fileStat?.isFile() && fileStat.uid === process.getuid?.() && (fileStat.mode & 0o200) === 0) {
        chmodSync(child, fileStat.mode | 0o200);
      }
    }
  }
}

export function removeWorktreeDirectory(dir: string, branchId: string) {
  // Legacy worktree_copy records can reference the real workspace.
  if (!basename(dir).startsWith(`ithaca-wt-${branchId}-`)) return false;
  try {
    prepareRemoval(dir, true);
    rmSync(dir, { recursive: true, force: true });
    return true;
  } catch (error) {
    if (!permissionDenied(error)) throw error;
    // Retain ownership metadata so recovery can retry later.
    return false;
  }
}

export function removeWorktree(branch: RemovableWorktreeBranch, store: IthacaStore) {
  const dir = branch.workspaceRef;
  if (
    (branch.workspaceMode === "worktree_copy" || branch.workspaceMode === "git_worktree") &&
    dir &&
    removeWorktreeDirectory(dir, branch.id)
  ) {
    store.clearWorktree(branch.id);
  }
}

export function workspaceDeny(identity: IdentityRecord, capabilities: Capability[]) {
  return [
    ...WORKSPACE_WRITE_DENY,
    ...DEFAULT_READ_DENY,
    ...[...identity.defaultCapabilities, ...capabilities].flatMap(cap => cap.kind === "fs.read" ? cap.deny ?? [] : []),
    ...identity.revokedScopes.filter(tag => tag.startsWith("path:")).map(tag => tag.slice(5)),
  ].map(pattern => pattern.replace(/^(?:\.\/|\/)+/, "") || ".");
}

function excluded(path: string) {
  // A live node_modules link would bypass descendant denies (including
  // **/.env) and expose the host dependency tree to shell writes.
  return path.split("/").some(part => part === ".git" || part === "node_modules");
}

function* walk(root: string, deny: string[], dir = ""): Generator<{ rel: string; path: string; link: boolean }> {
  let entries;
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true });
  } catch (error) {
    if (permissionDenied(error)) return;
    throw error;
  }
  for (const entry of entries) {
    const rel = dir ? dir + "/" + entry.name : entry.name;
    if (excluded(rel) || !allowsPath(rel, ["."], deny)) continue;
    if (entry.isDirectory()) yield* walk(root, deny, rel);
    else if (entry.isFile() || entry.isSymbolicLink()) {
      yield { rel, path: join(root, rel), link: entry.isSymbolicLink() };
    }
  }
}

function readCopyFile(path: string) {
  try {
    return readFileSync(path);
  } catch (error) {
    if (permissionDenied(error)) return null;
    throw error;
  }
}

function textFile(bytes: Buffer) {
  return !bytes.includes(0) && isUtf8(bytes);
}

function copyLink(source: string, path: string, dest: string, readable: (rel: string) => boolean) {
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
  if (!inside(source, target) || excluded(rel) || !readable(rel)) return;
  const stat = statSync(target);
  if (!stat.isFile() && !stat.isDirectory()) return;
  mkdirSync(dirname(dest), { recursive: true });
  symlinkSync(relative(dirname(path), target) || ".", dest);
}

interface WorktreeOptions {
  branch: BranchRecord;
  store: IthacaStore;
  workspaceRoot: string;
  capabilities: Capability[];
  deny: string[];
  deliverPaths?: string[];
}

export function materializeWorktree(options: WorktreeOptions & {
  sourceRoot: string;
  parentManifest?: WorktreeManifest;
  overlay: WorkspaceOverlayMap;
}): WorktreeManifest {
  const { branch, store, capabilities, deny, parentManifest, overlay } = options;
  const source = realpathSync(options.sourceRoot);
  const dir = branch.workspaceRef!;
  const roots = capabilities.flatMap(cap => cap.kind === "fs.read" ? cap.roots : []);
  const readable = (rel: string) => allowsPath(rel, roots, deny);
  const hashes: Record<string, string> = Object.create(null);
  const binary = new Set<string>();
  const executable = new Set<string>();
  const inheritedArtifacts: Record<string, string> = Object.create(null);
  // A nested worker inherits the original project's hashes, including files
  // already deleted by the parent and creations with no original baseline.
  if (parentManifest) {
    for (const [rel, hash] of Object.entries(parentManifest.hashes)) {
      if (readable(rel)) hashes[rel] = hash;
    }
    for (const rel of parentManifest.executable ?? []) if (readable(rel)) executable.add(rel);
    for (const rel of parentManifest.binary) if (readable(rel)) binary.add(rel);
  }

  const links = [];
  for (const entry of walk(source, deny)) {
    const { rel, path, link } = entry;
    if (!readable(rel)) continue;
    if (link) {
      links.push(entry);
      continue;
    }
    let mode: number;
    try {
      mode = statSync(path).mode & 0o777;
    } catch (error) {
      if (permissionDenied(error)) continue;
      throw error;
    }
    const inherited = Object.hasOwn(overlay, rel) ? overlay[rel] : undefined;
    if (inherited?.deleted || inherited?.stagedArtifactId) {
      if (!parentManifest) {
        const bytes = readCopyFile(path);
        if (!bytes) continue;
        if (mode & 0o111) executable.add(rel);
        hashes[rel] = sha256Hex(bytes);
        if (!textFile(bytes)) binary.add(rel);
      }
      continue;
    }
    const dest = join(dir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    if (!copyFileCow(path, dest, mode)) continue;
    if (!parentManifest) {
      const bytes = readCopyFile(dest);
      if (!bytes) continue;
      if (mode & 0o111) executable.add(rel);
      hashes[rel] = sha256Hex(bytes);
      if (!textFile(bytes)) binary.add(rel);
    }
  }

  for (const [rel, entry] of Object.entries(overlay)) {
    if (excluded(rel) || !readable(rel)) continue;
    if (!entry.deleted && !entry.stagedArtifactId) continue;
    // Only a staged revision identifies an inherited edit. A read baseline
    // can later be reused by an independent deletion on the parent.
    if (entry.stagedArtifactId) inheritedArtifacts[rel] = entry.stagedArtifactId;
    const dest = resolve(dir, rel);
    if (relative(dir, dest) !== rel || !inside(dir, dest)) throw new Error("Unsafe inherited overlay path");
    if (entry.baseSha256 === null) {
      delete hashes[rel];
      executable.delete(rel);
      binary.delete(rel);
    } else {
      hashes[rel] = entry.baseSha256;
      if (entry.baseExecutable === true) executable.add(rel);
      else if (entry.baseExecutable === false) executable.delete(rel);
    }
    if (entry.deleted) continue;
    const content = store.readArtifactBytes(entry.stagedArtifactId!);
    if (content === null || sha256Hex(content) !== entry.stagedSha256) throw new Error("Invalid inherited artifact");
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, { flag: "wx" });
    const original = lstatSync(join(source, rel), { throwIfNoEntry: false });
    let perms = original?.isFile() ? original.mode & 0o777 : 0o666 & ~process.umask();
    if (entry.executable === true && !(perms & 0o111)) perms |= ((perms & 0o444) >> 2) || 0o100;
    else if (entry.executable === false) perms &= ~0o111;
    chmodSync(dest, perms);
  }

  // Install links last so no copy or overlay write can traverse them.
  for (const { rel, path } of links) {
    if (!Object.hasOwn(overlay, rel)) copyLink(source, path, join(dir, rel), readable);
  }
  return {
    workspaceKey: resolve(options.workspaceRoot), hashes, inheritedArtifacts, binary: [...binary],
    executable: parentManifest && !parentManifest.executable ? undefined : [...executable],
  };
}

function matchesGlobPattern(value: string, pattern: string): boolean {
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

function normalizeRelativeDeliverPattern(pattern: string): string | undefined {
  const cleaned = pattern.replace(/^(?:\.\/)+/, "");
  if (!cleaned || cleaned.includes("\0") || cleaned.includes("\\") || cleaned.startsWith("/")) return undefined;
  const parts: string[] = [];
  for (const part of cleaned.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.pop()) return undefined;
    } else {
      parts.push(part);
    }
  }
  return parts.join("/") || ".";
}

export function matchesDeliverPaths(rel: string, deliverPaths: string[], writeDeny: string[]): boolean {
  if (!allowsPath(rel, ["."], writeDeny)) return false;
  for (const raw of deliverPaths) {
    const pattern = normalizeRelativeDeliverPattern(raw);
    if (!pattern) continue;
    if (!pattern.includes("*")) {
      if (allowsPath(rel, [pattern], writeDeny)) return true;
      continue;
    }
    if (pattern.endsWith("/**") && pattern.length > 3) {
      const prefix = pattern.slice(0, -3);
      if (rel === prefix || rel.startsWith(prefix + "/")) return true;
    }
    if (matchesGlobPattern(rel, pattern)) return true;
  }
  return false;
}

export function harvestWorktree(
  options: WorktreeOptions,
  manifest: WorktreeManifest & { deliverPaths?: string[] },
): ProposalPatchDraft[] {
  const { branch, store, capabilities, deny, workspaceRoot } = options;
  const dir = branch.workspaceRef!;
  if (realpathSync(dir) !== dir || manifest.workspaceKey !== resolve(workspaceRoot)) {
    throw new Error("Worktree project or directory changed");
  }
  const effectiveDeliverPaths = options.deliverPaths !== undefined ? options.deliverPaths : manifest.deliverPaths;
  if (Array.isArray(effectiveDeliverPaths) && effectiveDeliverPaths.length === 0) {
    return [];
  }
  const roots = capabilities.flatMap(cap => cap.kind === "fs.write" ? cap.roots : []);
  const binary = new Set(manifest.binary);
  const executable = new Set(manifest.executable);
  const writable = (rel: string) =>
    !excluded(rel) &&
    allowsPath(rel, roots, deny) &&
    (effectiveDeliverPaths === undefined || matchesDeliverPaths(rel, effectiveDeliverPaths, deny));
  const remaining = new Map(Object.entries(manifest.hashes));
  const target = createWorkspaceView({ mode: "direct", rootDir: workspaceRoot });
  const patches: ProposalPatchDraft[] = [];

  function record(
    rel: string, baseSha256: string | null, bytes: Buffer | null, targetSha256: string | null, isExecutable?: boolean,
  ) {
    const operation = bytes === null ? "delete" : baseSha256 === null ? "create" : "modify";
    const isBinary = bytes ? !textFile(bytes) : binary.has(rel);
    const content = isBinary ? bytes : bytes?.toString("utf8") ?? null;
    const baseExecutable = baseSha256 && manifest.executable ? executable.has(rel) : undefined;
    let base = null;
    try {
      if (baseSha256 && !isBinary && !binary.has(rel)) {
        const original = target.readPatchBase(rel);
        if (original && sha256Hex(original) === baseSha256) base = original.toString("utf8");
      }
    } catch {
      // A changed path is still reviewable by hash. Join revalidates the target.
    }
    const stagedArtifactId = content === null ? null : store.createArtifact({
      identityId: branch.identityId, branchId: branch.id, kind: "staged_file", path: rel, content,
      secrecy: branch.taint.length ? branch.taint : branch.secrecyCeiling, evidenceKind: "tool_observation",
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
      relativePath: rel, operation, baseSha256, targetSha256, stagedArtifactId,
      binary: isBinary, baseExecutable, executable: isExecutable,
      ...(Object.hasOwn(manifest.inheritedArtifacts, rel) && { inheritedArtifactId: manifest.inheritedArtifacts[rel] }),
      diffPreview: preview,
    });
  }

  for (const { rel, path, link } of walk(dir, deny)) {
    const base = remaining.get(rel) ?? null;
    remaining.delete(rel);
    if (link || !writable(rel)) continue;
    const bytes = readCopyFile(path);
    if (!bytes) continue;
    const hash = sha256Hex(bytes);
    const isExecutable = (statSync(path).mode & 0o111) !== 0;
    if (hash !== base || (manifest.executable && isExecutable !== executable.has(rel))) {
      record(rel, base, bytes, hash, isExecutable);
    }
  }
  const worktree = createWorkspaceView({ mode: "direct", rootDir: dir });
  for (const [rel, base] of remaining) {
    if (!writable(rel)) continue;
    try {
      // A replacement symlink, directory or device is never a deletion.
      if (worktree.readPatchBase(rel) !== null) continue;
    } catch {
      continue;
    }
    record(rel, base, null, null);
  }
  return patches.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}
