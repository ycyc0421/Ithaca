# Ithaca · desktop

A thin Electron shell around `ithaca serve`: one native, frameless window per Desk.
All product logic stays in the daemon and the web UI (`ui/`); this package only adds
what a browser tab cannot do.

```bash
ithaca app [workspaceDir] [--demo] [--home <dir>]   # from the repo root: node src/cli/main.ts app
pnpm --dir desktop run typecheck && pnpm --dir desktop run test && pnpm --dir desktop run build
pnpm --dir desktop run dist                          # AppImage / deb / dmg / exe via electron-builder
```

| File | Role |
|---|---|
| `src/main.ts` | Windows per Desk, single-instance forwarding, frameless chrome, IPC, tray, quit |
| `src/sidecar.ts` | Attach to a healthy daemon (`<home>/run/daemon.json`) or spawn and own one; token → session cookie |
| `src/policy.ts` | Pure rules: navigation (`/desk/<id>` → window, http(s) → OS browser, else deny), notification privacy, chrome mode, argv |
| `src/window-state.ts` | Per-Desk bounds in `<home>/desktop-windows.json`, restored only on a connected display |
| `src/preload.ts` | Sandboxed `contextBridge` → `window.__ITHACA_DESKTOP__` (see `ui/src/platform/desktop.ts`) |
| `scripts/resolve-electron.mjs` | Prints the Electron runtime `ithaca app` would use (no download at install time) |
| `scripts/stage-sidecar.mjs` | `bun build --compile` sidecar + `ui/dist` → `build/` for electron-builder |

Invariants:

- The daemon token never reaches a window URL or history: the main process trades it for the
  `HttpOnly; SameSite=Strict` session cookie and seeds `session.defaultSession` before loading `/desk/<id>`.
- Quitting stops only a daemon this app spawned; an external `ithaca serve` keeps running.
- While any visible window shows a `group` / `shared_screen` Desk, private notifications are dropped
  in the main process and private Desk titles leave the tray menu.
- `contextIsolation`, `sandbox` and no `nodeIntegration`; IPC is accepted only from Ithaca's own origin.
- Linux: `ITHACA_TITLEBAR=native|overlay` overrides the auto choice (native frame on tiling WMs such as
  Hyprland / sway / i3, Chromium window-controls overlay elsewhere). `ITHACA_TRAY=0` disables the tray.
