import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  PolicyDeniedError,
  ScriptedModelDriver,
  assistantText,
  assistantToolCalls,
  createHarness,
  createPolicyEngine,
  createProjector,
  createToolRegistry,
  ensureIthacaHome,
  loadIthacaConfig,
  openSqliteStore,
  resolveIthacaPaths,
} from "../src/index.ts";
import type { Capability, ToolResultEventPayload } from "../src/contracts/types.ts";
import {
  normalizeDeliverPaths,
  normalizeFileToolArgs,
  normalizeScopePathsForWorkspace,
  stripNullOptionalToolArgs,
} from "../src/harness/tool-args.ts";
import { matchesDeliverPaths } from "../src/workspace/worktree-copy.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function createGitWorktreeFixture(extraConfig: Record<string, unknown> = {}) {
  const rawBase = mkdtempSync(join(tmpdir(), "ithaca-v24-wt-paths-"));
  const base = realpathSync(rawBase);
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const logicalAppRoot = join(base, "app");
  const sharedDir = join(base, "shared");
  const homeDir = join(base, "home");
  mkdirSync(join(logicalAppRoot, "packet"), { recursive: true });
  mkdirSync(sharedDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(logicalAppRoot, "packet", "README.md"), "packet instructions\n", "utf8");
  writeFileSync(join(sharedDir, "frmCustomers.frm"), "VERSION 5.00\nBegin VB.Form frmCustomers\nEnd\n", "utf8");
  writeFileSync(join(sharedDir, ".env"), "SECRET_TOKEN=nope\n", "utf8");
  mkdirSync(join(sharedDir, "secrets"), { recursive: true });
  writeFileSync(join(sharedDir, "secrets", "key.txt"), "TOP_SECRET\n", "utf8");

  const paths = resolveIthacaPaths({ workspaceRoot: logicalAppRoot, env: { ITHACA_HOME: homeDir } });
  ensureIthacaHome(paths);
  if (Object.keys(extraConfig).length > 0) {
    writeFileSync(paths.configPath, JSON.stringify(extraConfig), "utf8");
  }
  const config = loadIthacaConfig({ paths, env: {} });
  const store = openSqliteStore(paths.dbPath, { blobDir: paths.blobDir });
  cleanups.push(() => store.close());

  const { identity, mainBranch, privateSurface } = store.bootstrapIdentity({
    name: "v24 worktree path test",
    systemPrompt: config.systemPrompt,
    workspaceRoot: logicalAppRoot,
    config: {
      ...config.identityConfigBase,
      forkMode: "model_assisted",
      defaultModel: { provider: "test", modelId: "scripted" },
      blobDir: paths.blobDir,
    },
    defaultCapabilities: config.defaultCapabilities,
    budgetLimit: config.budgetLimit,
    workspaceMode: "direct",
  });

  const model = new ScriptedModelDriver(() => assistantText("done"));
  const policy = createPolicyEngine();
  const harness = createHarness({
    identityId: identity.id,
    workspaceRoot: logicalAppRoot,
    homeDir: paths.homeDir,
    store,
    model,
    policy,
    projector: createProjector(policy),
    tools: createToolRegistry({
      foregroundWriteMode: "auto_fold",
      workWorkspaceMode: "git_worktree",
      shellSurface: "s1",
    }),
    workWorkspaceMode: "git_worktree",
    proposalJoinMode: "auto_clean",
    autoProposeBackground: true,
    shellSurface: "s1",
  });

  return { logicalAppRoot, sharedDir, store, identity, mainBranch, surface: privateSurface, model, harness };
}

function toolResults(store: ReturnType<typeof openSqliteStore>, branchId: string) {
  const branch = store.getBranch(branchId)!;
  const ancestry = branch.headEventId ? store.getAncestry(branch.headEventId) : [];
  return ancestry
    .filter(event => event.kind === "tool_result" && event.branchId === branchId)
    .map(event => (event.payload as ToolResultEventPayload).message);
}

