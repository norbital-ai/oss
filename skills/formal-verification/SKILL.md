---
name: formal-verification
agent: true
authoring: true
description: Structure workspace and Fuselage business logic into pure zero-runtime-dep services and formally verify invariants and concurrency with direct-import TLA+ specs.
license: MIT
metadata:
  package: '@norbital-ai/fuselage'
---

# Formal verification

Workspace correctness rests on three proof layers (never Vitest or `tests/`):

1. **Compiler & `EXPLAIN` (`fuselage check`):** Proves types, migration replay, SQL plans, purity of every `src/service/**/+service.ts`, and on made-up rows that queries, updates and new migrations do what they say.
2. **Manifest Proofs (`fuselage verify`):** Proves state reachability, policy transition liveness, and write-trigger acyclicity.
3. **Colocated Model Checking (`src/service/**/+verify.tla.ts`):** Exhaustively explores states and interleavings of pure services via `tla-ts` (TLC), returning the shortest diff trace on failure.

## Service architecture

Never bury domain rules in callbacks, automations, or pages, and never write shadow models.

1. **Pure services (`src/service/<domain>/+service.ts`):** Default home for isomorphic logic and pure server helpers (state machines, conservation, pricing, allocation, matching, parsing, validation, filters). Only `@norbital-ai/fuselage/pure` and `@norbital-ai/store/values-pure` runtime imports (`import type` allowed); no `Date.now`, 0-arg `new Date()`, `Math.random`, `Intl`, or `localeCompare`.
2. **Colocated specs (`+verify.tla.ts`, `+*.verify.tla.ts`, `src/service/+*.verify.tla.ts`):** Every `+service.ts` needs a sibling spec (`discover/service-without-verify`) importing `./+service.ts` (`verify/must-import-sibling-service`) and exercising every exported function (`verify/unverified-service-export`).
3. **Thin `io.ts` & UI-only `src/lib/`:** Put shared server `ctx` I/O reused by 2+ declarations in `src/service/<domain>/io.ts` (monitored by `check/shell-complexity`, never imported by `+service.ts`). Keep `src/lib/` UI/client-only (`.svelte`, `.svelte.ts`, browser adapters, `Intl` formatters, `@norbital-ai/ui` / `PageContext` glue); `fuselage check` rejects server/service imports of `src/lib/**` (`check/server-imports-lib`) and domain logic in `src/lib/` (`check/shared-logic-outside-service`). Shells validate inputs, call `+service.ts`, and persist atomically (`ctx.transaction`, `where`/`refuse`, `locked`, `revision` CAS).

## Protocol

1. Name invariants that hold in every state (conservation, non-negativity, state soundness, idempotence, CAS race freedom, authority boundaries).
2. Bound action parameters to finite literal unions (`0 | 1 | 2`, `'draft' | 'paid'`, `boolean`); `fuselage verify` rejects unbounded parameters, impure imports, constant-only invariants, and unverified exports.
3. Model competing actors explicitly to catch TOCTOU and double-spend races.
4. Run `fuselage check` (`workspace_diagnose({})`) and `fuselage verify` (`workspace_verify({})`); resolve every error and `verify/policy-state-trap`.
5. **Prove sensitivity:** Inject one reversible defect into `+service.ts`, confirm `fuselage verify --spec=<domain>` returns a counterexample, revert, and re-verify.

## Routing

| Task                                                | Reference                                |
| --------------------------------------------------- | ---------------------------------------- |
| Pure zero-dep service decomposition                 | `references/service-architecture.md`     |
| Bounded `+verify.tla.ts` patterns & concurrency     | `references/tla-patterns.md`             |
| Sensitivity proofs, coverage & manifest diagnostics | `references/sensitivity-and-coverage.md` |

## Limits

- Never add `tests/`, `vitest.config.*`, `seed/test/`, or Vitest devDependencies to a workspace.
- Keep specs bounded (< 10,000 states, < 3 s); shrink domains rather than weakening invariants.
- Verify only the owning package's services, never Fuselage internals inside a workspace.
