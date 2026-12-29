## Summary

- What changed and why?

## Verification

- [ ] `pnpm run typecheck` (`tsc --noEmit`)
- [ ] `pnpm run test:node` (Node 24)
- [ ] `pnpm run test:bun` (Bun 1.4)

## Checklist

- [ ] No direct push to `main`; branch cut cleanly from latest `main`
- [ ] Dual-runtime compatible (`erasableSyntaxOnly`, explicit `.ts` imports, no `enum`/`namespace`)
- [ ] LLM-exposed prompt and tool surface remain minimal and clean
- [ ] No private notes (`.private/`), local DBs, or credentials committed
