import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface IthacaPaths {
  /** Root personal directory, defaulting to ~/.ithaca (or $ITHACA_HOME / --home). */
  homeDir: string;
  /** User-level personal configuration: ~/.ithaca/config.json */
  configPath: string;
  /** Provider credentials file (0600): ~/.ithaca/auth.json */
  authPath: string;
  /** Persistent personal state directory: ~/.ithaca/data */
  dataDir: string;
  /** Active SQLite database path: ~/.ithaca/data/ithaca.sqlite (or demo.sqlite in --demo) */
  dbPath: string;
  /** Content-addressed artifact spill directory: ~/.ithaca/data/blobs */
  blobDir: string;
  /** Current working workspace root */
  workspaceRoot: string;
  /** Optional project-local safe config override: <workspace>/.ithaca/config.json */
  projectConfigPath: string;
}

export function expandTilde(inputPath: string, home = homedir()): string {
  if (inputPath === "~") return home;
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return join(home, inputPath.slice(2));
  }
  return inputPath;
}

export function resolveIthacaPaths(opts: {
  homeOverride?: string;
  /** Global-only callers have no project and use homeDir as the path base. */
  workspaceRoot?: string;
  dbPathOverride?: string;
  demo?: boolean;
  env?: NodeJS.ProcessEnv;
}): IthacaPaths {
  const env = opts.env ?? process.env;
  const userHome = homedir();
  const rawHome = opts.homeOverride ?? env.ITHACA_HOME;
  const homeDir = rawHome ? resolve(expandTilde(rawHome, userHome)) : join(userHome, ".ithaca");
  const dataDir = join(homeDir, "data");
  const dbPath = opts.dbPathOverride
    ? resolve(expandTilde(opts.dbPathOverride, userHome))
    : join(dataDir, opts.demo ? "demo.sqlite" : "ithaca.sqlite");
  const blobDir = join(dataDir, "blobs");
  const workspaceRoot = opts.workspaceRoot === undefined ? homeDir : resolve(expandTilde(opts.workspaceRoot, userHome));

  return {
    homeDir,
    configPath: join(homeDir, "config.json"),
    authPath: join(homeDir, "auth.json"),
    dataDir,
    dbPath,
    blobDir,
    workspaceRoot,
    projectConfigPath: join(workspaceRoot, ".ithaca", "config.json"),
  };
}

export function ensureIthacaHome(paths: IthacaPaths): void {
  mkdirSync(paths.homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.blobDir, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(paths.dbPath), { recursive: true });
}
