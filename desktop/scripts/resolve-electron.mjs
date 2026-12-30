#!/usr/bin/env node
// Locate an Electron runtime without downloading one during `pnpm install`.
// Order: $ITHACA_ELECTRON_PATH → desktop/node_modules/electron/dist → `electron` on PATH
// → /Applications/Electron.app (macOS). The logic lives with `ithaca app` in src/cli.
import { fileURLToPath } from "node:url";
import {
  desktopArgv,
  ELECTRON_INSTALL_HINT,
  electronCandidates,
  electronChildEnv,
  resolveElectronBinary,
} from "../../src/cli/desktop-launch.ts";

export { desktopArgv, ELECTRON_INSTALL_HINT, electronCandidates, electronChildEnv, resolveElectronBinary };

export const desktopDir = fileURLToPath(new URL("..", import.meta.url));

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const found = resolveElectronBinary({ desktopDir });
  if (found) {
    console.log(found.path + "\t(" + found.source + ")");
  } else {
    console.error(ELECTRON_INSTALL_HINT);
    process.exitCode = 1;
  }
}
