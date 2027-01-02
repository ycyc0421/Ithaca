import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { sha256Hex } from "../src/contracts/ids.ts";
import { PolicyDeniedError } from "../src/contracts/interfaces.ts";
import type { ModelCallInput, ToolRuntimeContext } from "../src/contracts/interfaces.ts";
import type { ArtifactRecord, BranchRecord, BranchRole, Capability, WorkspaceMode } from "../src/contracts/types.ts";
import { assistantText, assistantToolCalls, PiAiModelDriver, ScriptedModelDriver } from "../src/model/index.ts";
import { createToolRegistry } from "../src/tools/index.ts";
import { createWorkspaceView, VirtualOverlayWorkspace } from "../src/workspace/index.ts";

const roots: string[] = [];
function directory() {
  const root = mkdtempSync(join(tmpdir(), "ithaca-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memoryStore() {
  const artifacts = new Map<string, ArtifactRecord>();
  const store: ToolRuntimeContext["store"] = {
    createArtifact(input) {
      const record: ArtifactRecord = {
        ...input, id: `ar_${artifacts.size}`, path: input.path ?? null, eventId: null,
        sha256: sha256Hex(input.content), inlineText: Buffer.from(input.content).toString("utf8"), blobPath: null,
        byteLength: Buffer.byteLength(input.content), createdAt: 1,
      };
      artifacts.set(record.id, record);
      return record;
    },
    getArtifact: id => artifacts.get(id) ?? null,
    readArtifactContent: id => artifacts.get(id)?.inlineText ?? null,
    getAncestry: () => [],
    getMemoryCard: () => null,
    listMemoryCards: () => [],
  };
  return { artifacts, store };
}

describe("VirtualOverlayWorkspace", () => {
  it("reads staged edits and writes, keeping an isolated per-branch baseline", () => {
    const rootDir = directory();
    const path = join(rootDir, "file");
    writeFileSync(path, "first\nsecond");
    const workspace = new VirtualOverlayWorkspace({ rootDir, mode: "virtual_overlay" });
    const first = workspace.editFile("./file", "first", "one");
    assert.equal(first.staged, true);
    assert.deepEqual(workspace.readFile("file"), {
      content: "one\nsecond", sha256: sha256Hex("one\nsecond"), byteLength: 10, fromOverlay: true,
    });
    const child = createWorkspaceView({ rootDir, mode: "virtual_overlay", overlay: first.overlay });
    first.overlay.file!.deleted = true;
    workspace.editFile("file", "one", "two");
    assert.equal(workspace.readFile("file").content, "two\nsecond");
    workspace.writeFile("file", "final 🐢");
    assert.equal(workspace.readFile("file").content, "final 🐢");
    assert.equal(workspace.readFile("file").byteLength, 10);
    assert.equal(child.readFile("file").content, "one\nsecond");
    child.editFile("file", "one", "$&");
    assert.equal(child.readFile("file").content, "$&\nsecond");
    assert.equal(workspace.getOverlay().file!.baseSha256, sha256Hex("first\nsecond"));
    assert.equal(readFileSync(path, "utf8"), "first\nsecond");
    assert.deepEqual(readdirSync(rootDir), ["file"]);
  });

  it("rejects missing and overlapping matches, and handles prototype-key paths", () => {
    const view = createWorkspaceView({ rootDir: directory(), mode: "virtual_overlay" });
    view.writeFile("__proto__", "aaa");
    assert.throws(() => view.editFile("__proto__", "b", "x"), /not found/);
    assert.throws(() => view.editFile("__proto__", "aa", "x"), /ambiguous/i);
    assert.equal(view.readFile("__proto__").content, "aaa");
  });

  it("denies traversal, outside links, dangling links and retargeted patch paths", () => {
    const rootDir = directory();
    const outside = directory();
    symlinkSync(outside, join(rootDir, "escape"));
    symlinkSync(join(outside, "missing"), join(rootDir, "broken"));
    const view = createWorkspaceView({ rootDir, mode: "virtual_overlay" });
    assert.throws(() => view.readFile("../etc/passwd"), PolicyDeniedError);
    assert.throws(() => view.writeFile("escape/child/file", "x"), PolicyDeniedError);
    assert.throws(() => view.writeFile("broken", "x"), PolicyDeniedError);
    const patch = view.writeFile("sub/new", "x").patchDraft!;
    symlinkSync(outside, join(rootDir, "sub"));
    assert.throws(() => view.applyPatchToDisk(patch), PolicyDeniedError);
    assert.deepEqual(readdirSync(outside), []);
  });

  it("emits one net diff per change, omitting reverted and read-only files", () => {
    const rootDir = directory();
    writeFileSync(join(rootDir, "a"), "same\nold\nsame");
    writeFileSync(join(rootDir, "b"), "before");
    writeFileSync(join(rootDir, "c"), "read-only");
    const view = createWorkspaceView({ rootDir, mode: "virtual_overlay" });
    view.editFile("a", "old", "intermediate");
    view.editFile("a", "intermediate", "new");
    view.writeFile("b", "temp");
    view.writeFile("b", "before");
    view.readFile("c");
    view.writeFile("sub/d", "");
    const drafts = view.buildPendingPatchDrafts();
    assert.deepEqual(drafts.map(p => [p.relativePath, p.operation]), [["a", "modify"], ["sub/d", "create"]]);
    assert.match(drafts[0]!.diffPreview, /-old\n\+new/);
    assert.doesNotMatch(drafts[0]!.diffPreview, /same|intermediate/);
    assert.equal(drafts[1]!.baseSha256, null);
    assert.equal(drafts[1]!.targetSha256, sha256Hex(""));
    assert.equal(existsSync(join(rootDir, "sub")), false);
  });

  it("applies persisted artifacts with atomic replacement, verification and idempotent replay", () => {
    const rootDir = directory();
    const path = join(rootDir, "a");
    writeFileSync(path, "original");
    const inode = statSync(path).ino;
    const { store, artifacts } = memoryStore();
    const options = { rootDir, artifactStore: store, identityId: "id_a", branchId: "br_b" };
    const view = createWorkspaceView({ ...options, mode: "virtual_overlay" });
    const patch = view.writeFile("a", "target").patchDraft!;
    assert.equal(artifacts.get(patch.stagedArtifactId!)!.kind, "staged_file");
    const reopened = createWorkspaceView({ ...options, mode: "direct" });
    assert.deepEqual(reopened.applyPatchToDisk(patch), {
      outcome: "accepted", beforeSha256: sha256Hex("original"), afterSha256: sha256Hex("target"),
    });
    assert.notEqual(statSync(path).ino, inode);
    assert.equal(readFileSync(path, "utf8"), "target");
    assert.deepEqual(readdirSync(rootDir), ["a"]);
    assert.deepEqual(reopened.applyPatchToDisk(patch), {
      outcome: "already_satisfied", beforeSha256: patch.targetSha256, afterSha256: patch.targetSha256,
    });
    artifacts.get(patch.stagedArtifactId!)!.inlineText = "corrupted";
    assert.equal(reopened.applyPatchToDisk(patch).outcome, "error");
    assert.equal(readFileSync(path, "utf8"), "target");
    const create = view.writeFile("nested/new", "created").patchDraft!;
    assert.equal(reopened.applyPatchToDisk(create).outcome, "accepted");
    assert.equal(readFileSync(join(rootDir, "nested/new"), "utf8"), "created");
  });

  it("retains the first observed baseline and refuses concurrent changes (T07)", () => {
    const rootDir = directory();
    const path = join(rootDir, "a");
    writeFileSync(path, "initial");
    const view = createWorkspaceView({ rootDir, mode: "virtual_overlay" });
    assert.equal(view.readFile("a").fromOverlay, false);
    writeFileSync(path, "external");
    assert.equal(view.readFile("a").content, "initial");
    const patch = view.editFile("a", "initial", "mine").patchDraft!;
    assert.equal(patch.baseSha256, sha256Hex("initial"));
    assert.deepEqual(view.applyPatchToDisk(patch), {
      outcome: "conflict", beforeSha256: sha256Hex("external"), afterSha256: sha256Hex("external"),
      errorText: "File changed on disk since baseline",
    });
    assert.equal(readFileSync(path, "utf8"), "external");
    const create = view.writeFile("new", "mine").patchDraft!;
    writeFileSync(join(rootDir, "new"), "external");
    assert.equal(view.applyPatchToDisk(create).outcome, "conflict");
    assert.equal(readFileSync(join(rootDir, "new"), "utf8"), "external");
  });

  it("checks again before rename if the disk changed while loading a candidate", () => {
    const rootDir = directory();
    const path = join(rootDir, "file");
    writeFileSync(path, "base");
    const { store } = memoryStore();
    const view = createWorkspaceView({
      rootDir, mode: "virtual_overlay", artifactStore: store, identityId: "id_1", branchId: "br_1",
    });
    const patch = view.writeFile("file", "target").patchDraft!;
    const readContent = store.readArtifactContent;
    store.readArtifactContent = id => {
      writeFileSync(path, "concurrent edit");
      return readContent(id);
    };
    const result = view.applyPatchToDisk(patch);
    assert.equal(result.outcome, "conflict");
    assert.equal(result.afterSha256, sha256Hex("concurrent edit"));
    assert.equal(readFileSync(path, "utf8"), "concurrent edit");
    assert.deepEqual(readdirSync(rootDir), ["file"]);
  });

  it("honors deletion tombstones and checks delete baselines on replay", () => {
    const rootDir = directory();
    const path = join(rootDir, "a");
    writeFileSync(path, "base");
    const view = createWorkspaceView({ rootDir, mode: "virtual_overlay" });
    view.readFile("a");
    const overlay = view.getOverlay();
    overlay.a!.deleted = true;
    const child = createWorkspaceView({ rootDir, mode: "virtual_overlay", overlay });
    assert.throws(() => child.readFile("a"), { code: "ENOENT" });
    const patch = child.buildPendingPatchDrafts()[0]!;
    assert.equal(patch.operation, "delete");
    assert.equal(patch.targetSha256, null);
    writeFileSync(path, "changed");
    assert.equal(child.applyPatchToDisk(patch).outcome, "conflict");
    assert.equal(readFileSync(path, "utf8"), "changed");
    writeFileSync(path, "base");
    assert.equal(child.applyPatchToDisk(patch).outcome, "accepted");
    assert.equal(existsSync(path), false);
    assert.equal(child.applyPatchToDisk(patch).outcome, "already_satisfied");
  });
});

const registry = createToolRegistry();
const capabilities: Capability[] = [
  { kind: "fs.read", roots: ["."] },
  { kind: "fs.write", roots: ["."], mode: "stage_patch" },
  { kind: "branch.fork", allowedRoles: ["work"], maxDepth: 1 },
];
const budgetLimit = { maxTokens: 1000, maxTurns: 10, maxDepth: 2 };
const budgetUsed = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0 };
const modelRef = { provider: "faux", modelId: "faux-1" };

function branch(role: BranchRole = "main"): BranchRecord {
  return {
    id: "br_1", role, identityId: "id_1", surfaceId: "private", parentBranchId: null,
    originAnchorId: null, goal: null, headEventId: null, headVersion: 0, activeCheckpointEventId: null,
    capabilities, workspaceMode: "virtual_overlay", workspaceRef: null, overlay: {},
    secrecyCeiling: ["private"], taint: ["private"], budgetLimit, budgetUsed,
    budgetReservedTokens: 0, depth: 0, lifecycleStatus: "active", runStatus: "idle",
    activeRunId: null, attemptNo: 0, executionGeneration: 0, createdAt: 0, updatedAt: 0,
  };
}

function runtime(mode: WorkspaceMode = "virtual_overlay"): ToolRuntimeContext {
  const rootDir = directory();
  return {
    workspace: createWorkspaceView({ rootDir, mode }), branch: { ...branch(), workspaceMode: mode },
    store: memoryStore().store,
    surface: {
      id: "private", identityId: "id_1", audienceKind: "private", allowedScopes: ["private"],
      title: null, workspaceRoot: null,
      foregroundBranchId: "br_1", createdAt: 0, updatedAt: 0,
    },
    identity: {
      id: "id_1", name: "test", systemPrompt: "", defaultCapabilities: capabilities, budgetLimit,
      budgetUsed, budgetReservedTokens: 0, revokedScopes: [], policyVersion: 1, nextEventSeq: 1,
      createdAt: 0, updatedAt: 0,
      config: {
        forkMode: "model_assisted", defaultModel: modelRef, inlineReadMaxBytes: 32,
        inlineReadMaxRounds: 1, artifactInlineMaxBytes: 1024, blobDir: rootDir, durability: "normal",
        compaction: { softLimitTokens: 200, keepRecentTokens: 100, hardReserveTokens: 50 },
        zone0MemoryBudgetTokens: 10, forkContextBudgetTokens: 50, maxConcurrentWork: 1,
      },
    },
  };
}

describe("role-scoped tools", () => {
  it("hides foreground mutations in fork_only while work retains its grants", () => {
    const caps: Capability[] = [...capabilities, { kind: "exec.bash", network: true }];
    function names(role: BranchRole, foregroundWriteMode: "fork_only" | "auto_fold") {
      return createToolRegistry({ foregroundWriteMode }).getToolsForBranch({
        role, capabilities: caps, forkMode: "model_assisted", depth: role === "main" ? 0 : 1,
      }).map(tool => tool.name);
    }
    const all = ["read", "write", "edit", "bash", "fork"];
    for (const role of ["main", "work"] as const) {
      const tools = registry.getToolsForBranch({
        role, workspaceMode: "virtual_overlay", capabilities: caps, forkMode: "model_assisted", depth: 0,
      });
      assert.deepEqual(tools.map(tool => tool.name), ["read", "ls", "find", "grep", "write", "edit", "fork"]);
    }
    assert.deepEqual(names("main", "fork_only"), ["read", "ls", "find", "grep", "fork"]);
    assert.deepEqual(names("work", "fork_only"), all);
    assert.deepEqual(names("main", "auto_fold"), all);
  });

  it("describes fork according to the available tools and exposes only goal, scope and scheduling", () => {
    const tool = registry.getDefinition("fork")!.tool;
    const isolation = /^Run a self-contained sub-task.*Handle normal work directly/;
    const delegation = /^Run a self-contained sub-task.*Fork only to isolate heavy exploration/;
    for (const foregroundWriteMode of ["fork_only", "auto_fold"] as const) {
      const tools = createToolRegistry({ foregroundWriteMode });
      for (const role of ["main", "work"] as const) {
        const projected = tools.getToolsForBranch({
          role, capabilities, forkMode: "model_assisted", depth: role === "main" ? 0 : 1,
        }).find(item => item.name === "fork")!;
        if (role === "main" && foregroundWriteMode === "fork_only") {
          assert.match(projected.description, delegation);
          assert.doesNotMatch(projected.description, /Handle normal work directly/);
        } else {
          assert.match(projected.description, isolation);
        }
      }
    }
    const { properties: props } = tool.parameters as { properties: Record<string, { description: string }> };
    assert.deepEqual(Object.keys(props).sort(), ["context", "deliverPaths", "goal", "mode", "scopePaths"]);
    assert.match(props.goal!.description, /result/);
    assert.match(props.scopePaths!.description, /workspace-relative/);
    assert.match(props.mode!.description, /Foreground waits.*Background returns/);
  });

  it("projects exact role sets, gating coding, execution and fork independently", () => {
    function names(role: BranchRole, caps = capabilities, forkMode: "harness_driven" | "model_assisted" = "harness_driven") {
      return registry.getToolsForBranch({ role, capabilities: caps, forkMode, depth: 0 }).map(t => t.name);
    }
    assert.deepEqual(names("main"), ["read", "ls", "find", "grep", "write", "edit"]);
    assert.deepEqual(names("main", capabilities, "model_assisted"), ["read", "ls", "find", "grep", "write", "edit", "fork"]);
    assert.deepEqual(names("main", [{ kind: "branch.fork", allowedRoles: ["work"], maxDepth: 0 }], "model_assisted"), []);
    assert.deepEqual(names("work"), ["read", "ls", "find", "grep", "write", "edit", "fork"]);
    assert.deepEqual(names("work", [{ kind: "exec.bash", network: false }]), ["bash"]);
    for (const restriction of [{ allow: ["echo"] }, { deny: ["rm"] }]) {
      const restricted = names("work", [...capabilities, { kind: "exec.bash", network: true, ...restriction }]);
      assert.deepEqual(restricted.slice(0, 4), ["read", "ls", "find", "grep"]);
    }
    assert.deepEqual(names("distill"), ["emit_digest", "inspect_artifact"]);
    assert.deepEqual(names("compact"), ["emit_compact"]);
    assert.deepEqual(names("recall"), ["search_history", "read_card", "inspect_artifact"]);
    assert.deepEqual(names("audit"), ["inspect_artifact", "read_card"]);
    assert.equal(registry.getDefinition("unknown"), null);
    for (const name of ["read", "ls", "find", "grep", "inspect_artifact", "read_card", "search_history"]) {
      assert.equal(registry.getDefinition(name)!.replaySafe, true);
    }
    for (const name of ["write", "edit", "bash", "fork", "emit_digest", "emit_compact"]) {
      assert.equal(registry.getDefinition(name)!.replaySafe, false);
    }
  });

  it("ls, find and grep reflect CoW staged overlay edits, enforce deny/T11 revocations, and avoid overlay bloat", async () => {
    const ctx = runtime();
    ctx.identity.config.inlineReadMaxBytes = 4096;
    ctx.identity.defaultCapabilities = [
      { kind: "fs.read", roots: ["."], deny: [".private", "**/.env", "**/.env.*"] },
      { kind: "fs.write", roots: ["."], mode: "stage_patch" },
    ];
    ctx.branch.capabilities = [...ctx.identity.defaultCapabilities];

    const root = ctx.workspace.rootDir;
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, ".private"), { recursive: true });
    mkdirSync(join(root, "secrets"), { recursive: true });
    mkdirSync(join(root, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(root, "src/app.ts"), "export const TOKEN = 'old_value';\n");
    writeFileSync(join(root, "src/notes.txt"), "hello world\n");
    writeFileSync(join(root, "src/bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x6f, 0x6c, 0x64]));
    writeFileSync(join(root, ".env"), "SECRET_KEY=top_secret_env\n");
    writeFileSync(join(root, ".private/draft.md"), "SECRET_KEY=top_secret_private\n");
    writeFileSync(join(root, "secrets/key.txt"), "SECRET_KEY=top_secret_revoked\n");
    writeFileSync(join(root, "node_modules/pkg/index.js"), "old_value in deps\n");
    // Symlink cycle & external symlink escape must be skipped safely without looping or leaking.
    symlinkSync("..", join(root, "src/loop"));
    const outside = directory();
    writeFileSync(join(outside, "leak.txt"), "old_value outside\n");
    symlinkSync(join(outside, "leak.txt"), join(root, "src/escape.txt"));

    // Stage a new file in a staged-only directory + edit an existing file in CoW overlay!
    await registry.getDefinition("write")!.execute(
      { path: "virtualdir/feature.ts", content: "export const MAGIC = 'staged_only_value';\n" },
      ctx,
    );
    await registry.getDefinition("edit")!.execute(
      { path: "src/app.ts", oldText: "old_value", newText: "new_staged_value" },
      ctx,
    );
    const overlayKeysBefore = Object.keys(ctx.workspace.getOverlay()).sort();

    // Live T11 revocation on secrets/**
    ctx.identity.revokedScopes = ["path:secrets/**"];

    const ls = registry.getDefinition("ls")!;
    const find = registry.getDefinition("find")!;
    const grep = registry.getDefinition("grep")!;

    // 1. ls shows real + virtual staged dirs/files, hides denied/revoked paths even with showHidden: true
    const rootLs = await ls.execute({ showHidden: true }, ctx);
    assert.equal(rootLs.isError, false);
    assert.match(rootLs.text, /src\//);
    assert.match(rootLs.text, /virtualdir\/ \[staged\]/);
    assert.doesNotMatch(rootLs.text, /\.private/);
    assert.doesNotMatch(rootLs.text, /\.env/);
    assert.doesNotMatch(rootLs.text, /secrets/);

    const virtualLs = await ls.execute({ path: "virtualdir" }, ctx);
    assert.equal(virtualLs.isError, false);
    assert.equal(virtualLs.text, "feature.ts [staged]");

    // 2. find matches staged + real .ts files, skips node_modules, denied, revoked, and symlink escapes
    const tsFiles = await find.execute({ pattern: "*.ts" }, ctx);
    assert.equal(tsFiles.isError, false);
    assert.deepEqual(tsFiles.text.split("\n"), ["src/app.ts", "virtualdir/feature.ts"]);

    // 3. grep sees staged edit + staged new file, never sees stale disk value, binary, deps, escape, or secrets
    const grepStaged = await grep.execute({ pattern: "new_staged_value|staged_only_value" }, ctx);
    assert.equal(grepStaged.isError, false);
    assert.match(grepStaged.text, /src\/app\.ts:1: export const TOKEN = 'new_staged_value';/);
    assert.match(grepStaged.text, /virtualdir\/feature\.ts:1: export const MAGIC = 'staged_only_value';/);

    const grepOld = await grep.execute({ pattern: "old_value", literal: true }, ctx);
    assert.equal(grepOld.isError, false);
    assert.match(grepOld.text, /no matches/);

    const grepSecrets = await grep.execute({ pattern: "SECRET_KEY" }, ctx);
    assert.equal(grepSecrets.isError, false);
    assert.match(grepSecrets.text, /no matches/);

    // 4. grep single-file and glob filter + case-insensitive matching
    const grepNotes = await grep.execute({ pattern: "HELLO", glob: "*.txt", ignoreCase: true }, ctx);
    assert.equal(grepNotes.text, "src/notes.txt:1: hello world");

    // 5. Scanning/grepping unmodified files MUST NOT pin extra baselines into overlay!
    assert.deepEqual(Object.keys(ctx.workspace.getOverlay()).sort(), overlayKeysBefore);

    // 6. Deletion tombstones hide deleted files from ls, find, and grep without touching disk!
    ctx.workspace.readFile("src/notes.txt");
    const overlayWithDelete = ctx.workspace.getOverlay();
    overlayWithDelete["src/notes.txt"]!.deleted = true;
    const childCtx: ToolRuntimeContext = {
      ...ctx,
      workspace: createWorkspaceView({ rootDir: root, mode: "virtual_overlay", overlay: overlayWithDelete }),
    };
    assert.doesNotMatch((await ls.execute({ path: "src" }, childCtx)).text, /notes\.txt/);
    assert.doesNotMatch((await find.execute({ path: "src", pattern: "*.txt" }, childCtx)).text, /notes\.txt/);
    assert.match((await grep.execute({ pattern: "hello", path: "src" }, childCtx)).text, /no matches/);
  });

  it("stages coding tools, slices lines and offloads large reads with both ends (T02)", async () => {
    const ctx = runtime();
    const content = "start\n" + "🐢".repeat(30) + "\nend";
    const result = await registry.getDefinition("write")!.execute({ path: "a", content }, ctx);
    assert.match(result.text, /Staged/);
    assert.ok(result.updatedOverlay?.a?.stagedArtifactId);
    const edit = await registry.getDefinition("edit")!.execute({ path: "a", oldText: "end", newText: "tail" }, ctx);
    assert.equal(edit.updatedOverlay?.a?.stagedSha256, sha256Hex(content.replace("end", "tail")));
    const read = registry.getDefinition("read")!;
    const slice = await read.execute({ path: "a", offset: 3, limit: 1 }, ctx);
    assert.equal(slice.text, "tail");
    const full = await read.execute({ path: "a" }, ctx);
    assert.match(full.text, /^start[\s\S]+tail\n\[\d+ bytes omitted.*read\(\{ path: "artifact:ar_/);
    assert.doesNotMatch(full.text, /�/);
    const artifactId = full.artifactRefs![0]!;
    assert.equal(ctx.store.readArtifactContent(artifactId), content.replace("end", "tail"));
    const inspect = registry.getDefinition("inspect_artifact")!;
    assert.equal((await inspect.execute({ artifactId, limit: 1 }, ctx)).text, "start");
    assert.equal(existsSync(join(ctx.workspace.rootDir, "a")), false);
  });

  it("refuses shell execution in virtual mode", async () => {
    const ctx = runtime();
    const result = await registry.getDefinition("bash")!.execute({ command: "touch marker" }, ctx);
    assert.equal(result.isError, true);
    assert.match(result.text, /virtual_overlay/);
    assert.equal(existsSync(join(ctx.workspace.rootDir, "marker")), false);
  });

  it("continues a long UTF-8 artifact line without creating another artifact", async () => {
    const ctx = runtime();
    ctx.readArtifact = () => ({ content: "first\n" + "茶".repeat(15) + "\nlast", secrecy: ["private"] });
    const read = registry.getDefinition("read")!;
    const first = await read.execute({ path: "artifact:ar_example", offset: 2 }, ctx);
    assert.ok(first.text.startsWith("茶".repeat(10) + "\n"));
    assert.match(first.text, /offset: 2, limit: 400, byteOffset: 30/);
    assert.deepEqual(first.artifactRefs, ["ar_example"]);
    const rest = await read.execute({ path: "ar_example", offset: 2, byteOffset: 30 }, ctx);
    assert.equal(rest.text, "茶".repeat(5) + "\nlast");
    assert.deepEqual(rest.taintAdded, ["private"]);
  });

  it("returns promptly and leaves background jobs alive with redirected or inherited pipes", async () => {
    const ctx = runtime("direct");
    ctx.branch.capabilities = ctx.identity.defaultCapabilities = [...capabilities, { kind: "exec.bash", network: true }];
    const bash = registry.getDefinition("bash")!;
    for (const command of ["nohup sleep 30 >/dev/null 2>&1 </dev/null &", "sleep 30 &"]) {
      const start = performance.now();
      const result = await bash.execute({ command: command + " echo $!", timeoutMs: 2000 }, ctx);
      const pid = Number.parseInt(result.text, 10);
      assert.ok(pid > 1);
      try {
        assert.ok(performance.now() - start < 1000, result.text);
        assert.equal(result.isError, false);
        assert.ok(process.kill(pid, 0));
      } finally {
        try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
      }
    }
  });

  it("drains output beyond the shell capture limit and lets the process finish", async () => {
    const ctx = runtime("direct");
    ctx.branch.capabilities = ctx.identity.defaultCapabilities = [...capabilities, { kind: "exec.bash", network: true }];
    const command = "node -e 'process.stdout.write(\"x\".repeat(9 * 1024 * 1024))' && touch finished";
    const result = await registry.getDefinition("bash")!.execute({ command }, ctx);
    assert.equal(result.isError, false);
    assert.ok(existsSync(join(ctx.workspace.rootDir, "finished")));
    const captured = ctx.store.readArtifactContent(result.artifactRefs![0]!)!;
    assert.match(captured.slice(-80), /1048576 bytes discarded at capture limit/);
  });

  for (const mode of ["direct", "worktree_copy"] as const) {
    it(`writes atomically and runs shell commands in ${mode}`, async () => {
      const ctx = runtime(mode);
      ctx.branch.capabilities = ctx.identity.defaultCapabilities = [...capabilities, { kind: "exec.bash", network: true }];
      const bash = registry.getDefinition("bash")!;
      assert.equal(ctx.workspace.writeFile("dir/a", "hello").staged, false);
      ctx.workspace.editFile("dir/a", "hello", "world");
      const result = await bash.execute({ command: "cat dir/a" }, ctx);
      assert.deepEqual(result, { text: "world", isError: false });
      assert.deepEqual(readdirSync(join(ctx.workspace.rootDir, "dir")), ["a"]);
      assert.deepEqual(await bash.execute({ command: "true" }, ctx), { text: "(exit 0, no output)", isError: false });
      const timedOut = await bash.execute({ command: "sleep 3 | cat", timeoutMs: 50 }, ctx);
      assert.equal(timedOut.isError, true);
      assert.match(timedOut.text, /timed out after 0\.05s/);
      const failed = await bash.execute({ command: "printf '%100s' x >&2; exit 7" }, ctx);
      assert.equal(failed.isError, true);
      assert.match(ctx.store.readArtifactContent(failed.artifactRefs![0]!)!, /x\n\[exit code: 7\]/);
    });
  }

  it("forwards a single fork request and returns only branch status", async () => {
    const ctx = runtime();
    const request = { goal: "test", scopePaths: ["src"], mode: "background" };
    ctx.onForkRequest = async args => {
      assert.deepEqual(args, request);
      return { branchId: "br_2", status: "queued" };
    };
    const result = await registry.getDefinition("fork")!.execute(request, ctx);
    assert.deepEqual(result, { text: "Branch br_2 started (queued).", isError: false });
  });

  it("validates digest and checkpoint fields including nested card drafts", async () => {
    const ctx = runtime();
    const digest = registry.getDefinition("emit_digest")!;
    const compact = registry.getDefinition("emit_compact")!;
    const args = { conclusion: "done", evidenceRefs: ["ev_1"] };
    assert.deepEqual(JSON.parse((await digest.execute(args, ctx)).text), args);
    assert.equal((await digest.execute({ ...args, proposedCards: [{ title: "incomplete" }] }, ctx)).isError, true);
    assert.equal((await digest.execute({ ...args, evidenceRefs: "ev_1" }, ctx)).isError, true);
    assert.equal((await compact.execute({ summary: "only" }, ctx)).isError, true);
    const payload = { summary: "ok", activeConstraints: ["limit"], openQuestions: [],
      folds: [{ fromTurn: 2, toTurn: 2, summary: "Earlier observations" }] };
    assert.deepEqual(JSON.parse((await compact.execute(payload, ctx)).text), payload);
  });

  it("recalls visible cards and recent matching ancestry, respecting revocation", async () => {
    const ctx = runtime();
    ctx.branch.role = "recall";
    ctx.branch.headEventId = "ev_2";
    ctx.store.getMemoryCard = id => ({
      id, identityId: ctx.identity.id, lineageId: id, versionNo: 1, supersedesCardId: null,
      scope: "personal", audienceId: "private", title: "card", body: "note", pinned: false,
      status: "active", evidenceKind: "user_statement", evidenceRefs: ["ev_1"], derivedFrom: [],
      validUnder: {}, tags: [], secrecy: ["private"], originProposalId: null, originReceiptId: null, createdAt: 0,
    });
    ctx.store.getAncestry = head => {
      assert.equal(head, "ev_2");
      return [1, 2].map(seq => ({
        id: `ev_${seq}`, identityId: ctx.identity.id, surfaceId: ctx.surface.id, branchId: ctx.branch.id,
        parentEventId: seq === 1 ? null : "ev_1", seq, kind: "user", payload: { text: "Note " + seq },
        sourceEventId: null, secrecy: ["private"], audience: ["private"], evidenceKind: "user_statement",
        artifactRefs: [], tokenEstimate: 1, idempotencyKey: null, createdAt: seq,
      }));
    };
    const card = registry.getDefinition("read_card")!;
    const search = registry.getDefinition("search_history")!;
    const read = await card.execute({ cardId: "mc_1" }, ctx);
    assert.equal(JSON.parse(read.text).body, "note");
    assert.deepEqual(read.taintAdded, ["private"]);
    const recent = await search.execute({ query: "note", limit: 1 }, ctx);
    assert.deepEqual(JSON.parse(recent.text), [{ eventId: "ev_2", kind: "user", snippet: '{"text":"Note 2"}' }]);
    ctx.identity.revokedScopes = ["private"];
    assert.equal((await card.execute({ cardId: "mc_1" }, ctx)).isError, true);
    assert.equal((await search.execute({ query: "note" }, ctx)).text, "[]");
  });
});

function modelInput(role: BranchRole = "main"): ModelCallInput {
  const tools = registry.getToolsForBranch({ role, capabilities, depth: 0, forkMode: "model_assisted" });
  return {
    branch: branch(role), modelRef,
    projected: {
      context: { systemPrompt: "test", messages: [{ role: "user", content: "hello", timestamp: 0 }], tools },
      toolChoice: "none", prefixDigest: "prefix", suffixOnly: true, activeCardIds: [],
      omittedByAudienceCount: 0, omittedOpenToolGroupsCount: 0, tokenEstimate: 10, checkpointBypassedForTaint: false,
    },
  };
}

describe("model drivers", () => {
  it("captures complete immutable call snapshots and dispatches branch, role and fallback scripts", async () => {
    const driver = new ScriptedModelDriver(async input => assistantText(input.branch.role));
    const parallel = assistantToolCalls([
      { id: "a", name: "read", arguments: { path: "one" } },
      { name: "read", arguments: { path: "two" } },
    ]);
    driver.enqueueForRole("main", parallel).enqueueForBranch("br_1", assistantText("first"));
    const input = modelInput();
    let captured: unknown;
    input.onPayload = payload => { captured = payload; };
    const first = await driver.complete(input);
    assert.deepEqual(first.message, assistantText("first"));
    assert.deepEqual(first.capturedPayload, captured);
    assert.deepEqual(captured, { ...input.projected.context, toolChoice: "none" });
    assert.deepEqual(driver.capturedCalls[0], input);
    input.projected.context.messages.length = 0;
    input.projected.context.tools!.pop();
    input.branch.id = "br_other";
    assert.deepEqual(driver.capturedCalls[0]!.projected, modelInput().projected);
    assert.equal(driver.capturedCalls[0]!.branch.id, "br_1");
    const second = await driver.complete(input);
    assert.deepEqual(second.message, parallel);
    assert.equal(second.message.stopReason, "toolUse");
    assert.equal(second.message.content.length, 2);
    assert.deepEqual((await driver.complete(modelInput("work"))).message, assistantText("work"));
    assert.equal(driver.capturedCalls.length, 3);
  });

  it("checks abort before consuming scripts, records failed requests and detects exhaustion", async () => {
    const driver = new ScriptedModelDriver([assistantText("one")]);
    await assert.rejects(driver.complete({ ...modelInput(), signal: AbortSignal.abort() }));
    assert.deepEqual((await driver.complete(modelInput())).message, assistantText("one"));
    await assert.rejects(driver.complete(modelInput()), /No scripted response/);
    assert.equal(driver.capturedCalls.length, 3);
  });

  it("retries a dropped reply and resets partial deltas before streaming the replacement", async () => {
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    faux.setResponses([
      assistantText("partial", { stopReason: "error", errorMessage: "the reply ended before it was complete" }),
      assistantText("partial again", { stopReason: "error", errorMessage: "Stream ended before a terminal response" }),
      assistantText("complete"),
    ]);
    let visible = "";
    const result = await new PiAiModelDriver(models, undefined, [0, 0]).complete({
      ...modelInput(),
      onStreamEvent(event) {
        if (event.type === "reset") visible = "";
        if (event.type === "text_delta") visible += event.delta;
      },
    });
    assert.equal(result.message.stopReason, "stop");
    assert.equal(visible, "complete");
    assert.equal(faux.state.callCount, 3);
  });

  it("stops on permanent errors or cancellation, including cancellation during backoff", async () => {
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    const driver = new PiAiModelDriver(models);
    faux.setResponses([
      assistantText("", { stopReason: "error", errorMessage: "Invalid prompt: usage policy, network" }),
      assistantText("", { stopReason: "aborted", errorMessage: "server_error" }),
      assistantText("", { stopReason: "error", errorMessage: "429 Too Many Requests" }),
    ]);
    assert.equal((await driver.complete(modelInput())).message.stopReason, "error");
    assert.equal(faux.state.callCount, 1);
    assert.equal((await driver.complete(modelInput())).message.stopReason, "aborted");
    const controller = new AbortController();
    await assert.rejects(driver.complete({
      ...modelInput(), signal: controller.signal,
      onStreamEvent(event) { if (event.type === "reset") controller.abort(); },
    }), { name: "AbortError" });
    assert.equal(faux.state.callCount, 3);
  });

  it("leaves overflow errors to the harness even when transport errors are present", async () => {
    const models = createModels();
    models.setProvider(fauxProvider().provider);
    let attempts = 0;
    models.streamSimple = () => {
      attempts++;
      throw Object.assign(new Error("network: context_length_exceeded"), { status: 503 });
    };
    await assert.rejects(new PiAiModelDriver(models, undefined, [0]).complete(modelInput()), /context_length_exceeded/);
    assert.equal(attempts, 1);
  });

  it("bounds retries for thrown transport errors and preserves the last exception", async () => {
    const models = createModels();
    models.setProvider(fauxProvider().provider);
    let attempts = 0;
    models.streamSimple = () => {
      attempts++;
      throw new Error("ECONNRESET " + attempts);
    };
    await assert.rejects(new PiAiModelDriver(models, undefined, [0, 0, 0, 0, 0]).complete(modelInput()), /ECONNRESET 6/);
    assert.equal(attempts, 6);
  });

  it("dispatches through pi-ai offline, forwarding payload capture, tool choice and cancellation", async () => {
    const models = createModels();
    const driver = new PiAiModelDriver(models);
    const input = modelInput();
    await assert.rejects(driver.complete(input), /Model not configured: faux\/faux-1/);
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    const payload = { test: "capture" };
    let captured: unknown;
    const streamedDeltas: string[] = [];
    input.onPayload = value => { captured = value; };
    input.onStreamEvent = ev => {
      if (ev.type === "text_delta") streamedDeltas.push(ev.delta);
    };
    input.signal = new AbortController().signal;
    input.sessionId = "branch-1";
    input.disableContinuation = true;
    faux.setResponses([async (context, options, _, model) => {
      assert.ok(options?.signal);
      assert.equal(options.toolChoice, "none");
      assert.equal(options.sessionId, "branch-1");
      assert.equal(options.disableContinuation, true);
      assert.equal(context.messages.at(-1)?.role, "user");
      await options.onPayload?.(payload, model);
      return assistantText("offline streaming works");
    }]);
    const result = await driver.complete(input);
    assert.deepEqual(result.message.content, [{ type: "text", text: "offline streaming works" }]);
    assert.equal(streamedDeltas.join(""), "offline streaming works");
    assert.deepEqual(result.capturedPayload, payload);
    assert.deepEqual(captured, payload);
    assert.equal(faux.state.callCount, 1);
  });
});
