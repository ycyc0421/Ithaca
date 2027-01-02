import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { JsonObject, Tool } from "@earendil-works/pi-ai";
import {
  buildConfiguredModels,
  ensureIthacaHome,
  FileCredentialStore,
  loadIthacaConfig,
  resolveIthacaPaths,
} from "../src/config/index.ts";
import { sha256Hex } from "../src/contracts/ids.ts";
import type { ModelCallInput, ToolRuntimeContext } from "../src/contracts/interfaces.ts";
import type {
  ArtifactRecord,
  BranchRecord,
  BranchRole,
  Capability,
  ModelRef,
  ShellSurface,
  WorkspaceMode,
} from "../src/contracts/types.ts";
import { PiAiModelDriver } from "../src/model/index.ts";
import { defineTool, parameters, stripNullOptionalArgs } from "../src/tools/definition.ts";
import { createToolRegistry } from "../src/tools/index.ts";
import { createWorkspaceView } from "../src/workspace/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "ithaca-strict-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const fullCapabilities: Capability[] = [
  { kind: "fs.read", roots: ["."] },
  { kind: "fs.write", roots: ["."], mode: "stage_patch" },
  { kind: "exec.bash", network: true },
  { kind: "branch.fork", allowedRoles: ["work"], maxDepth: 2 },
];

const budgetLimit = { maxTokens: 10_000, maxTurns: 10, maxDepth: 3 };
const budgetUsed = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0 };

