import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { resolveModelSetup } from "../cli/model-setup.ts";
import {
  ensureIthacaHome, FileCredentialStore, loadIthacaConfig, plainModelInfo, resolveIthacaPaths,
} from "../config/index.ts";
import type { ModelDriver } from "../contracts/interfaces.ts";
import type { ModelRef } from "../contracts/types.ts";
import type { HarnessHooks } from "../harness/index.ts";
import { openSqliteStore } from "../store/index.ts";
import { DeskService } from "./desks.ts";
import { claimDiscovery, type DaemonInfo } from "./discovery.ts";
import { httpHandler } from "./http.ts";

export interface DaemonOptions {
  homeDir?: string;
  port?: number;
  demo?: boolean;
  uiDistDir?: string;
  model?: ModelDriver;
  hooks?: HarnessHooks;
}

function listen(server: Server, port: number) {
  return new Promise<number>((resolve, reject) => {
    function onError(error: Error) {
      server.off("listening", onListening);
      reject(error);
    }
    function onListening() {
      server.off("error", onError);
      const address = server.address();
      if (!address || typeof address === "string") reject(new Error("Missing daemon address"));
      else resolve(address.port);
    }
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

export async function startDaemon(options: DaemonOptions = {}) {
  const paths = resolveIthacaPaths({ homeOverride: options.homeDir, demo: options.demo });
  ensureIthacaHome(paths);
  const global = loadIthacaConfig({ paths, globalOnly: true });
  const setup = options.model && !options.demo ? null : await resolveModelSetup({ demo: !!options.demo, daemon: true },
    global, new FileCredentialStore(paths.authPath));
  const model = options.model ?? setup?.driver;
  if (!model) throw new Error("No live model credentials configured. Pass --demo to run offline.");
  const server = createServer();
  let port: number;
  try {
    port = await listen(server, options.port ?? 4280);
  } catch (error) {
    if (options.port !== undefined || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    port = await listen(server, 0);
  }

  const info: DaemonInfo = {
    host: "127.0.0.1", port, pid: process.pid, token: randomBytes(32).toString("hex"),
    dbPath: paths.dbPath, startedAt: Date.now(),
  };
  let release: (() => void) | undefined;
  let store;
  try {
    release = claimDiscovery(paths.homeDir, info);
    store = openSqliteStore(paths.dbPath, { blobDir: paths.blobDir, durability: global.identityConfigBase.durability });
    const persisted = store.getIdentity("id_self")?.config.defaultModel;
    const available = setup?.availableModels;
    // Without a config.json model, reopen on the model last chosen in the GUI if it is still configured.
    const remembered = !options.demo && !global.explicitModel && persisted &&
      available?.some(m => m.provider === persisted.provider && m.modelId === persisted.modelId) ? persisted : undefined;
    const defaultModel = remembered ?? setup?.defaultModel ?? persisted ??
      global.explicitModel ?? { provider: "custom", modelId: "injected" };
    const describe = (ref: ModelRef) => model.describeModel?.(ref) ?? plainModelInfo(ref);
    const service = new DeskService({
      store, global, model, hooks: options.hooks, demo: !!options.demo,
      defaultModel: { provider: defaultModel.provider, modelId: defaultModel.modelId },
      availableModels: available ?? [describe(defaultModel)],
    });
    // ITHACA_UI_DIST lets a packaged desktop app point its compiled sidecar at the staged web UI.
    const dist = options.uiDistDir ?? process.env.ITHACA_UI_DIST ?? fileURLToPath(new URL("../../ui/dist/", import.meta.url));
    const handler = httpHandler(service, port, info.token, dist);
    server.on("request", handler.handle);
    let closing: Promise<void> | undefined;
    async function shutdown() {
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      handler.stop();
      server.closeAllConnections();
      try {
        await Promise.all([service.stop(), stopped]);
      } finally {
        service.store.close();
        release?.();
      }
    }
    return { info, service, url: "http://127.0.0.1:" + port, close: () => closing ??= shutdown() };
  } catch (error) {
    server.close();
    store?.close();
    release?.();
    throw error;
  }
}
