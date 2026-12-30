import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  LOGIN_PATH_END, LOGIN_PATH_START, mergePathEntries, parseLoginPath, prewarmLoginPath, probeLoginShellPath,
} from "../src/server/login-path.ts";

const dir = mkdtempSync(join(tmpdir(), "ithaca-login-path-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const posix = process.platform === "linux" || process.platform === "darwin";

function fakeShell(name: string, body: string) {
  const path = join(dir, name);
  writeFileSync(path, "#!/bin/sh\n" + body + "\n");
  chmodSync(path, 0o755);
  return path;
}

describe("login-shell PATH prewarm", () => {
  it("parses the marker-delimited PATH and ignores rc-file noise", () => {
    const out = `Welcome back!\n${LOGIN_PATH_START}:/home/a/.local/bin:/usr/bin:${LOGIN_PATH_END}motd`;
    assert.equal(parseLoginPath(out), "/home/a/.local/bin:/usr/bin");
    assert.equal(parseLoginPath("no markers here"), null);
    assert.equal(parseLoginPath(`${LOGIN_PATH_START}:unterminated`), null);
    assert.equal(parseLoginPath(`${LOGIN_PATH_START}::${LOGIN_PATH_END}`), null);
  });

  it("appends only missing absolute entries and keeps current precedence", () => {
    const merged = mergePathEntries("/usr/bin:/bin", "/home/a/.cargo/bin:/usr/bin:relative/bin::/opt/go/bin:/home/a/.cargo/bin", ":");
    assert.deepEqual(merged.added, ["/home/a/.cargo/bin", "/opt/go/bin"]);
    assert.equal(merged.path, "/usr/bin:/bin:/home/a/.cargo/bin:/opt/go/bin");
    assert.deepEqual(mergePathEntries("/usr/bin", "/usr/bin", ":").added, []);
    assert.equal(mergePathEntries("", "/opt/x", ":").path, "/opt/x");
  });

  it("is skipped by ITHACA_SKIP_LOGIN_PATH=1 and on Windows", async () => {
    const env = { PATH: "/usr/bin", ITHACA_SKIP_LOGIN_PATH: "1", SHELL: "/bin/false" };
    assert.deepEqual(await prewarmLoginPath({ env }), { skipped: "disabled", added: [] });
    assert.deepEqual(await prewarmLoginPath({ env: { PATH: "x" }, platform: "win32" }), { skipped: "platform", added: [] });
    assert.equal(env.PATH, "/usr/bin");
  });

  it("merges the login shell's PATH into the daemon environment", { skip: !posix }, async () => {
    const shell = fakeShell("login-sh", `echo "rc noise"; printf '%s' "${LOGIN_PATH_START}:/opt/ithaca-test/bin:/usr/bin:${LOGIN_PATH_END}"`);
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
    const result = await prewarmLoginPath({ env, shell, timeoutMs: 5000 });
    assert.deepEqual(result, { added: ["/opt/ithaca-test/bin"] });
    assert.equal(env.PATH, "/usr/bin:/bin:/opt/ithaca-test/bin");
  });

  it("starts at home and waits for a complete PATH after stray end markers", { skip: !posix }, async () => {
    const shell = fakeShell("probe-sh", `
      echo 'banner:${LOGIN_PATH_END}'
      sleep 0.05
      PATH="$PWD:/folder with spaces:/usr/bin"
      exec /bin/sh -c "$2"
    `);
    const path = await probeLoginShellPath(shell, { PATH: "/usr/bin:/bin", PWD: dir }, 5000);
    assert.equal(path, homedir() + ":/folder with spaces:/usr/bin");
  });

  it("joins Fish's PATH list with colons while preserving spaces", { skip: !existsSync("/usr/bin/fish") }, async () => {
    const shell = fakeShell("fish", 'exec /usr/bin/fish --no-config -c "$2"');
    const PATH = "/opt/some folder/bin:/usr/bin:/bin";
    assert.equal(await probeLoginShellPath(shell, { HOME: dir, PATH }, 5000), PATH);
  });

  it("never throws or blocks past the timeout when the shell hangs or fails", { skip: !posix }, async () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const started = Date.now();
    const hung = await prewarmLoginPath({ env, shell: fakeShell("hang-sh", "sleep 10"), timeoutMs: 200 });
    assert.deepEqual(hung, { skipped: "failed", added: [] });
    assert.ok(Date.now() - started < 3000);
    assert.deepEqual(await prewarmLoginPath({ env, shell: fakeShell("fail-sh", "exit 3") }), { skipped: "failed", added: [] });
    assert.deepEqual(await prewarmLoginPath({ env, shell: join(dir, "missing-shell") }), { skipped: "failed", added: [] });
    assert.equal(env.PATH, "/usr/bin");
  });
});
