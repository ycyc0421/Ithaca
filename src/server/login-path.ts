import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { basename, delimiter as pathDelimiter } from "node:path";

/**
 * GUI-launched daemons (Dock, .desktop launchers, Electron) inherit a minimal
 * PATH such as `/usr/bin:/bin`, so the `bash` tool cannot find `pnpm`, `bun`,
 * `cargo`, `~/.local/bin`, … Probe the user's login shell once and append
 * whatever entries are missing. Never throws, never blocks past the timeout.
 */
export const LOGIN_PATH_START = "__ITHACA_PATH_START__";
export const LOGIN_PATH_END = "__ITHACA_PATH_END__";

export interface LoginPathOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  /** Override the shell binary (tests). Defaults to $SHELL, then /bin/zsh (macOS) or /bin/sh. */
  shell?: string;
}

export interface LoginPathResult {
  skipped?: "disabled" | "platform" | "failed";
  added: string[];
}

/** Extracts the PATH printed between the markers, ignoring any shell banner noise around it. */
export function parseLoginPath(stdout: string): string | null {
  const start = stdout.lastIndexOf(LOGIN_PATH_START + ":");
  if (start < 0) return null;
  const from = start + LOGIN_PATH_START.length + 1;
  const end = stdout.indexOf(":" + LOGIN_PATH_END, from);
  if (end < 0) return null;
  const value = stdout.slice(from, end).trim();
  return value || null;
}

/** Keeps `current` order and precedence; appends only absolute login entries not already present. */
export function mergePathEntries(current: string, login: string, delimiter = pathDelimiter) {
  const entries = current.split(delimiter).filter(Boolean);
  const seen = new Set(entries);
  const added: string[] = [];
  for (const entry of login.split(delimiter)) {
    const clean = entry.trim();
    if (!clean || seen.has(clean) || !(clean.startsWith("/") || /^[A-Za-z]:[\\/]/.test(clean))) continue;
    seen.add(clean);
    added.push(clean);
  }
  return { path: [...entries, ...added].join(delimiter), added };
}

/** Runs `$SHELL -ilc` with a marker-delimited `$PATH` echo. Resolves `null` on any failure or timeout. */
export function probeLoginShellPath(shell: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string | null> {
  return new Promise(resolve => {
    let settled = false;
    let stdout = "";
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      try {
        // Kill the whole group so rc-file background jobs cannot hold the pipe open.
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref();
    try {
      const path = basename(shell) === "fish" ? "(string join : $PATH)" : '"$PATH"';
      const command = `printf '${LOGIN_PATH_START}:%s:${LOGIN_PATH_END}' ${path}`;
      // Login hooks such as direnv must start outside the launcher's workspace.
      const cwd = homedir();
      child = spawn(shell, ["-ilc", command], {
        cwd, env: { ...env, PWD: cwd, ITHACA_SKIP_LOGIN_PATH: "1", TERM: "dumb" },
        stdio: ["ignore", "pipe", "ignore"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch {
      finish(null);
      return;
    }
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 256 * 1024) return finish(null);
      const path = parseLoginPath(stdout);
      if (path !== null) finish(path);
    });
    child.once("error", () => finish(null));
    child.once("close", () => finish(parseLoginPath(stdout)));
    child.unref();
  });
}

export async function prewarmLoginPath(options: LoginPathOptions = {}): Promise<LoginPathResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (env.ITHACA_SKIP_LOGIN_PATH === "1") return { skipped: "disabled", added: [] };
  if (platform !== "darwin" && platform !== "linux") return { skipped: "platform", added: [] };
  const shell = options.shell ?? (env.SHELL?.startsWith("/") ? env.SHELL : platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  const login = await probeLoginShellPath(shell, env, options.timeoutMs ?? 1500).catch(() => null);
  if (!login) return { skipped: "failed", added: [] };
  const merged = mergePathEntries(env.PATH ?? "", login, ":");
  if (merged.added.length) env.PATH = merged.path;
  return { added: merged.added };
}
