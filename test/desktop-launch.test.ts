import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  desktopArgv, electronCandidates, electronChildEnv, missingDesktopBuilds, resolveElectronBinary,
} from "../src/cli/desktop-launch.ts";

const desktopDir = "/repo/desktop";
const dist = join(desktopDir, "node_modules", "electron", "dist");

describe("ithaca app launcher", () => {
  it("resolves Electron: ITHACA_ELECTRON_PATH → local download → PATH → macOS app", () => {
    const env = { ITHACA_ELECTRON_PATH: " /custom/electron ", PATH: "/repo/desktop/node_modules/.bin:/usr/bin" };
    const paths = electronCandidates({ desktopDir, env, platform: "darwin", readText: () => null }).map(c => c.source + ":" + c.path);
    assert.deepEqual(paths, [
      "env:/custom/electron",
      "local:" + join(dist, "Electron.app/Contents/MacOS/Electron"),
      "path:/usr/bin/electron",
      "app:/Applications/Electron.app/Contents/MacOS/Electron",
    ]);
    const found = resolveElectronBinary({ desktopDir, env, platform: "linux", readText: () => null, exists: p => p === "/usr/bin/electron" });
    assert.deepEqual(found, { path: "/usr/bin/electron", source: "path" });
    assert.equal(resolveElectronBinary({ desktopDir, env: {}, platform: "linux", readText: () => null, exists: () => false }), null);
  });

  it("removes ELECTRON_RUN_AS_NODE inherited from editor hosts", () => {
    const env = electronChildEnv({ ELECTRON_RUN_AS_NODE: "1", KEEP: "yes" }, { ITHACA_CLI_ENTRY: "/repo/src/cli/main.ts" });
    assert.deepEqual(env, { KEEP: "yes", ITHACA_CLI_ENTRY: "/repo/src/cli/main.ts" });
  });

  it("passes home, demo and workspace to the shell as flags", () => {
    assert.deepEqual(desktopArgv({ desktopDir, homeDir: "/home/a/.ithaca" }), [desktopDir, "--class=ithaca", "--home=/home/a/.ithaca"]);
  });

  it("detects missing ui and desktop builds", () => {
    assert.deepEqual(missingDesktopBuilds("/repo", () => false), ["ui", "desktop"]);
    assert.deepEqual(missingDesktopBuilds("/repo", p => !p.endsWith("preload.cjs")), ["desktop"]);
    assert.deepEqual(missingDesktopBuilds("/repo", () => true), []);
  });
});
