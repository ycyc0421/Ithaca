import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { healthyDaemon, readDaemonInfo, sessionCookie, Sidecar, sidecarCommand } from "../src/sidecar.ts";

const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "ithaca-desktop-sidecar-"));
after(() => rmSync(root, { recursive: true, force: true }));

function serveCommand(homeDir: string) {
  return {
    command: process.execPath,
    args: [entry, "serve", "--home", homeDir, "--demo", "--port", "0"],
    env: { ...process.env, ITHACA_HOME: homeDir, ITHACA_SKIP_LOGIN_PATH: "1" },
  };
}

describe("sidecar helpers", () => {
  it("extracts only the ithaca_session cookie value", () => {
    assert.equal(sessionCookie("ithaca_session=" + "ab".repeat(32) + "; HttpOnly; SameSite=Strict; Path=/"), "ab".repeat(32));
    assert.equal(sessionCookie("other=1, ithaca_session=" + "cd".repeat(16) + "; Path=/"), "cd".repeat(16));
    assert.equal(sessionCookie("not_ithaca_session=" + "ab".repeat(32)), null);
    assert.equal(sessionCookie(null), null);
  });

  it("runs the compiled sidecar with the staged UI when packaged", () => {
    const cmd = sidecarCommand({
      packaged: true, resourcesPath: "/app/resources", appPath: "/app/resources/app.asar", platform: "linux",
      env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin" }, homeDir: "/h", demo: false,
    });
    assert.equal(cmd.command, "/app/resources/sidecar/ithaca");
    assert.deepEqual(cmd.args, ["serve", "--home", "/h"]);
    assert.equal(cmd.env.ITHACA_UI_DIST, "/app/resources/ui");
    assert.equal("ELECTRON_RUN_AS_NODE" in cmd.env, false);
    assert.equal(sidecarCommand({
      packaged: true, resourcesPath: "C:/r", appPath: "", platform: "win32", env: {}, homeDir: "/h", demo: true,
    }).command, join("C:/r", "sidecar", "ithaca.exe"));
  });

  it("runs the CLI entry with the launching runtime in a dev checkout", () => {
    const cmd = sidecarCommand({
      packaged: false, resourcesPath: "", appPath: "/repo/desktop", platform: "linux", homeDir: "/h", demo: true,
      env: { ITHACA_NODE: "/usr/bin/bun", ITHACA_CLI_ENTRY: "/repo/src/cli/main.ts" },
    });
    assert.deepEqual([cmd.command, ...cmd.args], ["/usr/bin/bun", "/repo/src/cli/main.ts", "serve", "--home", "/h", "--demo"]);
    const fallback = sidecarCommand({ packaged: false, resourcesPath: "", appPath: "/repo/desktop", platform: "linux", homeDir: "/h", demo: false, env: {} });
    assert.deepEqual([fallback.command, fallback.args[0]], ["node", join("/repo/desktop", "..", "src", "cli", "main.ts")]);
    // Distro wrappers can force app.isPackaged=true; an explicit CLI entry still means a dev checkout.
    const forced = sidecarCommand({
      packaged: true, resourcesPath: "/usr/lib/electron/resources", appPath: "/repo/desktop", platform: "linux", homeDir: "/h", demo: false,
      env: { ITHACA_CLI_ENTRY: "/repo/src/cli/main.ts" },
    });
    assert.deepEqual([forced.command, forced.args[0], forced.env.ITHACA_UI_DIST], ["node", "/repo/src/cli/main.ts", undefined]);
  });

  it("ignores missing or malformed discovery records", async () => {
    const home = join(root, "empty");
    mkdirSync(home, { recursive: true });
    assert.equal(readDaemonInfo(home), null);
    assert.equal(await healthyDaemon(home), null);
  });
});

describe("sidecar supervision against a real daemon", () => {
  it("spawns, authenticates silently, resolves Desks, and stops only the daemon it owns", async () => {
    const home = join(root, "owned");
    const workspace = join(root, "project");
    mkdirSync(workspace, { recursive: true });
    const sidecar = new Sidecar(home, () => serveCommand(home));
    try {
      const info = await sidecar.start();
      assert.equal(sidecar.owned, true);
      assert.equal(sidecar.origin, "http://127.0.0.1:" + info.port);

      const session = await sidecar.session();
      assert.match(session, /^[0-9a-f]{64}$/);
      const cookie = { headers: { Cookie: "ithaca_session=" + session } };
      const desks = await fetch(sidecar.origin + "/api/desks", cookie);
      assert.equal(desks.status, 200);

      const study = await sidecar.resolveDesk();
      const deskId = await sidecar.resolveDesk(workspace);
      assert.notEqual(deskId, study);
      assert.equal(await sidecar.resolveDesk(workspace), deskId, "a folder reuses its Desk");
      assert.ok((await sidecar.desks()).some(d => d.id === deskId && d.workspaceRoot === workspace));
      const page = await fetch(sidecar.origin + "/desk/" + encodeURIComponent(deskId), cookie);
      assert.equal(page.status, 200);
      assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    } finally {
      await sidecar.stop();
    }
    assert.equal(existsSync(join(home, "run", "daemon.json")), false, "owned daemon shut down cleanly");
  });

  it("attaches to an external ithaca serve without ever stopping it", async () => {
    const home = join(root, "external");
    const { command, args, env } = serveCommand(home);
    const external = spawn(command, args, { env, stdio: "ignore" });
    try {
      let info = null;
      for (let i = 0; i < 150 && !info; i++) {
        await new Promise(resolve => setTimeout(resolve, 100));
        info = await healthyDaemon(home);
      }
      assert.ok(info, "external daemon came up");
      const sidecar = new Sidecar(home, () => {
        throw new Error("must not spawn when a healthy daemon exists");
      });
      await sidecar.start();
      assert.equal(sidecar.owned, false);
      assert.equal(sidecar.info?.pid, external.pid);
      await sidecar.stop();
      assert.ok(await healthyDaemon(home), "external daemon still running after the app quits");
    } finally {
      const exited = new Promise(resolve => external.once("exit", resolve));
      external.kill("SIGTERM");
      await exited;
    }
  });
});
