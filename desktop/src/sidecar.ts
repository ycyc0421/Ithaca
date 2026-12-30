import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export interface DaemonInfo {
  pid: number;
  port: number;
  token: string;
  dbPath?: string;
}

export interface DeskSummary {
  id: string;
  title: string;
  audienceKind: "private" | "group" | "shared_screen";
  workspaceRoot: string | null;
  updatedAt: number;
  openProposalCount?: number;
}

export function readDaemonInfo(homeDir: string): DaemonInfo | null {
  try {
    const info = JSON.parse(readFileSync(join(homeDir, "run", "daemon.json"), "utf8"));
    if (info.host === "127.0.0.1" && Number.isInteger(info.port) && info.port > 0 && info.port <= 65535 &&
        Number.isInteger(info.pid) && info.pid > 0 && typeof info.token === "string" && info.token) {
      return { pid: info.pid, port: info.port, token: info.token, dbPath: info.dbPath };
    }
  } catch {
    // Missing or malformed discovery record.
  }
  return null;
}

/** The discovery record only counts when its daemon answers an authenticated `/api/health` with the same pid. */
export async function healthyDaemon(homeDir: string, expectedDbPath?: string): Promise<DaemonInfo | null> {
  const info = readDaemonInfo(homeDir);
  if (!info) return null;
  try {
    process.kill(info.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return null;
  }
  if (expectedDbPath && (typeof info.dbPath !== "string" || resolve(info.dbPath) !== resolve(expectedDbPath))) {
    throw new Error("A daemon for a different database owns this home. Stop it or use a different --home.");
  }
  try {
    const response = await fetch(`http://127.0.0.1:${info.port}/api/health`, {
      headers: { Authorization: "Bearer " + info.token }, signal: AbortSignal.timeout(1000), redirect: "error",
    });
    const health = await response.json() as { ok?: boolean; pid?: number };
    return response.ok && health.ok && health.pid === info.pid ? info : null;
  } catch {
    return null;
  }
}

/** Extracts the HttpOnly session value from `/auth/bootstrap`'s Set-Cookie header. */
export function sessionCookie(setCookie: string | null): string | null {
  return /(?:^|[,;]\s*)ithaca_session=([0-9a-f]{16,})/.exec(setCookie ?? "")?.[1] ?? null;
}

export interface SidecarCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/**
 * How to run `ithaca serve`: a packaged build ships a `bun build --compile`
 * sidecar plus the staged web UI in resources/; a dev checkout runs the CLI
 * entry with the Node/Bun binary that launched `ithaca app`.
 */
export function sidecarCommand(o: {
  packaged: boolean; resourcesPath: string; appPath: string; platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv; homeDir: string; demo: boolean;
}): SidecarCommand {
  const serve = ["serve", "--home", o.homeDir, ...(o.demo ? ["--demo"] : [])];
  const env: NodeJS.ProcessEnv = { ...o.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // `ithaca app` names its CLI entry explicitly. That wins over app.isPackaged, which distro
  // wrappers (e.g. Arch's ELECTRON_FORCE_IS_PACKAGED=true) report as true for a dev checkout.
  if (o.packaged && !o.env.ITHACA_CLI_ENTRY) {
    env.ITHACA_UI_DIST = join(o.resourcesPath, "ui");
    return { command: join(o.resourcesPath, "sidecar", o.platform === "win32" ? "ithaca.exe" : "ithaca"), args: serve, env };
  }
  const entry = o.env.ITHACA_CLI_ENTRY || join(o.appPath, "..", "src", "cli", "main.ts");
  return { command: o.env.ITHACA_NODE || "node", args: [entry, ...serve], env };
}

export class Sidecar {
  readonly homeDir: string;
  info: DaemonInfo | null = null;
  /** True only when this app spawned the daemon; an external `ithaca serve` is never stopped. */
  owned = false;
  onUnexpectedExit: (() => void) | null = null;
  private child: ChildProcess | null = null;
  private starting: Promise<DaemonInfo> | null = null;
  private stopping = false;
  private readonly command: () => SidecarCommand;
  private readonly dbPath?: string;

  constructor(homeDir: string, command: () => SidecarCommand, dbPath?: string) {
    this.homeDir = homeDir;
    this.command = command;
    this.dbPath = dbPath;
  }

  get origin() {
    return this.info ? `http://127.0.0.1:${this.info.port}` : "";
  }

  async start(timeoutMs = 20_000): Promise<DaemonInfo> {
    if (this.starting) return this.starting;
    if (this.owned && this.info) return this.info;
    this.owned = false;
    this.stopping = false;
    this.info = null;
    this.starting = this.connect(timeoutMs);
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async connect(timeoutMs: number): Promise<DaemonInfo> {
    const existing = await healthyDaemon(this.homeDir, this.dbPath);
    if (this.stopping) throw new Error("Sidecar startup cancelled");
    if (existing) return (this.info = existing);
    const { command, args, env } = this.command();
    const child = spawn(command, args, { env, stdio: ["ignore", "inherit", "pipe"], windowsHide: true });
    this.child = child;
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      process.stderr.write(chunk);
      stderr = (stderr + chunk).slice(-2000);
    });
    child.once("exit", () => {
      if (this.child !== child) return;
      this.child = null;
      if (!this.owned) return;
      this.owned = false;
      this.info = null;
      if (!this.stopping) this.onUnexpectedExit?.();
    });
    try {
      await once(child, "spawn");
      const deadline = Date.now() + timeoutMs;
      while (!this.stopping && Date.now() < deadline) {
        await delay(Math.min(120, deadline - Date.now()));
        if (this.stopping) break;
        const info = await healthyDaemon(this.homeDir, this.dbPath);
        if (this.stopping) break;
        if (info && info.pid !== child.pid) {
          // Keep the other launcher's daemon and reap our losing process.
          await this.terminateChild(1000);
          if (this.stopping) break;
          return (this.info = info);
        }
        if (this.child !== child) break;
        if (info) {
          this.owned = true;
          return (this.info = info);
        }
      }
      if (this.stopping) throw new Error("Sidecar startup cancelled");
      throw new Error("ithaca serve did not become healthy" + (stderr.trim() ? ":\n" + stderr.trim() : ""));
    } finally {
      if (!this.owned) await this.terminateChild(1000);
    }
  }

  async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.info) throw new Error("Daemon not started");
    const response = await fetch(this.origin + path, {
      method, redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: "Bearer " + this.info.token, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json() as T & { error?: { message?: string } };
    if (!response.ok) throw new Error(data.error?.message ?? `HTTP ${response.status}`);
    return data;
  }

  /** Trades the daemon token for the session cookie value, so no token ever reaches a window URL or history. */
  async session(): Promise<string> {
    if (!this.info) throw new Error("Daemon not started");
    const url = new URL("/auth/bootstrap", this.origin);
    url.searchParams.set("token", this.info.token);
    url.searchParams.set("next", "/");
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    const value = sessionCookie(response.headers.get("set-cookie"));
    if (!value) throw new Error("Daemon did not issue a session");
    return value;
  }

  /** The Desk for a folder (created on first use), or the default Study when no folder is given. */
  async resolveDesk(workspace?: string | null): Promise<string> {
    if (workspace) {
      const { desk } = await this.api<{ desk: DeskSummary }>("POST", "/api/desks", {
        workspaceRoot: workspace, reuseExistingForWorkspace: true,
      });
      return desk.id;
    }
    return (await this.api<{ defaultDeskId: string }>("GET", "/api/bootstrap")).defaultDeskId;
  }

  async desks(): Promise<DeskSummary[]> {
    return (await this.api<{ desks: DeskSummary[] }>("GET", "/api/desks")).desks;
  }

  async stop(timeoutMs = 4000): Promise<void> {
    this.stopping = true;
    this.owned = false;
    this.info = null;
    await this.terminateChild(timeoutMs);
    await this.starting?.catch(() => undefined);
  }

  private async terminateChild(timeoutMs: number): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }
}