function makeBranch(role: BranchRole = "work", workspaceMode: WorkspaceMode = "git_worktree"): BranchRecord {
  return {
    id: "br_strict_1",
    role,
    identityId: "id_strict_1",
    surfaceId: "private",
    parentBranchId: null,
    originAnchorId: null,
    goal: null,
    headEventId: null,
    headVersion: 0,
    activeCheckpointEventId: null,
    capabilities: fullCapabilities,
    workspaceMode,
    workspaceRef: null,
    overlay: {},
    secrecyCeiling: ["private"],
    taint: ["private"],
    budgetLimit,
    budgetUsed,
    budgetReservedTokens: 0,
    depth: 0,
    lifecycleStatus: "active",
    runStatus: "idle",
    activeRunId: null,
    attemptNo: 0,
    executionGeneration: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

function makeRuntimeContext(mode: WorkspaceMode = "direct"): ToolRuntimeContext {
  const rootDir = makeTempDir("ithaca-strict-ws-");
  const artifacts = new Map<string, ArtifactRecord>();
  const store: ToolRuntimeContext["store"] = {
    createArtifact(input) {
      const record: ArtifactRecord = {
        ...input,
        id: `ar_${artifacts.size}`,
        path: input.path ?? null,
        eventId: null,
        sha256: sha256Hex(input.content),
        inlineText: Buffer.from(input.content).toString("utf8"),
        blobPath: null,
        byteLength: Buffer.byteLength(input.content),
        createdAt: 1,
      };
      artifacts.set(record.id, record);
      return record;
    },
    getArtifact: (id) => artifacts.get(id) ?? null,
    readArtifactContent: (id) => artifacts.get(id)?.inlineText ?? null,
    getAncestry: () => [],
    getMemoryCard: () => null,
    listMemoryCards: () => [],
  };
  return {
    workspace: createWorkspaceView({ rootDir, mode }),
    branch: makeBranch("work", mode),
    store,
    surface: {
      id: "private",
      identityId: "id_strict_1",
      audienceKind: "private",
      allowedScopes: ["private"],
      title: null,
      workspaceRoot: rootDir,
      foregroundBranchId: "br_strict_1",
      createdAt: 0,
      updatedAt: 0,
    },
    identity: {
      id: "id_strict_1",
      name: "test",
      systemPrompt: "",
      defaultCapabilities: fullCapabilities,
      budgetLimit,
      budgetUsed,
      budgetReservedTokens: 0,
      revokedScopes: [],
      policyVersion: 1,
      nextEventSeq: 1,
      createdAt: 0,
      updatedAt: 0,
      config: {
        forkMode: "model_assisted",
        defaultModel: { provider: "magpie", modelId: "chatgpt-api/gpt-6.3-astra" },
        inlineReadMaxBytes: 4096,
        inlineReadMaxRounds: 1,
        artifactInlineMaxBytes: 4096,
        blobDir: rootDir,
        durability: "normal",
        compaction: { softLimitTokens: 200, keepRecentTokens: 100, hardReserveTokens: 50 },
        zone0MemoryBudgetTokens: 10,
        forkContextBudgetTokens: 50,
        maxConcurrentWork: 1,
      },
    },
  };
}

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

async function captureOutgoingRequest(
  driver: PiAiModelDriver,
  modelRef: ModelRef,
  tools: Tool[],
  apiKind: "responses" | "completions",
): Promise<{ http: CapturedRequest; onPayload: Record<string, unknown> }> {
  const originalFetch = globalThis.fetch;
  let capturedHttp: CapturedRequest | undefined;
  let capturedOnPayload: unknown;

  const sseBody = apiKind === "responses"
    ? [
      "event: response.completed",
      `data: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_strict_test",
          status: "completed",
          output: [],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      })}`,
      "",
      "",
    ].join("\n")
    : [
      `data: ${JSON.stringify({
        id: "chatcmpl_strict_test",
        object: "chat.completion.chunk",
        created: 1,
        model: modelRef.modelId,
        choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      })}`,
      "",
      "data: [DONE]",
      "",
      "",
    ].join("\n");

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const rawBody = input instanceof Request
      ? await input.clone().text()
      : typeof init?.body === "string"
        ? init.body
        : "";
    capturedHttp = { url, body: JSON.parse(rawBody) as Record<string, unknown> };
    return new Response(sseBody, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof globalThis.fetch;

  try {
    const callInput: ModelCallInput = {
      branch: makeBranch("work", "git_worktree"),
      modelRef,
      projected: {
        context: {
          systemPrompt: "You are Ithaca.",
          messages: [{ role: "user", content: "ping", timestamp: 1 }],
          tools,
        },
        toolChoice: "auto",
        prefixDigest: "strict-prefix",
        suffixOnly: true,
        activeCardIds: [],
        omittedByAudienceCount: 0,
        omittedOpenToolGroupsCount: 0,
        tokenEstimate: 10,
        checkpointBypassedForTaint: false,
      },
      onPayload(payload) {
        capturedOnPayload = payload;
      },
    };
    const result = await driver.complete(callInput);
    assert.equal(result.message.stopReason, "stop");
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.ok(capturedHttp, "Expected fetch to capture outgoing HTTP request");
  assert.ok(capturedOnPayload && typeof capturedOnPayload === "object", "Expected onPayload to capture request params");
  return { http: capturedHttp, onPayload: capturedOnPayload as Record<string, unknown> };
}

function isStrictNullableSchema(schema: unknown): boolean {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return false;
  const anyOf = (schema as Record<string, unknown>).anyOf;
  if (!Array.isArray(anyOf)) return false;
  return anyOf.some(
    (branch) => branch && typeof branch === "object" && !Array.isArray(branch) && (branch as Record<string, unknown>).type === "null",
  );
}

describe("strict JSON-schema tool sampling", () => {
  it("tags every registry tool across s1/s2/s3 surfaces with constrainedSampling strict:prefer", () => {
    const allToolNames = [
      "read", "ls", "find", "grep", "write", "edit", "bash", "bash_session",
      "fork", "inspect_artifact", "read_card", "search_history", "emit_digest", "emit_compact",
    ];
    const allRoles: BranchRole[] = ["main", "work", "distill", "compact", "recall", "audit"];
    const surfaces: ShellSurface[] = ["s1", "s2", "s3"];

    for (const shellSurface of surfaces) {
      const registry = createToolRegistry({
        shellSurface,
        enableScratch: true,
        workWorkspaceMode: "git_worktree",
        foregroundWriteMode: "auto_fold",
      });

      for (const name of allToolNames) {
        const def = registry.getDefinition(name);
        assert.ok(def, `Missing definition for ${name} on ${shellSurface}`);
        assert.deepEqual(
          def.tool.constrainedSampling,
          { type: "json_schema", strict: "prefer" },
          `${name} on ${shellSurface} must default to strict:prefer`,
        );
      }

      for (const role of allRoles) {
        for (const workspaceMode of ["virtual_overlay", "git_worktree"] as const) {
          const tools = registry.getToolsForBranch({
            role,
            capabilities: fullCapabilities,
            workspaceMode,
            forkMode: "model_assisted",
            depth: 0,
          });
          for (const tool of tools) {
            assert.deepEqual(
              tool.constrainedSampling,
              { type: "json_schema", strict: "prefer" },
              `Projected tool ${tool.name} (${role}/${workspaceMode}/${shellSurface}) must carry strict:prefer`,
            );
          }
        }
      }
    }

    // Explicit constrainedSampling on defineTool is preserved (including explicit false opt-out).
    const explicitRequire = defineTool(
      {
        name: "custom_require",
        description: "explicit require",
        parameters: parameters({ a: { type: "string" } }, ["a"]),
        constrainedSampling: { type: "json_schema", strict: "require" },
      },
      true,
      () => ({ text: "ok", isError: false }),
    );
    assert.deepEqual(explicitRequire.tool.constrainedSampling, { type: "json_schema", strict: "require" });

    const explicitDisabled = defineTool(
      {
        name: "custom_disabled",
        description: "explicit false",
        parameters: parameters({ a: { type: "string" } }, ["a"]),
        constrainedSampling: false,
      },
      true,
      () => ({ text: "ok", isError: false }),
    );
    assert.equal(explicitDisabled.tool.constrainedSampling, false);
  });

  it("validates and preserves supportsStrictMode in config.json and maps it to model.compat", () => {
    const homeDir = makeTempDir("ithaca-cfg-home-");
    const ws = makeTempDir("ithaca-cfg-ws-");
    const paths = resolveIthacaPaths({ workspaceRoot: ws, homeOverride: homeDir });
    ensureIthacaHome(paths);

    writeFileSync(
      paths.configPath,
      JSON.stringify({
        providers: {
          magpie: {
            api: "openai-responses",
            baseUrl: "http://127.0.0.1:3425/v1",
            allowKeyless: true,
            models: [
              "chatgpt-api/gpt-6.3-astra",
              { id: "chatgpt-api/no-strict", supportsStrictMode: false },
            ],
          },
          deepseek: {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:3426/v1",
            allowKeyless: true,
            models: [
              "deepseek-chat",
              { id: "deepseek-strict", supportsStrictMode: true },
            ],
          },
          claudeproxy: {
            api: "anthropic-messages",
            baseUrl: "http://127.0.0.1:3427",
            allowKeyless: true,
            models: ["claude-sonnet-4-5"],
          },
          geminiproxy: {
            api: "google-generative-ai",
            baseUrl: "http://127.0.0.1:3428",
            allowKeyless: true,
            models: ["gemini-2.5-pro"],
          },
        },
      }),
      "utf8",
    );

    const loaded = loadIthacaConfig({ paths, env: {} });
    assert.deepEqual(loaded.providers.magpie?.models?.[1], {
      id: "chatgpt-api/no-strict",
      supportsStrictMode: false,
    });
    assert.deepEqual(loaded.providers.deepseek?.models?.[1], {
      id: "deepseek-strict",
      supportsStrictMode: true,
    });

    const models = buildConfiguredModels({
      credentials: new FileCredentialStore(paths.authPath),
      providers: loaded.providers,
    });
    assert.deepEqual(models.getModel("magpie", "chatgpt-api/gpt-6.3-astra")?.compat, { supportsStrictMode: true });
    assert.deepEqual(models.getModel("magpie", "chatgpt-api/no-strict")?.compat, { supportsStrictMode: false });
    assert.equal(models.getModel("deepseek", "deepseek-chat")?.compat, undefined);
    assert.deepEqual(models.getModel("deepseek", "deepseek-strict")?.compat, { supportsStrictMode: true });
    assert.equal(models.getModel("claudeproxy", "claude-sonnet-4-5")?.compat, undefined);
    assert.equal(models.getModel("geminiproxy", "gemini-2.5-pro")?.compat, undefined);

    // Non-boolean supportsStrictMode must fail config validation cleanly.
    for (const invalid of ["true", 1, null, {}]) {
      writeFileSync(
        paths.configPath,
        JSON.stringify({
          providers: {
            magpie: {
              api: "openai-responses",
              baseUrl: "http://127.0.0.1:3425/v1",
              models: [{ id: "bad-model", supportsStrictMode: invalid }],
            },
          },
        }),
        "utf8",
      );
      assert.throws(() => loadIthacaConfig({ paths, env: {} }), /supportsStrictMode.*boolean/);
    }
  });

  it("sends strict:true and nullable optional schemas on openai-responses while keeping openai-completions non-strict by default", async () => {
    const homeDir = makeTempDir("ithaca-driver-home-");
    const models = buildConfiguredModels({
      credentials: new FileCredentialStore(join(homeDir, "auth.json")),
      providers: {
        magpie: {
          api: "openai-responses",
          baseUrl: "http://127.0.0.1:3425/v1",
          allowKeyless: true,
          models: [
            { id: "chatgpt-api/gpt-6.3-astra", reasoning: true },
            { id: "chatgpt-api/gpt-non-strict", reasoning: true, supportsStrictMode: false },
          ],
        },
        customchat: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:3426/v1",
          allowKeyless: true,
          models: [
            "deepseek-chat",
            { id: "strict-chat", supportsStrictMode: true },
          ],
        },
      },
    });
    const driver = new PiAiModelDriver(models, undefined, []);

    const s3Registry = createToolRegistry({
      shellSurface: "s3",
      enableScratch: true,
      workWorkspaceMode: "git_worktree",
      foregroundWriteMode: "auto_fold",
    });
    const s3Tools = s3Registry.getToolsForBranch({
      role: "work",
      capabilities: fullCapabilities,
      workspaceMode: "git_worktree",
      forkMode: "model_assisted",
      depth: 0,
    });
    assert.deepEqual(
      s3Tools.map((t) => t.name),
      ["read", "write", "edit", "bash", "bash_session", "fork"],
    );

    // 1. Default custom openai-responses provider (magpie): strict: true + nullable optional properties
    const responsesDefault = await captureOutgoingRequest(
      driver,
      { provider: "magpie", modelId: "chatgpt-api/gpt-6.3-astra" },
      s3Tools,
      "responses",
    );
    assert.match(responsesDefault.http.url, /\/responses$/);
    assert.deepEqual(responsesDefault.http.body.tools, responsesDefault.onPayload.tools);

    const expectedFields: Record<string, { required: string[]; optional: string[] }> = {
      read: { required: ["path"], optional: ["offset", "limit", "byteOffset"] },
      write: { required: ["path", "content"], optional: [] },
      edit: { required: ["path", "oldText", "newText"], optional: [] },
      bash: { required: ["command"], optional: ["yieldMs", "stdinMode", "timeoutMs", "workspace"] },
      bash_session: { required: ["sessionId"], optional: ["yieldMs", "stdin", "closeStdin", "signal", "timeoutMs"] },
      fork: { required: ["goal"], optional: ["scopePaths", "deliverPaths", "context", "mode"] },
    };

    const wireTools = responsesDefault.http.body.tools as Array<Record<string, unknown>>;
    assert.equal(wireTools.length, 6);
    for (const wireTool of wireTools) {
      const name = String(wireTool.name);
      const spec = expectedFields[name];
      assert.ok(spec, `Unexpected tool in payload: ${name}`);
      assert.equal(wireTool.strict, true, `${name} must send strict: true on openai-responses`);
      const params = wireTool.parameters as {
        properties: Record<string, unknown>;
        required: string[];
        additionalProperties: boolean;
      };
      assert.equal(params.additionalProperties, false);
      assert.deepEqual(
        [...params.required].sort(),
        [...spec.required, ...spec.optional].sort(),
        `${name} strict schema must list all properties in required`,
      );
      for (const reqKey of spec.required) {
        assert.equal(
          isStrictNullableSchema(params.properties[reqKey]),
          false,
          `${name}.${reqKey} is required and must not be wrapped with null`,
        );
      }
      for (const optKey of spec.optional) {
        assert.equal(
          isStrictNullableSchema(params.properties[optKey]),
          true,
          `${name}.${optKey} is optional and must be wrapped in { anyOf: [..., { type: "null" }] }`,
        );
      }
    }

    // Also verify s1 bash (all properties optional) wraps every field with null on openai-responses.
    const s1Bash = createToolRegistry({ shellSurface: "s1", enableScratch: true }).getDefinition("bash")!.tool;
    const s1Resp = await captureOutgoingRequest(
      driver,
      { provider: "magpie", modelId: "chatgpt-api/gpt-6.3-astra" },
      [s1Bash],
      "responses",
    );
    const s1WireBash = (s1Resp.http.body.tools as Array<Record<string, unknown>>)[0]!;
    assert.equal(s1WireBash.strict, true);
    const s1BashParams = s1WireBash.parameters as { properties: Record<string, unknown>; required: string[] };
    for (const key of ["command", "sessionId", "yieldMs", "stdin", "closeStdin", "stdinMode", "signal", "timeoutMs", "workspace"]) {
      assert.ok(s1BashParams.required.includes(key));
      assert.equal(isStrictNullableSchema(s1BashParams.properties[key]), true, `s1 bash.${key} must be nullable`);
    }

    // 2. Explicit supportsStrictMode: false on openai-responses disables strict mode.
    const responsesDisabled = await captureOutgoingRequest(
      driver,
      { provider: "magpie", modelId: "chatgpt-api/gpt-non-strict" },
      s3Tools,
      "responses",
    );
    assert.match(responsesDisabled.http.url, /\/responses$/);
    for (const wireTool of responsesDisabled.http.body.tools as Array<Record<string, unknown>>) {
      const name = String(wireTool.name);
      const spec = expectedFields[name]!;
      assert.notEqual(wireTool.strict, true, `${name} must not enable strict when supportsStrictMode: false`);
      const params = wireTool.parameters as { properties: Record<string, unknown>; required: string[] };
      assert.deepEqual([...params.required].sort(), [...spec.required].sort());
      for (const optKey of spec.optional) {
        assert.equal(isStrictNullableSchema(params.properties[optKey]), false);
      }
    }

    // 3. Default custom openai-completions leaves strict disabled.
    const completionsDefault = await captureOutgoingRequest(
      driver,
      { provider: "customchat", modelId: "deepseek-chat" },
      s3Tools,
      "completions",
    );
    assert.match(completionsDefault.http.url, /\/chat\/completions$/);
    for (const wireTool of completionsDefault.http.body.tools as Array<{ function: Record<string, unknown> }>) {
      const fn = wireTool.function;
      const name = String(fn.name);
      const spec = expectedFields[name]!;
      assert.equal(fn.strict, undefined, `${name} must omit strict on default openai-completions`);
      const params = fn.parameters as { properties: Record<string, unknown>; required: string[] };
      assert.deepEqual([...params.required].sort(), [...spec.required].sort());
      for (const optKey of spec.optional) {
        assert.equal(isStrictNullableSchema(params.properties[optKey]), false);
      }
    }

    // 4. Custom openai-completions with explicit supportsStrictMode: true enables strict mode.
    const completionsStrict = await captureOutgoingRequest(
      driver,
      { provider: "customchat", modelId: "strict-chat" },
      s3Tools,
      "completions",
    );
    assert.match(completionsStrict.http.url, /\/chat\/completions$/);
    for (const wireTool of completionsStrict.http.body.tools as Array<{ function: Record<string, unknown> }>) {
      const fn = wireTool.function;
      const name = String(fn.name);
      const spec = expectedFields[name]!;
      assert.equal(fn.strict, true, `${name} must enable strict when supportsStrictMode: true on openai-completions`);
      const params = fn.parameters as { properties: Record<string, unknown>; required: string[] };
      assert.deepEqual([...params.required].sort(), [...spec.required, ...spec.optional].sort());
      for (const optKey of spec.optional) {
        assert.equal(isStrictNullableSchema(params.properties[optKey]), true);
      }
    }
  });

  it("stripNullOptionalArgs is pure, recursive, non-mutating, and preserves nullable, required, and unknown null fields", () => {
    const schema = {
      type: "object",
      required: ["reqStr"],
      properties: {
        reqStr: { type: "string" },
        optNum: { type: "integer" },
        nullableType: { type: "null" },
        nullableArrayType: { type: ["string", "null"] },
        nullableConst: { const: null },
        nullableEnum: { enum: ["a", null] },
        nullableAnyOf: { anyOf: [{ type: "string" }, { type: "null" }] },
        nested: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string" },
            note: { type: "string" },
            parentId: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
        },
        items: {
          type: "array",
          items: {
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string" },
              tag: { type: "string" },
              supersedes: { anyOf: [{ type: "string" }, { type: "null" }] },
            },
          },
        },
      },
    };

    const input = Object.freeze({
      reqStr: null,
      optNum: null,
      nullableType: null,
      nullableArrayType: null,
      nullableConst: null,
      nullableEnum: null,
      nullableAnyOf: null,
      extraUnknown: null,
      nested: Object.freeze({ id: "n1", note: null, parentId: null }),
      items: Object.freeze([
        Object.freeze({ name: "first", tag: null, supersedes: null }),
      ]),
    });

    const cleaned = stripNullOptionalArgs(schema, input);
    assert.notEqual(cleaned, input);
    assert.deepEqual(cleaned, {
      reqStr: null,
      nullableType: null,
      nullableArrayType: null,
      nullableConst: null,
      nullableEnum: null,
      nullableAnyOf: null,
      extraUnknown: null,
      nested: { id: "n1", parentId: null },
      items: [{ name: "first", supersedes: null }],
    });
    // Original frozen input remains completely untouched.
    assert.equal(input.optNum, null);
    assert.equal(input.nested.note, null);
    assert.equal(input.items[0]!.tag, null);
  });

  it("defineTool.execute accepts strict-mode null optional fields, preserves explicit nullables, and rejects required nulls and coercions", async () => {
    const registry = createToolRegistry({
      shellSurface: "s1",
      enableScratch: true,
      workWorkspaceMode: "git_worktree",
      foregroundWriteMode: "auto_fold",
    });
    const ctx = makeRuntimeContext("direct");
    writeFileSync(join(ctx.workspace.rootDir, "a.txt"), "hello strict\n", "utf8");

    // 1. bash accepts strict-mode null optional fields and executes cleanly.
    const bash = registry.getDefinition("bash")!;
    const bashRes = await bash.execute(
      {
        command: "echo ok",
        sessionId: null,
        yieldMs: null,
        stdin: null,
        closeStdin: null,
        stdinMode: null,
        signal: null,
        timeoutMs: null,
      },
      ctx,
    );
    assert.equal(bashRes.isError, false, bashRes.text);
    assert.equal(bashRes.text.trim(), "ok");

    // 2. read accepts strict-mode null optional fields.
    const read = registry.getDefinition("read")!;
    const readRes = await read.execute(
      { path: "a.txt", offset: null, limit: null, byteOffset: null },
      ctx,
    );
    assert.equal(readRes.isError, false, readRes.text);
    assert.equal(readRes.text, "hello strict\n");

    // 3. fork accepts strict-mode null optional fields and strips them before dispatching.
    const fork = registry.getDefinition("fork")!;
    let receivedForkArgs: unknown;
    ctx.onForkRequest = async (args) => {
      receivedForkArgs = args;
      return { branchId: "br_child", status: "completed", summary: "done" };
    };
    const forkRes = await fork.execute(
      { goal: "check", scopePaths: null, deliverPaths: null, context: null, mode: null },
      ctx,
    );
    assert.equal(forkRes.isError, false, forkRes.text);
    assert.deepEqual(receivedForkArgs, { goal: "check" });

    // 4. emit_digest preserves explicit nullable properties (supersedesCardId: null) while stripping non-nullable optional nulls.
    const emitDigest = registry.getDefinition("emit_digest")!;
    const digestRes = await emitDigest.execute(
      {
        conclusion: "verified",
        evidenceRefs: ["ev_1"],
        openRisks: null,
        proposedCards: [
          {
            scope: "project",
            audienceId: "private",
            title: "Strict mode card",
            body: "Keep nullable fields intact.",
            pinned: null,
            supersedesCardId: null,
            lineageId: null,
            tags: null,
            derivedFrom: null,
            validUnder: null,
          },
        ],
      },
      ctx,
    );
    assert.equal(digestRes.isError, false, digestRes.text);
    const parsedDigest = JSON.parse(digestRes.text) as {
      conclusion: string;
      evidenceRefs: string[];
      openRisks?: unknown;
      proposedCards: Array<Record<string, unknown>>;
    };
    assert.equal("openRisks" in parsedDigest, false);
    assert.equal(parsedDigest.proposedCards[0]!.supersedesCardId, null);
    assert.equal(parsedDigest.proposedCards[0]!.lineageId, null);
    assert.equal("pinned" in parsedDigest.proposedCards[0]!, false);
    assert.equal("tags" in parsedDigest.proposedCards[0]!, false);

    // 5. Rejects null on required properties (fails closed despite pi-schema null->"null" coercion).
    const readNullPath = await read.execute({ path: null } as unknown as JsonObject, ctx);
    assert.equal(readNullPath.isError, true);

    const forkNullGoal = await fork.execute({ goal: null } as unknown as JsonObject, ctx);
    assert.equal(forkNullGoal.isError, true);

    const bashSession = registry.getDefinition("bash_session")!;
    const sessionNullId = await bashSession.execute({ sessionId: null } as unknown as JsonObject, ctx);
    assert.equal(sessionNullId.isError, true);

    // 6. Rejects unknown additional property set to null.
    const readUnknownNull = await read.execute({ path: "a.txt", extraUnknown: null }, ctx);
    assert.equal(readUnknownNull.isError, true);

    // 7. Still rejects pi-schema type coercions (string-to-number, scalar-to-array).
    const bashCoercedYield = await bash.execute(
      { command: "echo ok", yieldMs: "500" } as unknown as JsonObject,
      ctx,
    );
    assert.equal(bashCoercedYield.isError, true);
    assert.match(bashCoercedYield.text, /Invalid argument types for bash/);

    const forkCoercedScope = await fork.execute(
      { goal: "g", scopePaths: "src" } as unknown as JsonObject,
      ctx,
    );
    assert.equal(forkCoercedScope.isError, true);
    assert.match(forkCoercedScope.text, /Invalid argument types for fork/);
  });

  it("maps supportsStrictMode to compat.supportsStrictTools on anthropic-messages custom providers", async () => {
    const { buildConfiguredModels, FileCredentialStore } = await import("../src/config/index.ts");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "ithaca-anthropic-strict-"));
    try {
      const models = buildConfiguredModels({
        credentials: new FileCredentialStore(join(dir, "auth.json")),
        providers: {
          customAnthropic: {
            api: "anthropic-messages",
            baseUrl: "http://127.0.0.1:9",
            allowKeyless: true,
            models: [
              { id: "claude-default" },
              { id: "claude-strict", supportsStrictMode: true },
            ],
          },
        },
      });
      const defModel = models.getModel("customAnthropic", "claude-default") as { compat?: Record<string, unknown> };
      const strictModel = models.getModel("customAnthropic", "claude-strict") as { compat?: Record<string, unknown> };
      assert.equal(defModel.compat, undefined);
      assert.deepEqual(strictModel.compat, { supportsStrictTools: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
