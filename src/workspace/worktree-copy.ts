import { isUtf8 } from "node:buffer";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_READ_DENY } from "../config/config.ts";
import { sha256Hex } from "../contracts/ids.ts";
import type { IthacaStore } from "../contracts/interfaces.ts";
import type {
  BranchRecord, Capability, IdentityRecord, ProposalPatchDraft, WorkspaceOverlayMap, WorktreeManifest,
} from "../contracts/types.ts";
import { allowsPath } from "../policy/capabilities.ts";
import { createWorkspaceView, diffPreview } from "./overlay-fs.ts";

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

export function allocateWorktree(workspaceRoot: string, branchId: string) {
  const root = realpathSync(workspaceRoot);
  const temp = realpathSync(tmpdir());
  const parent = inside(root, temp) ? dirname(root) : temp;
  if (inside(root, parent)) throw new Error("No temporary directory outside workspace");
  return mkdtempSync(join(parent, `ithaca-wt-${branchId}-`));
}

export function removeWorktree(branch: BranchRecord, store: IthacaStore) {
  const dir = branch.workspaceRef;
  // Legacy worktree_copy records can reference the real workspace.
  if (branch.workspaceMode !== "worktree_copy" || !dir || !basename(dir).startsWith(`ithaca-wt-${branch.id}-`)) return;
  rmSync(dir, { recursive: true, force: true });
  store.clearWorktree(branch.id);
}

export function workspaceDeny(identity: IdentityRecord, capabilities: Capability[]) {
  return [
    ...DEFAULT_READ_DENY,
    ...[...identity.defaultCapabilities, ...capabilities].flatMap(cap => cap.kind === "fs.read" ? cap.deny ?? [] : []),
    ...identity.revokedScopes.filter(tag => tag.startsWith("path:")).map(tag => tag.slice(5)),
  ];
}

function excluded(path: string) {
  return path.split("/").some(part => part === ".git" || part === "node_modules");
}

function* walk(root: string, deny: string[], dir = ""): Generator<{ rel: string; path: string; link: boolean }> {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = dir ? dir + "/" + entry.name : entry.name;
    if (excluded(rel) || !allowsPath(rel, ["."], deny)) continue;
    if (entry.isDirectory()) yield* walk(root, deny, rel);
    else if (entry.isFile() || entry.isSymbolicLink()) {
      yield { rel, path: join(root, rel), link: entry.isSymbolicLink() };
    }
  }
}

function textFile(bytes: Buffer) {
  return !bytes.includes(0) && isUtf8(bytes);
}

function copyLink(source: string, path: string, dest: string, readable: (rel: string) => boolean) {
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
  const inheritedArtifacts: Record<string, string> = Object.create(null);
  // A nested worker inherits the original project's hashes, including files
  // already deleted by the parent and creations with no original baseline.
  if (parentManifest) {
    for (const [rel, hash] of Object.entries(parentManifest.hashes)) {
      if (readable(rel)) hashes[rel] = hash;
    }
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
    const bytes = readFileSync(path);
    if (!parentManifest) {
      hashes[rel] = sha256Hex(bytes);
      if (!textFile(bytes)) binary.add(rel);
    }
    const inherited = Object.hasOwn(overlay, rel) ? overlay[rel] : undefined;
    if (inherited?.deleted || inherited?.stagedArtifactId) continue;
    const dest = join(dir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes, { flag: "wx" });
    chmodSync(dest, statSync(path).mode & 0o777);
  }

  for (const [rel, entry] of Object.entries(overlay)) {
    if (excluded(rel) || !readable(rel)) continue;
    const revision = entry.stagedArtifactId ?? entry.baseArtifactId;
    if (revision) inheritedArtifacts[rel] = revision;
    if (!entry.deleted && !entry.stagedArtifactId) continue;
    const dest = resolve(dir, rel);
    if (relative(dir, dest) !== rel || !inside(dir, dest)) throw new Error("Unsafe inherited overlay path");
    if (entry.baseSha256 === null) delete hashes[rel];
    else hashes[rel] = entry.baseSha256;
    if (entry.deleted) continue;
    const content = store.readArtifactContent(entry.stagedArtifactId!);
    if (content === null || sha256Hex(content) !== entry.stagedSha256) throw new Error("Invalid inherited artifact");
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, { flag: "wx" });
    const original = lstatSync(join(source, rel), { throwIfNoEntry: false });
    if (original?.isFile()) chmodSync(dest, original.mode & 0o777);
  }

  // Install links last so no copy or overlay write can traverse them.
  for (const { rel, path } of links) {
    if (!Object.hasOwn(overlay, rel)) copyLink(source, path, join(dir, rel), readable);
  }
  const modules = join(realpathSync(options.workspaceRoot), "node_modules");
  if (readable("node_modules") && !deny.some(path => path.startsWith("node_modules/")) &&
      lstatSync(modules, { throwIfNoEntry: false })?.isDirectory()) {
    symlinkSync(modules, join(dir, "node_modules"), "dir");
  }
  return { workspaceKey: resolve(options.workspaceRoot), hashes, inheritedArtifacts, binary: [...binary] };
}

export function harvestWorktree(options: WorktreeOptions, manifest: WorktreeManifest): ProposalPatchDraft[] {
  const { branch, store, capabilities, deny, workspaceRoot } = options;
  const dir = branch.workspaceRef!;
  if (realpathSync(dir) !== dir || manifest.workspaceKey !== resolve(workspaceRoot)) {
    throw new Error("Worktree project or directory changed");
  }
  const roots = capabilities.flatMap(cap => cap.kind === "fs.write" ? cap.roots : []);
  const binary = new Set(manifest.binary);
  const writable = (rel: string) => !binary.has(rel) && allowsPath(rel, roots, deny);
  const remaining = new Map(Object.entries(manifest.hashes));
  const target = createWorkspaceView({ mode: "direct", rootDir: workspaceRoot });
  const patches: ProposalPatchDraft[] = [];

  function record(rel: string, baseSha256: string | null, content: string | null, targetSha256: string | null) {
    const operation = content === null ? "delete" : baseSha256 === null ? "create" : "modify";
    let base = null;
    try {
      const bytes = baseSha256 && target.readPatchBase(rel);
      if (bytes && sha256Hex(bytes) === baseSha256) base = bytes.toString("utf8");
    } catch {
      // A changed path is still reviewable by hash. Join revalidates the target.
    }
    const stagedArtifactId = content === null ? null : store.createArtifact({
      identityId: branch.identityId, branchId: branch.id, kind: "staged_file", path: rel, content,
      secrecy: branch.taint.length ? branch.taint : branch.secrecyCeiling, evidenceKind: "tool_observation",
    }).id;
    patches.push({
      relativePath: rel, operation, baseSha256, targetSha256, stagedArtifactId,
      ...(Object.hasOwn(manifest.inheritedArtifacts, rel) && { inheritedArtifactId: manifest.inheritedArtifacts[rel] }),
      diffPreview: baseSha256 && base === null
        ? `${operation} ${rel} (baseline ${baseSha256})`
        : diffPreview(rel, base, content),
    });
  }

  for (const { rel, path, link } of walk(dir, deny)) {
    const base = remaining.get(rel) ?? null;
    remaining.delete(rel);
    if (link || !writable(rel)) continue;
    const bytes = readFileSync(path);
    if (!textFile(bytes)) continue;
    const hash = sha256Hex(bytes);
    if (hash !== base) record(rel, base, bytes.toString("utf8"), hash);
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