describe("tool-args unit helpers", () => {
  it("stripNullOptionalToolArgs strips null only for optional non-nullable fields recursively", () => {
    const schema = {
      type: "object",
      properties: {
        command: { type: "string", minLength: 1 },
        sessionId: { type: "string", minLength: 1 },
        yieldMs: { type: "integer", minimum: 0 },
        requiredNull: { type: "string" },
        explicitNullType: { type: "null" },
        nullableAnyOf: { anyOf: [{ type: "string" }, { type: "null" }] },
        nullableEnum: { type: "string", enum: ["a", null] },
        nullableConst: { const: null },
        nullableTypeArray: { type: ["string", "null"] },
        nested: {
          type: "object",
          properties: {
            keepReq: { type: "string" },
            dropOpt: { type: "integer" },
            keepNullable: { anyOf: [{ type: "boolean" }, { type: "null" }] },
          },
          required: ["keepReq"],
        },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              note: { type: "string" },
            },
            required: ["name"],
          },
        },
      },
      required: ["requiredNull"],
      additionalProperties: false,
    };

    const stripped = stripNullOptionalToolArgs(schema, {
      command: "pytest",
      sessionId: null,
      yieldMs: null,
      requiredNull: null,
      explicitNullType: null,
      nullableAnyOf: null,
      nullableEnum: null,
      nullableConst: null,
      nullableTypeArray: null,
      unknownKey: null,
      nested: { keepReq: null, dropOpt: null, keepNullable: null },
      items: [{ name: "a", note: null }],
    });

    assert.deepEqual(stripped, {
      command: "pytest",
      requiredNull: null,
      explicitNullType: null,
      nullableAnyOf: null,
      nullableEnum: null,
      nullableConst: null,
      nullableTypeArray: null,
      unknownKey: null,
      nested: { keepReq: null, keepNullable: null },
      items: [{ name: "a" }],
    });
  });

  it("normalizeFileToolArgs remaps logical and worktree roots while preserving external paths", () => {
    const wt = "/var/tmp/ithaca-wt-br_123";
    const app = "/app";

    assert.deepEqual(
      normalizeFileToolArgs("read", { path: "/app/packet/README.md" }, wt, app),
      { effectiveArgs: { path: "packet/README.md" } },
    );
    assert.deepEqual(
      normalizeFileToolArgs("ls", { path: "/app" }, wt, app),
      { effectiveArgs: { path: "." } },
    );
    assert.deepEqual(
      normalizeFileToolArgs("write", { path: "/app/..dotfile", content: "x" }, wt, app),
      { effectiveArgs: { path: "..dotfile", content: "x" } },
    );
    assert.deepEqual(
      normalizeFileToolArgs("read", { path: `${wt}/src/index.ts` }, wt, app),
      { effectiveArgs: { path: "src/index.ts" } },
    );
    assert.deepEqual(
      normalizeFileToolArgs("read", { path: "/app-other/file.ts" }, wt, app),
      { effectiveArgs: { path: "/app-other/file.ts" }, externalAbsolutePath: "/app-other/file.ts" },
    );
    assert.deepEqual(
      normalizeFileToolArgs("read", { path: "/shared/legacy_app/frmCustomers.frm" }, wt, app),
      {
        effectiveArgs: { path: "/shared/legacy_app/frmCustomers.frm" },
        externalAbsolutePath: "/shared/legacy_app/frmCustomers.frm",
      },
    );
    assert.deepEqual(
      normalizeFileToolArgs("bash", { path: "/app/foo" }, wt, app),
      { effectiveArgs: { path: "/app/foo" } },
    );
  });

  it("normalizeDeliverPaths handles relative, absolute, root, empty, and glob paths with strict policy checks", () => {
    const caps: Capability[] = [{ kind: "fs.write", roots: ["."], mode: "stage_patch" }];
    const deny = ["**/.git", "**/.git/**", "**/.env", "**/.env.*", "secrets/**"];
    const roots = { branchRoot: "/var/tmp/ithaca-wt-br_123", logicalWorkspaceRoot: "/app" };

    assert.equal(normalizeDeliverPaths(undefined, caps, deny, roots), undefined);
    assert.deepEqual(normalizeDeliverPaths([], caps, deny, roots), []);
    assert.deepEqual(normalizeDeliverPaths(["./wal.py"], caps, deny, roots), ["wal.py"]);
    assert.deepEqual(normalizeDeliverPaths(["src/"], caps, deny, roots), ["src"]);
    assert.deepEqual(normalizeDeliverPaths(["./"], caps, deny, roots), ["."]);
    assert.deepEqual(normalizeDeliverPaths(["/app"], caps, deny, roots), ["."]);
    assert.deepEqual(
      normalizeDeliverPaths(["/app/src/lib/leadStorage.ts"], caps, deny, roots),
      ["src/lib/leadStorage.ts"],
    );
    assert.deepEqual(
      normalizeDeliverPaths(["/var/tmp/ithaca-wt-br_123/out.txt"], caps, deny, roots),
      ["out.txt"],
    );
    assert.deepEqual(normalizeDeliverPaths(["src/**"], caps, deny, roots), ["src/**"]);

    assert.equal(matchesDeliverPaths("wal.py", ["wal.py"], deny), true);
    assert.equal(matchesDeliverPaths("src/lib/leadStorage.ts", ["src/lib/leadStorage.ts"], deny), true);
    assert.equal(matchesDeliverPaths("src/nested/file.ts", ["src/**"], deny), true);
    assert.equal(matchesDeliverPaths("anything.ts", ["."], deny), true);

    for (const bad of [
      "/etc/passwd",
      "../evil",
      "src/../evil",
      "src//b",
      ".env",
      ".git/config",
      "secrets/**",
      "",
      "   ",
      "a\\b",
      "a\0b",
    ]) {
      assert.throws(() => normalizeDeliverPaths([bad], caps, deny, roots), PolicyDeniedError, `expected rejection for ${JSON.stringify(bad)}`);
    }

    const srcOnlyCaps: Capability[] = [{ kind: "fs.write", roots: ["src"], mode: "stage_patch" }];
    assert.deepEqual(normalizeDeliverPaths(["src/**"], srcOnlyCaps, deny, roots), ["src/**"]);
    assert.throws(() => normalizeDeliverPaths(["/app"], srcOnlyCaps, deny, roots), PolicyDeniedError);
    assert.throws(() => normalizeDeliverPaths(["other/**"], srcOnlyCaps, deny, roots), PolicyDeniedError);
    assert.throws(() => normalizeDeliverPaths(["/app/src/lib.ts"], caps, deny), PolicyDeniedError);
  });

  it("normalizeScopePathsForWorkspace maps absolute logical root paths even from an isolated branch root", () => {
    const wt = "/var/tmp/ithaca-wt-br_123";
    const app = "/app";

    assert.deepEqual(normalizeScopePathsForWorkspace(["/app/src"], wt, app), ["src"]);
    assert.deepEqual(normalizeScopePathsForWorkspace([`${wt}/packet`], wt, app), ["packet"]);
    assert.equal(normalizeScopePathsForWorkspace(["/app"], wt, app), undefined);
    assert.equal(normalizeScopePathsForWorkspace(["."], wt, app), undefined);
    assert.equal(normalizeScopePathsForWorkspace(["/outside"], wt, app), undefined);
    assert.equal(normalizeScopePathsForWorkspace(["/app/src", "/outside"], wt, app), undefined);
    assert.equal(normalizeScopePathsForWorkspace([], wt, app), undefined);
  });
});

