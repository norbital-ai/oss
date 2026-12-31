# Sensitivity proofs, coverage & manifest diagnostics

## Mandatory sensitivity proof

A passing `+verify.tla.ts` spec proves nothing until you confirm it can fail:

1. Introduce one small, reversible defect into the real imported `src/service/<domain>/+service.ts` (e.g., omit a balance check, allow an illegal state jump, drop a CAS revision guard).
2. Run `fuselage verify --spec=<domain>` (or `workspace_verify({ spec })`).
3. Confirm TLC reports `Invariant <name> is violated` with a shortest counterexample trace exposing the bug.
4. Revert the defect and re-run full `fuselage check` + `fuselage verify` until 100% green.

## Workspace coverage checklist

Every non-trivial workspace covers all three layers:

- **Layer 1 (`fuselage check`):** Zero TypeScript errors, clean migration replay on scratch database, zero `proof/sql` `EXPLAIN` failures, zero certificate failures (`proof/sql-answer`, `proof/sql-plan`, `proof/sql-write`, `proof/migration-rows`), zero `discover/service-without-verify` / `discover/verify-without-service` / `check/server-imports-lib` / `check/shared-logic-outside-service` / `check/service-impure-import` / `check/service-nondeterministic` errors.
- **Layer 2 (`fuselage verify` manifest):** Zero `verify/state-unreachable`, zero `verify/trigger-cycle`, and every `verify/policy-state-trap` note explicitly audited.
- **Layer 3 (`src/service/**/+verify.tla.ts`):** Every `+service.ts` has sibling verify spec(s) that directly import `./+service.ts` and invoke every exported value function (`verify/unverified-service-export`).

## Fixing verification diagnostics

- `discover/service-without-verify`: Add a sibling `+verify.tla.ts` or `+<aspect>.verify.tla.ts` beside `+service.ts`.
- `discover/verify-without-service`: Add the sibling `+service.ts`, or move cross-service specs directly under `src/service/+<name>.verify.tla.ts`.
- `verify/must-import-sibling-service`: Import `./+service.ts` directly (or `./<domain>/+service.ts` for root cross-service specs).
- `verify/unverified-service-export`: Import and call every exported value function of `./+service.ts` across the sibling specs, or drop `export` on internal helpers.
- `verify/constant-invariant`: Tie the zero-arg invariant to mutable top-level `let` state variables instead of checking constants.
- `verify/state-unreachable`: Remove the dead state or add the missing incoming `to` edge.
- `verify/trigger-cycle`: Narrow `verbs: [...]`, add a `changed` / `where` / `enters` guard, or split the write target.
- `verify/policy-state-trap`: Add the edge to the owning policy's `update.moves`, or confirm an automation with explicit `policies` owns that move.
- `verify/unbounded-param`: Replace `number` / `string` action parameters with finite literal unions (`0 | 1 | 2`, `'open' | 'closed'`).
- `verify/impure-runtime-import` / `check/service-impure-import`: Keep `+service.ts` pure (only `import type`, `@norbital-ai/fuselage/pure`, `@norbital-ai/store/values-pure`).
- `check/server-imports-lib`: Server declarations and services cannot import `src/lib/**`; move pure domain logic to `src/service/<domain>/+service.ts` (`+verify.tla.ts`) and thin shared `ctx` I/O to `src/service/<domain>/io.ts`.
- `check/shared-logic-outside-service`: Move non-UI domain `.ts` modules from `src/lib/` (and orphaned pure non-`ctx` files under `src/service/`) into `src/service/<domain>/+service.ts` with a colocated `+verify.tla.ts`.
