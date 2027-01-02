import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import {
  ensureIthacaHome, loadIthacaConfig, openSqliteStore, resolveIthacaPaths, sha256Hex,
  type BranchRecord, type IdentityRecord,
} from "../src/index.ts";
import {
  buildBwrapWrap, captureWorkspaceFingerprint, detectWorkspaceEscape, harvestIsolatedWorktree,
  LARGE_FILE_THRESHOLD_BYTES, materializeIsolatedWorktree, probeBwrapPidSupport, probeBwrapSupport, sanitizedGitEnv,
  workspaceReadDeny, type WorktreeBackendManifest,
} from "../src/workspace/worktree-backend.ts";
import {
  allocateWorktree, getMountFsType, harvestWorktree, materializeWorktree,
  removeWorktree, removeWorktreeDirectory, selectWorktreeBaseDir, workspaceDeny,
} from "../src/workspace/worktree-copy.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function write(root: string, rel: string, content: string | Buffer, mode?: number) {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  if (mode !== undefined) chmodSync(full, mode);
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runGitPlain(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    env: {
      ...sanitizedGitEnv(process.env),
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@local",
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout ?? "";
}

function setupFixture() {
  const base = makeTempDir("ithaca-wt-backend-test-");
  const root = join(base, "project");
  mkdirSync(root, { recursive: true });
  const paths = resolveIthacaPaths({ workspaceRoot: root, env: { ITHACA_HOME: join(base, "home") } });
  ensureIthacaHome(paths);
  const config = loadIthacaConfig({ paths, env: {} });
  const store = openSqliteStore(paths.dbPath);
  cleanups.push(() => store.close());
  const { identity, mainBranch, privateSurface } = store.bootstrapIdentity({
    id: "id_self",
    name: "Test",
    systemPrompt: config.systemPrompt,
    workspaceRoot: root,
    config: {
      ...config.identityConfigBase,
      defaultModel: { provider: "test", modelId: "scripted" },
      blobDir: paths.blobDir,
    },
    defaultCapabilities: config.defaultCapabilities,
    budgetLimit: config.budgetLimit,
  });

  const makeBranch = (id: string, worktreeDir: string, capabilities = config.defaultCapabilities): BranchRecord => {
    const currentMain = store.getBranch(mainBranch.id)!;
    if (!currentMain.headEventId) {
      store.appendEvent({
        identityId: identity.id,
        surfaceId: privateSurface.id,
        branchId: mainBranch.id,
        kind: "user",
        evidenceKind: "user_statement",
        payload: { text: "start" },
        audience: privateSurface.allowedScopes,
        secrecy: [],
      });
    }
    const anchor = store.createAnchor(mainBranch.id, "files");
    const branch = store.forkFromAnchor({
      id,
      identityId: identity.id,
      surfaceId: privateSurface.id,
      anchorId: anchor.id,
      role: "work",
      goal: `work-${id}`,
      capabilities,
      workspaceMode: "worktree_copy",
      workspaceRef: worktreeDir,
      secrecyCeiling: privateSurface.allowedScopes,
      taint: [],
      budgetLimit: config.budgetLimit,
      forkContext: {
        goal: `work-${id}`,
        injectedCardIds: [],
        injectedCardSnippets: [],
        staleWarnings: [],
      },
    });
    cleanups.push(() => removeWorktreeDirectory(worktreeDir, id));
    return branch;
  };

  const getIdentity = (): IdentityRecord => store.getIdentity(identity.id)!;

  return { base, root, paths, config, store, identityId: identity.id, getIdentity, makeBranch };
}

function trackWorktree(dir: string, branchId: string): string {
  cleanups.push(() => removeWorktreeDirectory(dir, branchId));
  return dir;
}

test("disk-first allocator parses /proc/mounts, honors priority, and leaves /tmp tmpfs for /var/tmp", () => {
  const sampleMounts = [
    "/dev/sda1 / btrfs rw,relatime 0 0",
    "tmpfs /tmp tmpfs rw,nosuid,nodev 0 0",
    "/dev/sda2 /mnt/my\\040disk ext4 rw 0 0",
  ].join("\n");
  assert.equal(getMountFsType("/tmp/foo/bar", sampleMounts), "tmpfs");
  assert.equal(getMountFsType("/var/tmp/ithaca", sampleMounts), "btrfs");
  assert.equal(getMountFsType("/mnt/my disk/sub", sampleMounts), "ext4");

  const { base, root } = setupFixture();
  const explicitDir = join(base, "explicit-wt");
  const envDir = join(base, "env-wt");
  const homeDir = join(base, "custom-home");

  const wtExplicit = trackWorktree(
    allocateWorktree(root, "br_exp", { worktreeBaseDir: explicitDir, ithacaHome: homeDir, env: { ITHACA_WORKTREE_DIR: envDir } }),
    "br_exp",
  );
  assert.equal(dirname(wtExplicit), resolve(explicitDir));

  const wtEnv = trackWorktree(
    allocateWorktree(root, "br_env", { ithacaHome: homeDir, env: { ITHACA_WORKTREE_DIR: envDir } }),
    "br_env",
  );
  assert.equal(dirname(wtEnv), resolve(envDir));

  const wtHome = trackWorktree(
    allocateWorktree(root, "br_home", { ithacaHome: homeDir, env: {} }),
    "br_home",
  );
  assert.equal(dirname(wtHome), resolve(join(homeDir, "worktrees")));

  // ithacaHome/worktrees inside workspaceRoot/.ithaca is permitted.
  const repoIthaca = join(root, ".ithaca");
  const wtRepoIthaca = trackWorktree(
    allocateWorktree(root, "br_ri", { ithacaHome: repoIthaca, env: {} }),
    "br_ri",
  );
  assert.equal(dirname(wtRepoIthaca), resolve(join(repoIthaca, "worktrees")));

  // Arbitrary worktreeBaseDir inside workspaceRoot is rejected.
  assert.throws(
    () => allocateWorktree(root, "br_bad", { worktreeBaseDir: join(root, "inside-wt"), env: {} }),
    /outside workspace/,
  );

  // On Linux hosts where /tmp is tmpfs and /var/tmp is disk-backed, default prefers /var/tmp.
  const wtDefault = trackWorktree(allocateWorktree(root, "br_def", { env: {} }), "br_def");
  if (process.platform === "linux" && getMountFsType(tmpdir()) === "tmpfs" && getMountFsType("/var/tmp") !== "tmpfs") {
    assert.equal(dirname(wtDefault), resolve("/var/tmp"));
  }
  assert.ok(!selectWorktreeBaseDir(root, { env: {} }).startsWith(root + "/"));
});

test("T10/T11 multi-fork post-revocation soundness leaves zero trace in disk tree or orphan git history", () => {
  const { root, store, identityId, getIdentity, makeBranch } = setupFixture();
  const secretValue = "SUPER_SECRET_KEY_XYZ_987654";
  write(root, "public.txt", "hello");
  write(root, "secrets/api.key", secretValue);

  // Fork 1 before revocation sees secrets/api.key in W2 orphan .git.
  const wt1 = allocateWorktree(root, "br_f1");
  const b1 = makeBranch("br_f1", wt1);
  const id1 = getIdentity();
  const m1 = materializeIsolatedWorktree({
    branch: b1,
    store,
    workspaceRoot: root,
    sourceRoot: root,
    capabilities: b1.capabilities,
    identity: id1,
    deny: workspaceDeny(id1, b1.capabilities),
    overlay: {},
    requestedMode: "git_worktree",
  });
  assert.equal(m1.backend, "git_worktree");
  assert.match(m1.baseCommit ?? "", /^[0-9a-f]{40}$/);
  assert.equal(readFileSync(join(wt1, "secrets/api.key"), "utf8"), secretValue);
  assert.match(runGitPlain(wt1, ["log", "--all", "-p"]), /SUPER_SECRET_KEY_XYZ_987654/);

  // Revoke path:secrets live!
  store.revokeScopes(identityId, ["path:secrets"]);
  const id2 = getIdentity();

  // Fork 2 from workspaceRoot AND Fork 3 nested from wt1 (with parentManifest!).
  for (const [id, sourceRoot, parentManifest] of [
    ["br_f2", root, undefined],
    ["br_f3", wt1, m1],
  ] as const) {
    const wt = allocateWorktree(root, id);
    const branch = makeBranch(id, wt);
    const manifest = materializeIsolatedWorktree({
      branch,
      store,
      workspaceRoot: root,
      sourceRoot,
      capabilities: branch.capabilities,
      identity: id2,
      deny: workspaceDeny(id2, branch.capabilities),
      parentManifest,
      overlay: {},
      requestedMode: "git_worktree",
    });
    assert.equal(manifest.backend, "git_worktree");
    assert.match(manifest.baseCommit ?? "", /^[0-9a-f]{40}$/);
    assert.ok(!existsSync(join(wt, "secrets")));
    assert.ok(!existsSync(join(wt, "secrets/api.key")));
    assert.ok(!Object.hasOwn(manifest.hashes, "secrets/api.key"));
    assert.equal(readFileSync(join(wt, "public.txt"), "utf8"), "hello");

    const logAll = runGitPlain(wt, ["log", "--all", "-p"]);
    assert.doesNotMatch(logAll, /secrets\/api\.key/);
    assert.doesNotMatch(logAll, /SUPER_SECRET_KEY_XYZ_987654/);

    const revList = runGitPlain(wt, ["rev-list", "--objects", "--all"]);
    assert.doesNotMatch(revList, /secrets/);
    assert.doesNotMatch(revList, /api\.key/);
    for (const line of revList.trim().split("\n")) {
      const sha = line.split(" ")[0];
      if (!sha) continue;
      const objType = runGitPlain(wt, ["cat-file", "-t", sha]).trim();
      if (objType === "blob") {
        assert.doesNotMatch(runGitPlain(wt, ["cat-file", "-p", sha]), /SUPER_SECRET_KEY_XYZ_987654/);
      }
    }
  }
});

test("parent and nested .git repositories are completely isolated and ambient GIT_* env vars are scrubbed", () => {
  const { root, store, getIdentity, makeBranch } = setupFixture();
  write(root, "app.txt", "current");
  write(root, "history-only.secret", "TOP_SECRET_HISTORICAL_BLOB_42");
  runGitPlain(root, ["init", "-q"]);
  runGitPlain(root, ["add", "-A"]);
  runGitPlain(root, ["commit", "-q", "-m", "historical-secret"]);
  rmSync(join(root, "history-only.secret"));
  runGitPlain(root, ["add", "-A"]);
  runGitPlain(root, ["commit", "-q", "-m", "remove-secret"]);

  // Nested verifier repo inside workspaceRoot.
  write(root, "api/handler.ts", "export const ok = true;\n");
  runGitPlain(join(root, "api"), ["init", "-q"]);
  runGitPlain(join(root, "api"), ["add", "-A"]);
  runGitPlain(join(root, "api"), ["commit", "-q", "-m", "api-init"]);

  const parentHeadBefore = runGitPlain(root, ["rev-parse", "HEAD"]).trim();
  const apiHeadBefore = runGitPlain(join(root, "api"), ["rev-parse", "HEAD"]).trim();
  const parentStatusBefore = runGitPlain(root, ["status", "--porcelain"]);
  const apiStatusBefore = runGitPlain(join(root, "api"), ["status", "--porcelain"]);

  // Poison ambient GIT_* env vars to verify scrubbing.
  const savedEnv = new Map<string, string | undefined>();
  const poisoned: Record<string, string> = {
    GIT_DIR: join(root, ".git"),
    GIT_WORK_TREE: root,
    GIT_INDEX_FILE: join(root, ".git", "index"),
    GIT_OBJECT_DIRECTORY: join(root, ".git", "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(root, ".git", "objects"),
    GIT_COMMON_DIR: join(root, ".git"),
  };
  for (const [k, v] of Object.entries(poisoned)) {
    savedEnv.set(k, process.env[k]);
    process.env[k] = v;
  }
  try {
    const wt = allocateWorktree(root, "br_git_neutral");
    const branch = makeBranch("br_git_neutral", wt);
    const identity = getIdentity();
    const manifest = materializeIsolatedWorktree({
      branch,
      store,
      workspaceRoot: root,
      sourceRoot: root,
      capabilities: branch.capabilities,
      identity,
      deny: workspaceDeny(identity, branch.capabilities),
      overlay: {},
      requestedMode: "git_worktree",
    });

    assert.equal(manifest.backend, "git_worktree");
    assert.ok(!existsSync(join(wt, "api/.git")));
    const wtLog = runGitPlain(wt, ["log", "--all", "-p"]);
    assert.doesNotMatch(wtLog, /history-only\.secret/);
    assert.doesNotMatch(wtLog, /TOP_SECRET_HISTORICAL_BLOB_42/);
    assert.equal(runGitPlain(wt, ["rev-list", "--count", "HEAD"]).trim(), "1");
    assert.notEqual(manifest.baseCommit, parentHeadBefore);
  } finally {
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  assert.equal(runGitPlain(root, ["rev-parse", "HEAD"]).trim(), parentHeadBefore);
  assert.equal(runGitPlain(join(root, "api"), ["rev-parse", "HEAD"]).trim(), apiHeadBefore);
  assert.equal(runGitPlain(root, ["status", "--porcelain"]), parentStatusBefore);
  assert.equal(runGitPlain(join(root, "api"), ["status", "--porcelain"]), apiStatusBefore);
});

test("automatic W2 -> W1 fallback when git binary is absent preserves full edit/create/delete/mode/binary harvest", () => {
  const { root, store, getIdentity, makeBranch } = setupFixture();
  write(root, "keep.txt", "same");
  write(root, "empty.txt", "");
  write(root, "mod.txt", "v1\n");
  write(root, "del.txt", "gone\n");
  write(root, "run.sh", "#!/bin/sh\necho hi\n", 0o644);
  write(root, "tool.sh", "#!/bin/sh\necho tool\n", 0o755);
  write(root, "raw.bin", Buffer.from([0, 1, 2, 3]));

  const wt = allocateWorktree(root, "br_fallback");
  const branch = makeBranch("br_fallback", wt);
  const identity = getIdentity();
  const deny = workspaceDeny(identity, branch.capabilities);
  const manifest = materializeIsolatedWorktree({
    branch,
    store,
    workspaceRoot: root,
    sourceRoot: root,
    capabilities: branch.capabilities,
    identity,
    deny,
    overlay: {},
    requestedMode: "git_worktree",
    gitBinary: "/nonexistent/git",
  });

  assert.equal(manifest.backend, "worktree_copy");
  assert.equal(manifest.baseCommit, null);
  assert.ok(!existsSync(join(wt, ".git")));
  assert.equal(readFileSync(join(wt, "empty.txt"), "utf8"), "");
  assert.equal(statSync(join(wt, "tool.sh")).mode & 0o111, 0o111);

  write(wt, "mod.txt", "v2\n");
  write(wt, "created.txt", "new\n");
  rmSync(join(wt, "del.txt"));
  chmodSync(join(wt, "run.sh"), 0o755);
  chmodSync(join(wt, "tool.sh"), 0o644);
  write(wt, "raw.bin", Buffer.from([0, 4, 5, 6]));

  const patches = harvestIsolatedWorktree(
    { branch, store, workspaceRoot: root, capabilities: branch.capabilities, deny },
    manifest,
  );
  assert.deepEqual(
    patches.map(p => [p.relativePath, p.operation]),
    [
      ["created.txt", "create"],
      ["del.txt", "delete"],
      ["mod.txt", "modify"],
      ["raw.bin", "modify"],
      ["run.sh", "modify"],
      ["tool.sh", "modify"],
    ],
  );
  const runPatch = patches.find(p => p.relativePath === "run.sh")!;
  assert.equal(runPatch.baseExecutable, false);
  assert.equal(runPatch.executable, true);
  assert.match(runPatch.diffPreview, /mode \+x/);
  const toolPatch = patches.find(p => p.relativePath === "tool.sh")!;
  assert.equal(toolPatch.baseExecutable, true);
  assert.equal(toolPatch.executable, false);
  assert.match(toolPatch.diffPreview, /mode -x/);
  assert.equal(patches.find(p => p.relativePath === "raw.bin")!.binary, true);
});

test("node_modules is CoW-materialized (not symlinked), strips .env and revoked subpaths, and is excluded from git/harvest", () => {
  const { root, store, identityId, getIdentity, makeBranch } = setupFixture();
  write(root, "app.js", "console.log(require('pkg'));\n");
  write(root, "node_modules/pkg/index.js", "module.exports = 'parent';\n");
  write(root, "node_modules/pkg/.env", "NM_SECRET=1\n");
  write(root, "node_modules/pkg/.env.local", "NM_LOCAL_SECRET=2\n");
  write(root, "node_modules/secret-pkg/index.js", "module.exports = 'revoked';\n");
  mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
  symlinkSync("../pkg/index.js", join(root, "node_modules/.bin/pkg"));
  symlinkSync("../pkg/.env", join(root, "node_modules/.bin/envlink"));
  symlinkSync("/etc/passwd", join(root, "node_modules/.bin/escape"));
  store.revokeScopes(identityId, ["path:node_modules/secret-pkg"]);

  const wt = allocateWorktree(root, "br_nm");
  const branch = makeBranch("br_nm", wt);
  const identity = getIdentity();
  const deny = workspaceDeny(identity, branch.capabilities);
  const manifest = materializeIsolatedWorktree({
    branch,
    store,
    workspaceRoot: root,
    sourceRoot: root,
    capabilities: branch.capabilities,
    identity,
    deny,
    overlay: {},
    requestedMode: "git_worktree",
  });

  assert.equal(manifest.backend, "git_worktree");
  assert.ok(lstatSync(join(wt, "node_modules")).isDirectory());
  assert.ok(!lstatSync(join(wt, "node_modules")).isSymbolicLink());
  assert.equal(readFileSync(join(wt, "node_modules/pkg/index.js"), "utf8"), "module.exports = 'parent';\n");
  assert.ok(!existsSync(join(wt, "node_modules/pkg/.env")));
  assert.ok(!existsSync(join(wt, "node_modules/pkg/.env.local")));
  assert.ok(!existsSync(join(wt, "node_modules/secret-pkg")));
  assert.ok(lstatSync(join(wt, "node_modules/.bin/pkg")).isSymbolicLink());
  assert.ok(!existsSync(join(wt, "node_modules/.bin/envlink")));
  assert.ok(!existsSync(join(wt, "node_modules/.bin/escape")));
  assert.ok(!runGitPlain(wt, ["ls-files"]).includes("node_modules"));

  // Mutating worktree node_modules does NOT mutate parent and is NOT harvested or tracked by git.
  write(wt, "node_modules/pkg/index.js", "module.exports = 'mutated';\n");
  write(wt, "node_modules/pkg/extra.js", "module.exports = 'extra';\n");
  assert.equal(readFileSync(join(root, "node_modules/pkg/index.js"), "utf8"), "module.exports = 'parent';\n");
  assert.ok(!existsSync(join(root, "node_modules/pkg/extra.js")));
  assert.equal(runGitPlain(wt, ["status", "--porcelain"]), "");

  const patches = harvestIsolatedWorktree(
    { branch, store, workspaceRoot: root, capabilities: branch.capabilities, deny },
    manifest,
  );
  assert.deepEqual(patches, []);

  // Passing deny without identity also strips only default WORKSPACE_WRITE_DENY node_modules entries
  // while still honoring .env and explicit path:node_modules/secret-pkg revocations.
  const wt2 = allocateWorktree(root, "br_nm_deny");
  const branch2 = makeBranch("br_nm_deny", wt2);
  materializeIsolatedWorktree({
    branch: branch2,
    store,
    workspaceRoot: root,
    sourceRoot: root,
    capabilities: branch2.capabilities,
    deny,
    overlay: {},
    requestedMode: "worktree_copy",
  });
  assert.ok(existsSync(join(wt2, "node_modules/pkg/index.js")));
  assert.ok(!existsSync(join(wt2, "node_modules/pkg/.env")));
  assert.ok(!existsSync(join(wt2, "node_modules/secret-pkg")));
  assert.deepEqual(workspaceReadDeny(identity, branch2.capabilities).includes("**/node_modules"), false);
});

test("large (>16 MiB) native library is materialized on disk, excluded from git index, and untouched on harvest", () => {
  const { root, store, getIdentity, makeBranch } = setupFixture();
  const largeSize = LARGE_FILE_THRESHOLD_BYTES + 1024 * 1024; // 17 MiB
  const largeBuf = Buffer.alloc(largeSize, 0x41);
  largeBuf[0] = 0x7f;
  largeBuf[1] = 0x45;
  largeBuf[2] = 0x4c;
  largeBuf[3] = 0x46;
  largeBuf[4] = 0x00;
  write(root, "lib/native.abi3.so", largeBuf, 0o755);
  write(root, "src/index.py", "import native\n");

  const wt = allocateWorktree(root, "br_large");
  const branch = makeBranch("br_large", wt);
  const identity = getIdentity();
  const deny = workspaceDeny(identity, branch.capabilities);
  const manifest = materializeIsolatedWorktree({
    branch,
    store,
    workspaceRoot: root,
    sourceRoot: root,
    capabilities: branch.capabilities,
    identity,
    deny,
    overlay: {},
    requestedMode: "git_worktree",
  });

  assert.equal(manifest.backend, "git_worktree");
  assert.equal(statSync(join(wt, "lib/native.abi3.so")).size, largeSize);
  assert.equal(statSync(join(wt, "lib/native.abi3.so")).mode & 0o111, 0o111);
  assert.ok(manifest.largeFiles?.includes("lib/native.abi3.so"));
  assert.ok(!Object.hasOwn(manifest.hashes, "lib/native.abi3.so"));
  assert.match(readFileSync(join(wt, ".git/info/exclude"), "utf8"), /^\/lib\/native\.abi3\.so$/m);
  const lsFiles = runGitPlain(wt, ["ls-files"]);
  assert.doesNotMatch(lsFiles, /native\.abi3\.so/);
  assert.match(lsFiles, /src\/index\.py/);

  // Immediate harvest (inside 20ms race window) still sees it as untouched.
  assert.deepEqual(
    harvestIsolatedWorktree(
      { branch, store, workspaceRoot: root, capabilities: branch.capabilities, deny },
      manifest,
    ),
    [],
  );

  // Aged harvest (>20ms stat fast-skip) also sees it as untouched.
  const past = new Date(Date.now() - 5_000);
  utimesSync(join(wt, "lib/native.abi3.so"), past, past);
  manifest.stats!["lib/native.abi3.so"]!.mtimeMs = statSync(join(wt, "lib/native.abi3.so")).mtimeMs;
  assert.deepEqual(
    harvestIsolatedWorktree(
      { branch, store, workspaceRoot: root, capabilities: branch.capabilities, deny },
      manifest,
    ),
    [],
  );
});

test("deliverPaths selectively harvests empty (report_only), exact, glob, and default sets while honoring deny", () => {
  const { root, store, getIdentity, makeBranch } = setupFixture();
  write(root, "wal.py", "def write(): return 1\n");
  write(root, "old.py", "legacy\n");
  write(root, "src/a.ts", "export const a = 1;\n");

  const wt = allocateWorktree(root, "br_deliver");
  const branch = makeBranch("br_deliver", wt);
  const identity = getIdentity();
  const deny = workspaceDeny(identity, branch.capabilities);
  const manifest: WorktreeBackendManifest = materializeIsolatedWorktree({
    branch,
    store,
    workspaceRoot: root,
    sourceRoot: root,
    capabilities: branch.capabilities,
    identity,
    deny,
    overlay: {},
    requestedMode: "git_worktree",
    deliverPaths: [],
  });

  write(wt, "wal.py", "def write(): return 2\n");
  write(wt, "test_wal.py", "assert True\n");
  rmSync(join(wt, "old.py"));
  write(wt, "src/a.ts", "export const a = 2;\n");
  write(wt, "src/sub/b.ts", "export const b = 1;\n");
  write(wt, "src/.env", "SECRET=no\n");
  write(wt, "src2/c.ts", "export const c = 1;\n");
  write(wt, "__pycache__/wal.cpython-312.pyc", "cache");
  write(wt, ".pytest_cache/v/cache/nodeids", "[]");

  // Stored manifest deliverPaths: [] -> report_only returns [].
  assert.deepEqual(
    harvestIsolatedWorktree(
      { branch, store, workspaceRoot: root, capabilities: branch.capabilities, deny },
      manifest,
    ),
    [],
  );

  // Override deliverPaths: ["wal.py"] -> ONLY wal.py.
  assert.deepEqual(
    harvestIsolatedWorktree(
      { branch, store, workspaceRoot: root, capabilities: branch.capabilities, deny, deliverPaths: ["wal.py"] },
      manifest,
    ).map(p => [p.relativePath, p.operation]),
    [["wal.py", "modify"]],
  );

  // Override deliverPaths: ["../evil", "src/**"] -> ONLY src/a.ts and src/sub/b.ts (never src/.env or src2/c.ts).
  assert.deepEqual(
    harvestIsolatedWorktree(
      { branch, store, workspaceRoot: root, capabilities: branch.capabilities, deny, deliverPaths: ["../evil", "src/**"] },
      manifest,
    ).map(p => [p.relativePath, p.operation]),
    [["src/a.ts", "modify"], ["src/sub/b.ts", "create"]],
  );

  // Undefined deliverPaths (auto_clean / review default) harvests all authorized non-excluded paths.
  const withoutDeliver: WorktreeBackendManifest = { ...manifest, deliverPaths: undefined };
  assert.deepEqual(
    harvestIsolatedWorktree(
      { branch, store, workspaceRoot: root, capabilities: branch.capabilities, deny },
      withoutDeliver,
    ).map(p => [p.relativePath, p.operation]),
    [
      ["old.py", "delete"],
      ["src/a.ts", "modify"],
      ["src/sub/b.ts", "create"],
      ["src2/c.ts", "create"],
      ["test_wal.py", "create"],
      ["wal.py", "modify"],
    ],
  );

  // Legacy worktree-copy.ts harvestWorktree also enforces deliverPaths.
  const wtLegacy = allocateWorktree(root, "br_leg_del");
  const bLegacy = makeBranch("br_leg_del", wtLegacy);
  const mLegacy = materializeWorktree({
    branch: bLegacy, store, workspaceRoot: root, sourceRoot: root, capabilities: bLegacy.capabilities, deny, overlay: {},
  });
  write(wtLegacy, "wal.py", "def write(): return 3\n");
  write(wtLegacy, "test_wal.py", "scratch\n");
  assert.deepEqual(
    harvestWorktree({ branch: bLegacy, store, workspaceRoot: root, capabilities: bLegacy.capabilities, deny, deliverPaths: [] }, mLegacy),
    [],
  );
  assert.deepEqual(
    harvestWorktree({ branch: bLegacy, store, workspaceRoot: root, capabilities: bLegacy.capabilities, deny, deliverPaths: ["wal.py"] }, mLegacy)
      .map(p => p.relativePath),
    ["wal.py"],
  );
});

test("stat race guard catches same-size same-mtimeMs edit inside 20ms window", () => {
  const { root, store, getIdentity, makeBranch } = setupFixture();
  write(root, "data.txt", "aaaa");
  const wt = allocateWorktree(root, "br_race");
  const branch = makeBranch("br_race", wt);
  const identity = getIdentity();
  const deny = workspaceDeny(identity, branch.capabilities);
  const manifest = materializeIsolatedWorktree({
    branch,
    store,
    workspaceRoot: root,
    sourceRoot: root,
    capabilities: branch.capabilities,
    identity,
    deny,
    overlay: {},
    requestedMode: "worktree_copy",
  });

  const target = join(wt, "data.txt");
  const baselineStat = manifest.stats!["data.txt"]!;
  writeFileSync(target, "bbbb");
  chmodSync(target, baselineStat.mode);
  const sameTime = new Date(baselineStat.mtimeMs);
  utimesSync(target, sameTime, sameTime);

  const patches = harvestIsolatedWorktree(
    { branch, store, workspaceRoot: root, capabilities: branch.capabilities, deny },
    manifest,
  );
  assert.deepEqual(patches.map(p => [p.relativePath, p.operation]), [["data.txt", "modify"]]);
});

test("nested fork preserves parent edits, creations, deletions, mode changes, and original baseline hashes", () => {
  const { root, store, getIdentity, makeBranch } = setupFixture();
  write(root, "mod.txt", "base\n");
  write(root, "del.txt", "orig\n");
  write(root, "run.sh", "#!/bin/sh\n", 0o644);
  const identity = getIdentity();

  const wt1 = allocateWorktree(root, "br_p1");
  const b1 = makeBranch("br_p1", wt1);
  const deny = workspaceDeny(identity, b1.capabilities);
  const m1 = materializeIsolatedWorktree({
    branch: b1, store, workspaceRoot: root, sourceRoot: root, capabilities: b1.capabilities, identity, deny, overlay: {},
  });
  write(wt1, "mod.txt", "parent\n");
  write(wt1, "created.txt", "from-parent\n");
  rmSync(join(wt1, "del.txt"));
  chmodSync(join(wt1, "run.sh"), 0o755);

  const wt2 = allocateWorktree(root, "br_p2");
  const b2 = makeBranch("br_p2", wt2);
  const m2 = materializeIsolatedWorktree({
    branch: b2,
    store,
    workspaceRoot: root,
    sourceRoot: wt1,
    capabilities: b2.capabilities,
    identity,
    deny,
    parentManifest: m1,
    overlay: {},
  });
  assert.equal(m2.hashes["mod.txt"], sha256Hex("base\n"));
  assert.ok(!Object.hasOwn(m2.hashes, "created.txt"));
  const patches = harvestIsolatedWorktree(
    { branch: b2, store, workspaceRoot: root, capabilities: b2.capabilities, deny },
    m2,
  );
  assert.deepEqual(
    patches.map(p => [p.relativePath, p.operation]),
    [
      ["created.txt", "create"],
      ["del.txt", "delete"],
      ["mod.txt", "modify"],
      ["run.sh", "modify"],
    ],
  );
});

test("escape telemetry detects parent writes while ignoring .git, node_modules, .ithaca, and denied paths", () => {
  const { root } = setupFixture();
  write(root, "ok.txt", "v1");
  write(root, "bye.txt", "gone");
  write(root, "node_modules/pkg/a.js", "1");
  write(root, ".git/HEAD", "ref: refs/heads/main\n");
  write(root, ".ithaca/local.json", "{}");
  write(root, "ignored/secret", "s1");

  const before = captureWorkspaceFingerprint(root, ["ignored/**"]);
  write(root, "ok.txt", "v22");
  write(root, "escaped.txt", "oops");
  rmSync(join(root, "bye.txt"));
  write(root, "node_modules/pkg/a.js", "2");
  write(root, ".git/HEAD", "ref: refs/heads/other\n");
  write(root, ".ithaca/local.json", "{\"x\":1}");
  write(root, "ignored/secret", "s2");
  const after = captureWorkspaceFingerprint(root, ["ignored/**"]);

  const report = detectWorkspaceEscape(before, after);
  assert.equal(report.escaped, true);
  assert.deepEqual(report.touchedPaths, ["bye.txt", "escaped.txt", "ok.txt"]);
  assert.deepEqual(detectWorkspaceEscape(after, after), { escaped: false, touchedPaths: [] });
});

test("probeBwrapSupport and buildBwrapWrap handle missing and available bwrap cleanly", () => {
  const { base, root } = setupFixture();
  const wt = allocateWorktree(root, "br_bwrap");
  trackWorktree(wt, "br_bwrap");

  assert.equal(probeBwrapSupport(base, { bwrapBinary: "/nonexistent/bwrap" }), false);
  const wrap = buildBwrapWrap(wt, root);
  assert.equal(wrap.file, "bwrap");
  assert.deepEqual(wrap.argsPrefix, [
    "--dev-bind", "/", "/",
    "--bind", realpathSync(wt), realpathSync(root),
    "--chdir", realpathSync(root),
    "--",
  ]);

  const supported = probeBwrapSupport(base);
  assert.equal(typeof supported, "boolean");
  if (supported) {
    write(wt, "mounted-marker.txt", "inside-wt");
    const res = spawnSync(
      wrap.file,
      [...wrap.argsPrefix, "cat", "mounted-marker.txt"],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0);
    assert.equal(res.stdout, "inside-wt");
    assert.ok(!existsSync(join(root, "mounted-marker.txt")));
  }
});

test("bwrap probes and builds PID isolation with a namespace-local /proc", () => {
  const base = makeTempDir("ithaca-bwrap-pid-");
  const root = join(base, "project");
  const wt = join(base, "worktree");
  mkdirSync(root);
  mkdirSync(wt);
  // Exercise argument construction even when the host disallows unprivileged namespaces.
  const stub = join(base, "bwrap");
  write(base, "bwrap", `#!/bin/sh
case " $* " in
  *" --unshare-pid --proc /proc "*) exit 0 ;;
  *" --unshare-pid "*) exit 1 ;;
esac
`, 0o755);
  const wrap = buildBwrapWrap(wt, root, stub, { isolatePid: true });
  assert.deepEqual(wrap.argsPrefix, [
    "--dev-bind", "/", "/",
    "--unshare-pid", "--proc", "/proc", "--die-with-parent",
    "--bind", realpathSync(wt), realpathSync(root),
    "--chdir", realpathSync(root),
    "--",
  ]);

  if (!probeBwrapPidSupport(base)) return;
  const real = buildBwrapWrap(wt, root, "bwrap", { isolatePid: true });
  assert.deepEqual(real.argsPrefix, wrap.argsPrefix);
  const res = spawnSync(real.file, [
    ...real.argsPrefix, process.execPath, "-e",
    'console.log(process.pid, require("node:fs").readlinkSync("/proc/self"))',
  ], { encoding: "utf8", timeout: 5_000 });
  assert.equal(res.status, 0, res.error?.message ?? res.stderr);
  assert.match(res.stdout.trim(), /^(\d+) \1$/);
});

test("removeWorktreeDirectory and removeWorktree clean read-only .git/objects/pack (0o444) and reject bad paths", () => {
  const { root, store, makeBranch } = setupFixture();
  const wt = allocateWorktree(root, "br_ro_pack");
  const branch = makeBranch("br_ro_pack", wt);
  const hostNm = join(root, "node_modules");
  write(hostNm, "pkg/keep.js", "host");
  symlinkSync(hostNm, join(wt, "node_modules"));

  const packDir = join(wt, ".git", "objects", "pack");
  mkdirSync(packDir, { recursive: true });
  writeFileSync(join(packDir, "pack-deadbeef.pack"), "packdata", { mode: 0o444 });
  writeFileSync(join(packDir, "pack-deadbeef.idx"), "idxdata", { mode: 0o444 });
  chmodSync(packDir, 0o555);
  chmodSync(join(wt, ".git", "objects"), 0o555);

  // Refuses wrong branchId or real workspace root.
  assert.equal(removeWorktreeDirectory(root, "br_ro_pack"), false);
  assert.equal(removeWorktreeDirectory(wt, "br_other"), false);
  assert.ok(existsSync(wt));

  store.saveWorktreeManifest(branch.id, {
    workspaceKey: resolve(root),
    hashes: {},
    inheritedArtifacts: {},
    binary: [],
  });
  assert.ok(store.getWorktreeManifest(branch.id));
  removeWorktree({ id: branch.id, workspaceMode: "git_worktree", workspaceRef: wt }, store);
  assert.ok(!existsSync(wt));
  assert.equal(readFileSync(join(hostNm, "pkg/keep.js"), "utf8"), "host");
  assert.equal(store.getWorktreeManifest(branch.id), null);
});
