# Ithaca · 书房 (Personal Study web UI)

> 书桌，而不是分支 — a window is a desk the human sets up, not a branch Ithaca grows.

A calm, typographic web front end for `ithaca serve`. Vite + React + TypeScript and
hand-written CSS, with no component library. The same build runs in a browser tab or inside
the thin native shell in `../desktop` (`ithaca app`).

## Run it

```bash
pnpm install                 # from the repo root (ui/ is a pnpm workspace package)
pnpm run ui:build            # → ui/dist, served by `ithaca serve` at http://127.0.0.1:4280
ithaca web --app             # opens a chromeless window per desk (Chrome/Edge/Brave)
```

Development against a running daemon (proxies `/api` and `/auth` to `ITHACA_DAEMON_URL`,
default `http://127.0.0.1:4280`):

```bash
pnpm run ui:dev              # http://127.0.0.1:5173/?token=<daemon token>
pnpm run ui:typecheck && pnpm run ui:test
```

Open `?token=<t>` once and the UI redirects to `/auth/bootstrap`, which swaps the token for an
`HttpOnly; SameSite=Strict` cookie. After that, the token never lives in JS or in history.

## Shape

| Path | What lives there |
|---|---|
| `src/api/` | The locked `/api/*` + SSE wire contract (`types.ts`) and a thin typed client |
| `src/state/ledger.ts` | Pure reducer merging snapshot, optimistic turns and SSE streams into rows |
| `src/lib/review.ts` | Non-destructive letter (Proposal) review: only explicit accept/reject are sent |
| `src/lib/provenance.ts` | `想起` (you said/confirmed) · `我猜` (inference) · `依据` (observation/receipt) |
| `src/platform/desktop.ts` | DesktopBridge: native folder picker, Desk windows, folder drop, window chrome, OS notifications — each with a browser fallback |
| `src/lib/presence.ts` | Cross-window presence: private notifications hush while an audience desk is on screen |
| `src/components/` | Title bar, bookshelf + desk creator + folder browser, timeline, composer, four-page drawer |
| `src/styles/` | Paper & ink tokens (day / night / audience-cool) and page styles |

### Invariants worth keeping

- **No vanish, no double.** User rows are keyed by `clientMessageId`. A row is only dropped once
  the server timeline provably contains it. A snapshot whose request started before an
  already-applied one is ignored.
- **The composer never locks.** Enter sends (the kernel splits busy work into the margin),
  Alt+Enter steers active work, and Esc interrupts only the foreground turn.
- **Provenance is never promoted, not even in wording.** Inference is `我猜`, never `想起`.
- **Closing or `先放着` touches nothing.** Patches and personal cards start unchecked. Personal
  cards are endorsed in the first person (`是的，这是我的偏好` → `endorseAsUserConfirmation`).
- **The drawer is gone when closed.** The page belongs to the conversation.
