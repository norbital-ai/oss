# Colocated `+verify.tla.ts` patterns

## Spec layout & structure

Place specs directly beside their service:

- `src/service/<domain>/+verify.tla.ts` — primary spec importing `./+service.ts`
- `src/service/<domain>/+<aspect>.verify.tla.ts` — additional specs sharing coverage of `./+service.ts`
- `src/service/+<cross>.verify.tla.ts` — cross-service spec importing one or more `./<domain>/+service.ts` modules

A `tla-ts` module defines:

1. **Top-level `let` state variables** holding plain serializable values (booleans, small numbers, literal strings, flat arrays/records — no `Map`/`Set` or class instances in top-level `let`s).
2. **Exported action functions** (`export function ...`) whose parameters are strictly finite literal unions (`0 | 1 | 2`, `'a' | 'b'`, `boolean`).
3. **Exported boolean invariant functions** (`export function ...(): boolean`) taking zero arguments and referencing at least one mutable state variable (`verify/constant-invariant` is a hard error); TLC checks every invariant in every reachable state.

## Essential patterns

### 1. Direct state-machine & kernel verification

Import your pure domain transition or calculation functions directly from `./+service.ts` (use `import type` for any types), store the domain fields in top-level `let` variables (`status`, `shipped`, `rev`), invoke every exported value function of `./+service.ts` across the sibling specs, and assert safety properties in exported zero-arg boolean invariants. See `starters/verify.md` in `fuselage-contract` for the canonical starter template.

### 2. Concurrent multi-actor CAS / TOCTOU races

Model two actors (`0 | 1`) reading stale snapshots (`readStage`, `readRev`) and interleaving commits against shared `rev`. Prove that stale writes are always rejected by optimistic concurrency control and totals/balances remain conserved.

### 3. Conservation & ledger invariants

Bound totals to small exact integers (`0 | 1 | 2 | 3` representing minor units or buckets). Prove `available + reserved + consumed === total` and every bucket `>= 0` across every sequence of reserve, release, split, void, and adjustment operations.

### 4. Stateful class verification (replay pattern)

When verifying a stateful pure class (e.g., `RateWindows`, `CallGuard`, `TurnState`), keep a small set of plain serializable counters/flags in top-level `let` variables, construct the real class deterministically inside a helper from those state variables, and assert invariants against the real class methods.

## State-space budgeting

- Keep parameter domains minimal (`2` actors, `0 | 1 | 2 | 3` quantities) — the small-scope hypothesis catches >98% of logic and concurrency bugs at size 2–3.
- Guard actions so no-ops do not expand unbounded counters or trace arrays.
- Use deterministic ASCII comparison (`a < b ? -1 : a > b ? 1 : 0`) instead of `localeCompare`.
- Target `< 10,000` distinct states and `< 2 s` per spec.
