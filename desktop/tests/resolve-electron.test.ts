import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  desktopArgv, desktopDir, ELECTRON_INSTALL_HINT, electronCandidates, electronChildEnv, resolveElectronBinary,
} from "../scripts/resolve-electron.mjs";

const local = join(desktopDir, "node_modules", "electron", "dist");

describe("resolve-electron", () => {
  it("prefers ITHACA_ELECTRON_PATH, then the local download, then PATH", () => {
    const env = { ITHACA_ELECTRON_PATH: "/opt/e/electron", PATH: "/usr/local/bin:/usr/bin" };
    const all = (path: string) => [
      "/opt/e/electron", join(local, "electron"), "/usr/bin/electron",
    ].includes(path);
    const order = (exists: (p: string) => boolean) =>
      resolveElectronBinary({ desktopDir, env, platform: "linux", exists, readText: () => null });
    assert.deepEqual(order(all), { path: "/opt/e/electron", source: "env" });
    assert.deepEqual(order(p => p !== "/opt/e/electron" && all(p)), { path: join(local, "electron"), source: "local" });
    assert.deepEqual(order(p => p === "/usr/bin/electron"), { path: "/usr/bin/electron", source: "path" });
    assert.equal(order(() => false), null);
  });

  it("honours electron's path.txt and the macOS app bundle", () => {
    const candidates = electronCandidates({
      desktopDir, env: { PATH: "" }, platform: "darwin", readText: () => "Electron.app/Contents/MacOS/Electron\n",
    });
    assert.deepEqual(candidates[0], { path: join(local, "Electron.app/Contents/MacOS/Electron"), source: "local" });
    assert.deepEqual(candidates.at(-1), { path: "/Applications/Electron.app/Contents/MacOS/Electron", source: "app" });
  });

  it("skips the node_modules/.bin shim that needs the skipped download", () => {
    const paths = electronCandidates({
      desktopDir, platform: "linux", readText: () => null,
      env: { PATH: "/repo/desktop/node_modules/.bin:/usr/bin" },
    }).map(c => c.path);
    assert.ok(!paths.some(p => p.includes("node_modules/.bin")));
    assert.ok(paths.includes("/usr/bin/electron"));
  });

  it("uses Windows executables and ; separators on win32", () => {
    const paths = electronCandidates({ desktopDir, platform: "win32", readText: () => null, env: { PATH: "C:\\e;D:\\f" } })
      .map(c => c.path);
    assert.ok(paths.includes(join(local, "electron.exe")));
    assert.ok(paths.includes(join("C:\\e", "electron.exe")));
  });

  it("strips ELECTRON_RUN_AS_NODE so Electron starts as a GUI app", () => {
    const parent = { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin", HOME: "/home/ada" };
    const env = electronChildEnv(parent, { ITHACA_NODE: "/usr/bin/node" });
    assert.equal("ELECTRON_RUN_AS_NODE" in env, false);
    assert.equal(env.ITHACA_NODE, "/usr/bin/node");
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(parent.ELECTRON_RUN_AS_NODE, "1"); // parent env untouched
  });

  it("builds the launch argv and a helpful install hint", () => {
    assert.deepEqual(desktopArgv({ desktopDir: "/d", homeDir: "/h", demo: true, workspace: "/w" }),
      ["/d", "--class=ithaca", "--home=/h", "--demo", "--workspace=/w"]);
    assert.match(ELECTRON_INSTALL_HINT, /ITHACA_ELECTRON_PATH/);
  });
});
