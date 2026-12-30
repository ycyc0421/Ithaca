#!/usr/bin/env node
// Stage everything electron-builder packs into resources/:
//   build/sidecar/ithaca[.exe]  single-file `bun build --compile src/cli/main.ts`
//   build/ui/                   the built web UI (served via ITHACA_UI_DIST)
// Cross-compile with ITHACA_SIDECAR_TARGET, e.g. bun-darwin-arm64 or bun-windows-x64.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = join(desktopDir, "..");
const out = join(desktopDir, "build");
const target = process.env.ITHACA_SIDECAR_TARGET;
const windows = target ? target.includes("windows") : process.platform === "win32";
const shell = process.platform === "win32";

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "sidecar"), { recursive: true });

if (!existsSync(join(repoRoot, "ui", "dist", "index.html"))) {
  execFileSync("pnpm", ["run", "ui:build"], { cwd: repoRoot, stdio: "inherit", shell });
}
cpSync(join(repoRoot, "ui", "dist"), join(out, "ui"), { recursive: true });

const binary = join(out, "sidecar", windows ? "ithaca.exe" : "ithaca");
execFileSync("bun", [
  "build", "--compile", join(repoRoot, "src", "cli", "main.ts"), "--outfile", binary, ...(target ? ["--target", target] : []),
], { cwd: repoRoot, stdio: "inherit", shell });

console.log("Staged sidecar → " + binary);
console.log("Staged web UI  → " + join(out, "ui"));
