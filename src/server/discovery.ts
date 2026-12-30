import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { RequestConflictError } from "../contracts/interfaces.ts";

export interface DaemonInfo {
  pid: number;
  host: "127.0.0.1";
  port: number;
  token: string;
  dbPath: string;
  startedAt: number;
}

export function readDiscovery(homeDir: string): DaemonInfo | null {
  try {
    const info = JSON.parse(readFileSync(join(homeDir, "run", "daemon.json"), "utf8"));
    if (info.host === "127.0.0.1" && Number.isInteger(info.port) && info.port > 0 && info.port <= 65535 &&
        typeof info.dbPath === "string" && info.dbPath &&
        Number.isInteger(info.pid) && info.pid > 0 && typeof info.token === "string" && info.token) return info;
  } catch {
    // Missing or malformed discovery records cannot be used to attach.
  }
  return null;
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function claimDiscovery(homeDir: string, info: DaemonInfo) {
  const path = join(homeDir, "run", "daemon.json");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const conflict = new RequestConflictError("An Ithaca daemon already owns this home");
  if (existsSync(path)) {
    const previous = readDiscovery(homeDir);
    if (previous && alive(previous.pid)) throw conflict;
    // Publish our PID before scanning. Two live cleaners cannot both see an empty set.
    // Unique names let us discard a dead cleaner without unlinking its successor.
    const guard = path + ".stale." + info.pid + "." + info.token.slice(0, 8);
    writeFileSync(guard, "", { mode: 0o600, flag: "wx" });
    try {
      for (const entry of readdirSync(dirname(path))) {
        const match = /^daemon\.json\.stale\.(\d+)\.[a-f0-9]+$/.exec(entry);
        if (!match || entry === basename(guard)) continue;
        if (alive(Number(match[1]))) throw conflict;
        rmSync(join(dirname(path), entry), { force: true });
      }
      rmSync(path + ".stale", { force: true }); // Legacy hard link to the dead owner's record.
      if (readDiscovery(homeDir)?.token === previous?.token) rmSync(path, { force: true });
    } finally {
      rmSync(guard, { force: true });
    }
  }
  // Publish a complete, owner-only record atomically without replacing another writer.
  const temporary = path + "." + info.pid + "." + info.token.slice(0, 8);
  writeFileSync(temporary, JSON.stringify(info) + "\n", { mode: 0o600, flag: "wx" });
  try {
    linkSync(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw conflict;
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
  return () => {
    if (readDiscovery(homeDir)?.token === info.token) rmSync(path, { force: true });
  };
}

export async function healthyDaemon(homeDir: string, expectedDbPath?: string) {
  const info = readDiscovery(homeDir);
  if (!info || !alive(info.pid)) return null;
  if (expectedDbPath && resolve(info.dbPath) !== resolve(expectedDbPath)) {
    throw new RequestConflictError("A daemon for a different database owns this home. Stop it or use a different --home.");
  }
  try {
    const response = await fetch("http://127.0.0.1:" + info.port + "/api/health", {
      headers: { Authorization: "Bearer " + info.token }, signal: AbortSignal.timeout(1000), redirect: "error",
    });
    const health = await response.json() as { ok?: boolean; pid?: number };
    return response.ok && health.ok && health.pid === info.pid ? info : null;
  } catch {
    return null;
  }
}
