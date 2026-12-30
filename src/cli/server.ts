import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { expandTilde, resolveIthacaPaths, type IthacaPaths } from "../config/index.ts";
import { startDaemon } from "../server/daemon.ts";
import { healthyDaemon, type DaemonInfo } from "../server/discovery.ts";
import { prewarmLoginPath } from "../server/login-path.ts";
import type { DeskSummary } from "../server/views.ts";

async function attach({ homeDir, dbPath }: IthacaPaths, port?: number, demo?: boolean) {
  const current = await healthyDaemon(homeDir, dbPath);
  if (current) return current;
  const args = [fileURLToPath(new URL("./main.ts", import.meta.url)), "serve", "--home", homeDir];
  if (port !== undefined) args.push("--port", String(port));
  if (demo) args.push("--demo");
  const child = spawn(process.execPath, args, { detached: true, stdio: "ignore" });
  await once(child, "spawn");
  child.unref();
  const deadline = Date.now() + 15000;
  do {
    await delay(100);
    const info = await healthyDaemon(homeDir, dbPath);
    if (info) return info;
    if (child.exitCode !== null || child.signalCode !== null) break;
  } while (Date.now() < deadline);
  throw new Error("Daemon failed to start. Run ithaca serve in the foreground to see the error, or pass --demo to run offline.");
}

async function openBrowser(url: string, app: boolean) {
  async function launch(command: string, ...args: string[]) {
    const browser = spawn(command, args, { detached: true, stdio: "ignore" });
    await once(browser, "spawn");
    browser.unref();
  }
  if (app) {
    for (const name of ["chromium", "google-chrome", "brave", "brave-browser", "microsoft-edge"]) {
      try {
        return await launch(name, "--app=" + url);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  if (process.platform === "win32") {
    // Expand the URL after cmd parses metacharacters such as '&' in the query string.
    const browser = spawn("cmd.exe", ["/d", "/v:on", "/c", 'start "" "!ITHACA_WEB_URL!"'], {
      detached: true, stdio: "ignore", windowsVerbatimArguments: true, env: { ...process.env, ITHACA_WEB_URL: url },
    });
    await once(browser, "spawn");
    browser.unref();
    return;
  }
  return launch(process.platform === "darwin" ? "open" : "xdg-open", url);
}

async function webUrl(info: DaemonInfo, desk?: string, workspace?: string) {
  const base = "http://127.0.0.1:" + info.port;
  const root = workspace && realpathSync(expandTilde(workspace));
  const attachWorkspace = root && !desk;
  const response = await fetch(base + (attachWorkspace ? "/api/desks" : "/api/bootstrap"), {
    method: attachWorkspace ? "POST" : "GET", redirect: "error",
    headers: { Authorization: "Bearer " + info.token, "Content-Type": "application/json" },
    body: attachWorkspace ? JSON.stringify({ workspaceRoot: root }) : undefined,
  });
  const data = await response.json() as {
    desk?: DeskSummary; desks?: DeskSummary[]; defaultDeskId?: string; error?: { message: string };
  };
  if (!response.ok) throw new Error(data.error?.message ?? "Could not open desk");
  const selected = data.desks?.find(item => item.id === desk);
  if (desk && !selected) throw new Error("Unknown desk " + desk);
  if (selected && root && selected.workspaceRoot !== root) throw new Error("Desk belongs to a different workspace");
  const id = data.desk?.id ?? desk ?? data.defaultDeskId;
  if (!id) throw new Error("Missing desk ID");
  const url = new URL("/auth/bootstrap", base);
  url.searchParams.set("token", info.token);
  url.searchParams.set("next", "/desk/" + encodeURIComponent(id));
  return url.href;
}

export async function runServerCommand(command: "web" | "serve", args: string[]) {
  const { values } = parseArgs({
    args, options: {
      port: { type: "string" }, home: { type: "string" }, demo: { type: "boolean" },
      desk: { type: "string" }, workspace: { type: "string" },
      app: { type: "boolean" }, "no-open": { type: "boolean" },
    },
  });
  const paths = resolveIthacaPaths({ homeOverride: values.home, demo: values.demo });
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!/^\d+$/.test(values.port!) || port > 65535)) throw new Error("Expected --port 0-65535");
  if (command === "serve") {
    // Runs alongside startup so GUI-launched daemons see the login-shell PATH (≤1.5 s, never throws).
    void prewarmLoginPath();
    const daemon = await startDaemon({ homeDir: paths.homeDir, port, demo: values.demo });
    console.log("Ithaca listening on " + daemon.url);
    const stop = () => {
      void daemon.close().catch(error => {
        console.error(error);
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return;
  }
  const info = await attach(paths, port, values.demo);
  const url = await webUrl(info, values.desk, values.workspace);
  console.log(url);
  if (!values["no-open"]) await openBrowser(url, !!values.app);
}
