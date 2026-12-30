import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
// paths.ts only (not config/index.ts) keeps this module light for desktop/scripts and tests.
import { expandTilde, resolveIthacaPaths } from "../config/paths.ts";

export type ElectronSource = "env" | "local" | "path" | "app";

export interface ElectronCandidate {
  path: string;
  source: ElectronSource;
}

export interface ElectronResolveOptions {
  desktopDir: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  readText?: (path: string) => string | null;
}

export const ELECTRON_INSTALL_HINT = [
  "Ithaca could not find an Electron runtime. Any one of these works:",
  "  • export ITHACA_ELECTRON_PATH=/path/to/electron",
  "  • pnpm --dir desktop run download-electron   (fetches desktop/node_modules/electron/dist)",
  "  • install Electron system-wide, e.g. `pacman -S electron`, `brew install --cask electron`, or `npm i -g electron`",
].join("\n");

function isFile(path: string) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function readOptional(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Ordered Electron runtime candidates: env override → local download → PATH → macOS app bundle. */
export function electronCandidates(options: ElectronResolveOptions): ElectronCandidate[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const readText = options.readText ?? readOptional;
  const out: ElectronCandidate[] = [];
  if (env.ITHACA_ELECTRON_PATH?.trim()) out.push({ path: env.ITHACA_ELECTRON_PATH.trim(), source: "env" });
  const pkg = join(options.desktopDir, "node_modules", "electron");
  // electron/install.js records the platform-specific executable path in path.txt.
  const recorded = readText(join(pkg, "path.txt"))?.trim();
  if (recorded) out.push({ path: join(pkg, "dist", recorded), source: "local" });
  const local = platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : platform === "win32" ? "electron.exe" : "electron";
  out.push({ path: join(pkg, "dist", local), source: "local" });
  const names = platform === "win32" ? ["electron.exe"] : ["electron"];
  const delimiter = platform === "win32" ? ";" : ":";
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    // node_modules/.bin/electron is the npm shim that needs the very download we skipped.
    if (!dir || /node_modules[\\/]\.bin/.test(dir)) continue;
    for (const name of names) out.push({ path: join(dir, name), source: "path" });
  }
  if (platform === "darwin") out.push({ path: "/Applications/Electron.app/Contents/MacOS/Electron", source: "app" });
  return out;
}

export function resolveElectronBinary(options: ElectronResolveOptions): ElectronCandidate | null {
  const exists = options.exists ?? isFile;
  return electronCandidates(options).find(candidate => exists(candidate.path)) ?? null;
}

/**
 * Environment for the Electron GUI child. Hosts such as VS Code or T3 Code export
 * ELECTRON_RUN_AS_NODE=1, which would make the binary behave as plain Node.
 */
export function electronChildEnv(env: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, ...extra };
  delete out.ELECTRON_RUN_AS_NODE;
  return out;
}

export interface DesktopLaunch {
  desktopDir: string;
  homeDir: string;
  demo?: boolean;
  workspace?: string;
}

export function desktopArgv(launch: DesktopLaunch): string[] {
  const argv = [launch.desktopDir, "--class=ithaca", "--home=" + launch.homeDir];
  if (launch.demo) argv.push("--demo");
  if (launch.workspace) argv.push("--workspace=" + launch.workspace);
  return argv;
}

/** Missing build outputs the desktop shell needs, relative to the repository root. */
export function missingDesktopBuilds(repoRoot: string, exists: (path: string) => boolean = existsSync) {
  const missing: Array<"ui" | "desktop"> = [];
  if (!exists(join(repoRoot, "ui", "dist", "index.html"))) missing.push("ui");
  if (!exists(join(repoRoot, "desktop", "dist", "main.cjs")) || !exists(join(repoRoot, "desktop", "dist", "preload.cjs"))) {
    missing.push("desktop");
  }
  return missing;
}

function ensureBuilt(repoRoot: string) {
  const missing = missingDesktopBuilds(repoRoot);
  if (!missing.length) return;
  const hint = "Build the desktop shell first: pnpm run ui:build && pnpm run desktop:build";
  if (!existsSync(join(repoRoot, "pnpm-workspace.yaml"))) throw new Error(hint);
  for (const part of missing) {
    console.error(`Building ${part} (first launch)…`);
    const result = spawnSync("pnpm", ["run", part + ":build"], {
      cwd: repoRoot, stdio: "inherit", shell: process.platform === "win32", env: electronChildEnv(process.env),
    });
    if (result.status !== 0) throw new Error(hint);
  }
}

export async function runAppCommand(args: string[]) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { home: { type: "string" }, demo: { type: "boolean" }, wait: { type: "boolean" } },
  });
  if (positionals.length > 1) throw new Error("Usage: ithaca app [workspaceDir] [--demo] [--home <dir>]");
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  const desktopDir = join(repoRoot, "desktop");
  let workspace: string | undefined;
  if (positionals[0]) {
    workspace = realpathSync(resolve(expandTilde(positionals[0])));
    if (!statSync(workspace).isDirectory()) throw new Error("Not a directory: " + workspace);
  }
  ensureBuilt(repoRoot);
  const electron = resolveElectronBinary({ desktopDir });
  if (!electron) {
    console.error(ELECTRON_INSTALL_HINT);
    process.exitCode = 1;
    return;
  }
  const homeDir = resolveIthacaPaths({ homeOverride: values.home, workspaceRoot: process.cwd() }).homeDir;
  const env = electronChildEnv(process.env, {
    ITHACA_NODE: process.execPath, ITHACA_CLI_ENTRY: join(repoRoot, "src", "cli", "main.ts"),
  });
  const child = spawn(electron.path, desktopArgv({ desktopDir, homeDir, demo: values.demo, workspace }), {
    env, detached: !values.wait, stdio: values.wait ? "inherit" : "ignore",
  });
  await once(child, "spawn");
  if (values.wait) {
    const [code] = await once(child, "exit") as [number | null];
    process.exitCode = code ?? 0;
    return;
  }
  child.unref();
}
