# Structuring business logic into verifiable pure services

Formal verification only protects production behavior when colocated `+verify.tla.ts` specs execute the **exact same code** that runs in production. Structure every workspace and platform subsystem as a pure core surrounded by a thin Effect shell.

## Pure domain service rules (`src/service/<domain>/+service.ts`)

- **Zero runtime package imports:** Never import `effect`, `@norbital-ai/fuselage`, `node:*`, or I/O packages at runtime inside `+service.ts`. Allowlisted runtime imports are `@norbital-ai/fuselage/pure`, `@norbital-ai/store/values-pure`, and pure relative modules (`import type` is always allowed).
- **Strict determinism:** Never call `Date.now`, 0-arg `new Date()`, `Math.random`, `Intl`, or `localeCompare` inside `+service.ts` or its transitive imports (`check/service-nondeterministic`). Pass timestamps/seeds as explicit parameters and use lexicographic `<` / `>` comparisons.
- **Explicit state machines, never boolean bags:** Represent lifecycle phases as literal unions (`'draft' | 'approved' | 'shipped' | 'cancelled'`).
- **One owner per rule:** If both a model `transform` and a Svelte page preview need order totals or allowed transitions, both import the exact same pure function from `src/service/<domain>/+service.ts`, and its sibling `+verify.tla.ts` proves invariants directly on every exported function.

## Thin shell & adapter rules (`src/service/<domain>/io.ts`, `src/lib/`, `+model.ts`, `+*.automation.ts`, `+*.page.svelte`)

- **UI-only `src/lib/` boundary:** Keep `src/lib/` strictly UI/client-only: `.svelte` components, `.svelte.ts` runes stores, browser-only adapters (DOM, Canvas, WebGL, Workers, ONNX/WASM, `Intl` UI formatters), and `@norbital-ai/ui` / `PageContext` wrappers. `fuselage check` forbids server declarations and services from importing `src/lib/**` (`check/server-imports-lib`) and rejects non-UI domain `.ts` modules left in `src/lib/` (`check/shared-logic-outside-service`).
- **Thin server I/O adapters (`src/service/<domain>/io.ts`):** When 2+ models or automations share thin `ctx.query`/`ctx.create`/`ctx.notice`/`ctx.ai` orchestration, place it in an optional non-`+` `src/service/<domain>/io.ts` companion. `io.ts` calls `./+service.ts` (never the reverse), and `check/shell-complexity` monitors `io.ts` alongside callbacks and automations so business logic stays inside `+service.ts`.
- **Model `transform` / `effect`:** Read `c.before` / `c.after`, fetch referenced rows via `ctx.query`, call `+service.ts`, and either `ctx.refuse(...)` on `{ ok: false }` or return the computed `sets`.
- **Policy `where` / `verdict`:** Prefer declarative `where`/`refuse` (proven automatically by `fuselage check` SQL `EXPLAIN`). When custom logic is needed, delegate to `+service.ts`.
- **Automations:** Query current rows, call `+service.ts`, and persist all dependent writes in one `ctx.transaction([...])` with revision CAS targets.

## Platform repositories (`oss/`, `norbital/`, `env-cli/`)

- Colocate pure platform kernels and specs as `<base>.kernel.ts` and `<base>.verify.tla.ts` (or `<base>.<subname>.verify.tla.ts`) inside `src/`. `lint.ts` enforces pairing, transitive purity, and determinism automatically.