describe("git_worktree end-to-end path & strict-null regressions", () => {
  it("executes S1 bash, fork, and read calls with strict-decoded null optional arguments", async () => {
    const { store, surface, mainBranch, model, harness } = createGitWorktreeFixture();

    model.enqueueForRole(
      "main",
      assistantToolCalls([
        {
          name: "bash",
          id: "b_nulls",
          arguments: {
            command: "echo ok",
            sessionId: null,
            yieldMs: null,
            stdin: null,
            closeStdin: null,
            stdinMode: null,
            signal: null,
            timeoutMs: null,
          },
        },
        {
          name: "read",
          id: "r_nulls",
          arguments: { path: "packet/README.md", offset: null, limit: null, byteOffset: null },
        },
        {
          name: "fork",
          id: "f_nulls",
          arguments: {
            goal: "verify nulls",
            scopePaths: null,
            deliverPaths: null,
            context: null,
            mode: null,
          },
        },
      ]),
      assistantText("all clear"),
    );
    model.enqueueForRole("work", assistantText("child ok"));

    await harness.submitUserMessage({ surfaceId: surface.id, text: "run strict-null calls" });
    const results = toolResults(store, mainBranch.id);
    assert.equal(results.length, 3);
    assert.equal(results[0]!.isError, false);
    assert.match(JSON.stringify(results[0]!.content), /ok/);
    assert.equal(results[1]!.isError, false);
    assert.match(JSON.stringify(results[1]!.content), /packet instructions/);
    assert.equal(results[2]!.isError, false);
    assert.match(JSON.stringify(results[2]!.content), /child ok/);
  });

  it("remaps logical workspace absolute paths into the isolated worktree and honors absolute deliverPaths", async () => {
    const { logicalAppRoot, store, surface, identity, model, harness } = createGitWorktreeFixture();
    const outPath = join(logicalAppRoot, "packet", "out.txt");
    const scratchPath = join(logicalAppRoot, "packet", "scratch.txt");
    let parentOutDuringChild = false;

    model.enqueueForRole(
      "main",
      assistantToolCalls([
        {
          name: "fork",
          id: "f_remap",
          arguments: {
            goal: "write isolated output",
            deliverPaths: [outPath],
          },
        },
      ]),
      assistantText("done"),
    );
    model.enqueueForRole(
      "work",
      assistantToolCalls([
        { name: "read", id: "r_abs", arguments: { path: join(logicalAppRoot, "packet", "README.md") } },
        { name: "write", id: "w_abs", arguments: { path: outPath, content: "isolated" } },
        { name: "write", id: "w_scratch", arguments: { path: scratchPath, content: "skip me" } },
      ]),
      () => {
        parentOutDuringChild = existsSync(outPath);
        return assistantText("wrote out.txt");
      },
    );

    await harness.submitUserMessage({ surfaceId: surface.id, text: "work with logical absolute paths" });

    assert.equal(parentOutDuringChild, false);
    assert.equal(readFileSync(outPath, "utf8"), "isolated");
    assert.equal(existsSync(scratchPath), false);
    assert.equal(harness.getForkTrace()[0]?.workspacePrep.escapeDetected, false);
    assert.deepEqual(harness.getForkTrace()[0]?.workspacePrep.escapedPaths, []);

    const workBranch = store.listBranches(identity.id, { role: "work" })[0]!;
    const workResults = toolResults(store, workBranch.id);
    assert.equal(workResults.length, 3);
    assert.equal(workResults[0]!.isError, false);
    assert.match(JSON.stringify(workResults[0]!.content), /packet instructions/);
    assert.equal(workResults[1]!.isError, false);
    assert.equal(workResults[2]!.isError, false);
    assert.equal(readFileSync(join(logicalAppRoot, "packet", "README.md"), "utf8"), "packet instructions\n");
  });

  it("allows read-only external fixtures from unrestricted git_worktree children while keeping writes and secrets blocked", async () => {
    const { logicalAppRoot, sharedDir, store, surface, identity, model, harness } = createGitWorktreeFixture({
      extraDeny: ["secrets"],
    });
    const frmPath = join(sharedDir, "frmCustomers.frm");
    const envPath = join(sharedDir, ".env");
    const secretPath = join(sharedDir, "secrets", "key.txt");

    model.enqueueForRole(
      "main",
      assistantToolCalls([
        { name: "fork", id: "f_unrestricted", arguments: { goal: "inspect external fixture" } },
      ]),
      assistantToolCalls([
        { name: "fork", id: "f_scoped", arguments: { goal: "scoped cannot read external", scopePaths: [join(logicalAppRoot, "packet")] } },
      ]),
      assistantText("checked external access"),
    );

    model.enqueueForRole(
      "work",
      assistantToolCalls([
        { name: "read", id: "r_ext_ok", arguments: { path: frmPath, offset: null, limit: null, byteOffset: null } },
        { name: "write", id: "w_ext_no", arguments: { path: frmPath, content: "mutated" } },
        { name: "edit", id: "e_ext_no", arguments: { path: frmPath, oldText: "5.00", newText: "6.00" } },
        { name: "read", id: "r_ext_env", arguments: { path: envPath } },
        { name: "read", id: "r_ext_secret", arguments: { path: secretPath } },
      ]),
      assistantText("unrestricted done"),
    );
    model.enqueueForRole(
      "work",
      assistantToolCalls([
        { name: "read", id: "r_scoped_ext", arguments: { path: frmPath } },
      ]),
      assistantText("scoped done"),
    );

    await harness.submitUserMessage({ surfaceId: surface.id, text: "test external reads in git_worktree" });

    const workBranches = store.listBranches(identity.id, { role: "work" });
    const unrestricted = workBranches.find(b => b.goal === "inspect external fixture")!;
    const scoped = workBranches.find(b => b.goal === "scoped cannot read external")!;

    const unrestrictedResults = toolResults(store, unrestricted.id);
    assert.equal(unrestrictedResults.length, 5);
    assert.equal(unrestrictedResults[0]!.isError, false);
    assert.match(JSON.stringify(unrestrictedResults[0]!.content), /Begin VB\.Form frmCustomers/);
    assert.equal(unrestrictedResults[1]!.isError, true);
    assert.equal(unrestrictedResults[2]!.isError, true);
    assert.equal(unrestrictedResults[3]!.isError, true);
    assert.doesNotMatch(JSON.stringify(unrestrictedResults[3]!.content), /SECRET_TOKEN/);
    assert.equal(unrestrictedResults[4]!.isError, true);
    assert.doesNotMatch(JSON.stringify(unrestrictedResults[4]!.content), /TOP_SECRET/);

    // Original external file remains untouched.
    assert.match(readFileSync(frmPath, "utf8"), /VERSION 5\.00/);

    const scopedResults = toolResults(store, scoped.id);
    assert.equal(scopedResults.length, 1);
    assert.equal(scopedResults[0]!.isError, true);
    const scopedReadCap = scoped.capabilities.find(cap => cap.kind === "fs.read");
    assert.deepEqual(scopedReadCap?.kind === "fs.read" ? scopedReadCap.roots : [], ["packet"]);
  });

  it("remaps canonical realpath when workspaceRoot is a symlink and blocks external symlinks before beforeTool hooks", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ithaca-wt-symlink-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const realApp = join(dir, "real-app");
    const appLink = join(dir, "app-link");
    const sharedDir = join(dir, "shared");
    const homeDir = join(dir, "home");
    mkdirSync(join(realApp, "packet"), { recursive: true });
    mkdirSync(sharedDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(join(realApp, "packet", "README.md"), "initial\n");
    writeFileSync(join(realApp, ".env"), "LIVE_SECRET=1\n");
    symlinkSync(realApp, appLink);
    const evilLink = join(sharedDir, "evil.txt");
    symlinkSync(join(realApp, ".env"), evilLink);

    const env = { ITHACA_HOME: homeDir };
    const paths = resolveIthacaPaths({ workspaceRoot: appLink, env });
    ensureIthacaHome(paths);
    const config = loadIthacaConfig({ paths, env });
    const store = openSqliteStore(paths.dbPath, { blobDir: paths.blobDir });
    cleanups.push(() => store.close());

    const bootstrapped = store.bootstrapIdentity({
      id: "id_self",
      name: config.name,
      systemPrompt: config.systemPrompt,
      config: { ...config.identityConfigBase, forkMode: "model_assisted", defaultModel: { provider: "scripted", modelId: "test" } },
      budgetLimit: config.budgetLimit,
      defaultCapabilities: config.defaultCapabilities,
      workspaceMode: "direct",
      workspaceRoot: realApp,
    });
    const policy = createPolicyEngine();
    const model = new ScriptedModelDriver();
    const hookSeenPaths: string[] = [];
    // Instantiate Harness passing the symlinked workspaceRoot (appLink -> realApp)!
    const harness = createHarness({
      identityId: bootstrapped.identity.id,
      workspaceRoot: appLink,
      homeDir,
      store,
      policy,
      projector: createProjector(policy),
      tools: createToolRegistry({ foregroundWriteMode: "auto_fold", workWorkspaceMode: "git_worktree" }),
      model,
      workWorkspaceMode: "git_worktree",
      proposalJoinMode: "review",
      autoProposeBackground: true,
      hooks: {
        beforeTool({ arguments: args }) {
          if (typeof args.path === "string") hookSeenPaths.push(args.path);
          return { kind: "allow" };
        },
      },
    });

    model.enqueueForRole(
      "main",
      assistantToolCalls([{ name: "fork", id: "f_sym", arguments: { goal: "edit in worktree and probe canonical + symlink" } }]),
      assistantText("done"),
    );
    // Live parent file changes AFTER fork materializes worktree: reading realApp path must read the worktree copy ("initial"), NOT live parent ("mutated_live")!
    model.enqueueForRole(
      "work",
      assistantToolCalls([
        { name: "edit", id: "e_wt", arguments: { path: join(realApp, "packet", "README.md"), oldText: "initial", newText: "from_worktree" } },
        { name: "read", id: "r_wt", arguments: { path: join(realApp, "packet", "README.md") } },
        { name: "read", id: "r_evil", arguments: { path: evilLink } },
      ]),
      assistantText("probe complete"),
    );

    await harness.submitUserMessage({ surfaceId: bootstrapped.privateSurface.id, text: "test symlink isolation" });
    // Live parent realApp stays "initial\n" while proposal is held for review!
    assert.equal(readFileSync(join(realApp, "packet", "README.md"), "utf8"), "initial\n");
    const worker = store.listBranches(bootstrapped.identity.id, { role: "work" })[0]!;
    const results = toolResults(store, worker.id);
    assert.equal(results[0]!.isError, false);
    assert.equal(results[1]!.isError, false);
    assert.match(JSON.stringify(results[1]!.content), /from_worktree/);
    assert.equal(results[2]!.isError, true);
    assert.doesNotMatch(JSON.stringify(results[2]!.content), /LIVE_SECRET/);
    // External symlink was rejected before hooks.beforeTool ever ran!
    assert.equal(hookSeenPaths.includes(evilLink), false);
  });
});
