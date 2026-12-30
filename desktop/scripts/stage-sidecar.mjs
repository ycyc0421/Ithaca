#!/usr/bin/env node
// Stage everything electron-builder packs into resources/:
//   build/sidecar/ithaca[.exe]  single-file `bun build --compile src/cli/main.ts`
//   build/ui/                   the built web UI (served via ITHACA_UI_DIST)
// Cross-compile with ITHACA_SIDECAR_TARGET, e.g. bun-darwin-arm64 or bun-windows-x64.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = join(desktopDir, "..");
const out = join(desktopDir, "build");
const target = process.env.ITHACA_SIDECAR_TARGET;
if (target !== undefined && !/^bun-[a-z0-9-]+$/.test(target)) {
  throw new Error("Invalid ITHACA_SIDECAR_TARGET");
}
const windows = target ? target.includes("windows") : process.platform === "win32";

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "sidecar"), { recursive: true });

if (process.env.ITHACA_SKIP_UI_BUILD !== "1") {
  execFileSync("pnpm", ["run", "ui:build"], { cwd: repoRoot, stdio: "inherit", shell: process.platform === "win32" });
}
cpSync(join(repoRoot, "ui", "dist"), join(out, "ui"), { recursive: true });

const binary = join(out, "sidecar", windows ? "ithaca.exe" : "ithaca");
execFileSync("bun", [
  "build", "--compile", join(repoRoot, "src", "cli", "main.ts"), "--outfile", binary, ...(target ? ["--target", target] : []),
], { cwd: repoRoot, stdio: "inherit" });

console.log("Staged sidecar → " + binary);
console.log("Staged web UI  → " + join(out, "ui"));
