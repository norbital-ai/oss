---
name: engineering
agent: true
authoring: true
description: General engineering practice for a workspace change.
---

1. For UI work use `product-ux` with `references/ui-standard.md` and `references/interaction-craft.md` before implementation, then verify with `workspace-eval`. Read the source and the authoring primer before writing; open a contract card or reference only for what remains open. Do not guess an API when a type answers it.
2. Subtract before you add: before adding a model, route, helper or guard, delete dead code, merge overlapping responsibilities and shrink the design. When feedback says the result is wrong, remove or merge before adding. A larger diff is not progress.
3. Keep one owner per fact and keep business logic in pure zero-dep deterministic services under `src/service/<domain>/+service.ts` beside colocated `+verify.tla.ts` specs. Keep transforms, effects, automations, and pages as thin shells that validate once at the boundary, call `+service.ts`, and persist atomically. Put thin shared server `ctx` I/O glue in optional `src/service/<domain>/io.ts` companions (never imported by `+service.ts`). Keep `src/lib/` strictly UI/client-only (`.svelte` UI, `.svelte.ts` runes stores, browser-only/`Intl` adapters, `@norbital-ai/ui` wrappers). Reuse `@norbital-ai/ui/behaviors` and check signatures against `behaviors.md`.
4. Write Effect code: bodies are `function*` and `yield*` their `ctx` Effects; helpers return Effects with typed failures; no Promise wrappers and no `try/catch` around `yield*`. In batch automations and sweeps, isolate per-item failures with `Effect.result` so one bad record does not abort sibling items or trigger retry storms.
5. Keep values in the form the platform gives them; parse external inputs at the boundary once and trust internal types inside. Do not cast away types, fabricate partial data or paper over bugs with silent fallbacks. Trace failures to the root cause and fix the pattern everywhere it occurs.
6. Delete comments that narrate code or excuse a workaround (fix the code shape instead). Keep a comment only for a proven external constraint or non-obvious invariant that types cannot express. Remove mock, seed or other-domain residue before finishing.
7. Use `formal-verification` to prove every business rule: structure domain logic in pure zero-runtime-dep services (`src/service/<domain>/+service.ts`), verify invariants and concurrent interleavings with colocated `+verify.tla.ts` specs, run `workspace_diagnose` (SQL & policy `EXPLAIN` proofs) and `workspace_verify` (manifest laws + TLC), and prove sensitivity against a broken rule.
8. Follow the `fuselage-primer` verification loop on the current head. Exercise interactive changes in preview and name uncovered paths.

## Long-running or destructive changes

9. Match execution to required lifetime. Use the platform's tracked work mechanism when completion must survive leaving the view or a restart. Preserve authorization and confirmation. Distinguish acceptance from completion, make retries idempotent from current state and reconcile an unknown result before retrying. Test interruption and repeated submission against isolated data.
10. For removal, distinguish recoverable deletion from permanent erasure. Trace ownership across durable records, source, files, incomplete uploads, retained copies, running work and caches. Respect retention and permission boundaries. Retire stale readers and writers before removing data. A reused name must never inherit the previous identity's access or state.
11. Keep shared resources while other owners depend on them. Check references safely against concurrent publication. Preserve enough state to retry partial failures without repeating completed effects. Verify each affected store independently and confirm another owner still works. State what was tested locally, observed live or remains unknown. A vanished row alone cannot establish erasure.
