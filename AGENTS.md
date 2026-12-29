# Ithaca Development & Collaboration Guidelines

This repository enforces strict engineering hygiene for both human contributors and AI agents.

## 1. Git & Pull Request Policy (Mandatory)

- **Never commit or push directly to `main`.** The `main` branch is protected by a GitHub Ruleset requiring Pull Requests.
- Always branch from up-to-date `main` using descriptive branch names (`feat/<topic>`, `fix/<topic>`, `docs/<topic>`, `refactor/<topic>`, `test/<topic>`).
- Open a Pull Request for every change, ensure CI passes (`typecheck`, `Node 24`, `Bun`), and merge only via PR.
- **Never commit `.private/`** (private design drafts/notes) or runtime databases/secrets (`.ithaca/`, `*.sqlite`, `auth.json`).

## 2. Dual-Runtime TypeScript Constraints (Node 24 + Bun 1.4)

Ithaca runs TypeScript directly under Node 24's native type-stripping mode AND Bun 1.4 without a build step:

- Respect `tsconfig.json` (`erasableSyntaxOnly: true`, `verbatimModuleSyntax: true`, `allowImportingTsExtensions: true`, `noUncheckedIndexedAccess: true`).
- **Forbidden syntax**: TypeScript `enum`, `namespace`, and constructor parameter properties (`constructor(private x: number)`).
- Always use explicit `.ts` extensions on relative imports and `import type` for type-only imports.
- Only `src/store/` may import `node:sqlite`. Keep `src/policy/` and `src/projector/` 100% pure (zero I/O).
- Write tests using `node:test` and `node:assert/strict` so every suite executes identically under `node --test` and `bun test`.

## 3. Architectural & Product Invariants

- **Pi Minimalism**: Keep the LLM-exposed `systemPrompt` (`<500` tokens) and role-scoped `modelTools` minimal and clean. Harness primitives (`anchor`, `split`, `steer`, `propose`, `join`, `memory_*`) must never be exposed as foreground model tools.
- **Privacy & Security**: Preserve flat IFC audience isolation (T10), live revocation (T11), T09 evidence provenance rules, and repo-local config restrictions (never allow `<workspace>/.ithaca/config.json` to override `providers`, `systemPrompt`, or widen budgets/deny lists).
- **Tests isolate user state**: CLI/config tests must always pass an isolated temporary `ITHACA_HOME` so running tests never reads or modifies `~/.ithaca/`.

## 4. Verification Before Opening a PR

Run and verify zero errors before pushing:

```bash
pnpm run test   # tsc --noEmit + node --test (Node 24) + bun test (Bun 1.4)
```
