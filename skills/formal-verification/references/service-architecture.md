# Where rules live

A pure core holds every rule, and a thin shell around it does the reading and writing.

## Pure services: `src/service/<domain>/+service.ts`

- Put here what decides: state machines, calculations, pricing, allocation, matching, parsing, validation, query filters, report shapes. When a write callback and a page need the same figure, both import the same function.
- Import at runtime only `@norbital-ai/fuselage/pure`, `@norbital-ai/store/values-pure` and other pure modules. `import type` is free.
- Stay deterministic: no `Date.now`, `new Date()` without an argument, `Math.random`, `Intl` or `localeCompare`. Take time and seeds as parameters, and compare text with `<` and `>`.
- Write lifecycle phases as literal unions, never as several booleans.
- Give every service a sibling `+verify.tla.ts` or `+<aspect>.verify.tla.ts` that imports `./+service.ts` and calls every function it exports. A spec that spans services sits at `src/service/+<name>.verify.tla.ts`.

## Shells

- **Write callbacks:** read `before` and `after`, fetch referenced rows, call the service, then refuse or return the sets.
- **Policies:** prefer declarative `where` and `refuse`. A `verdict` that needs more calls the service.
- **Automations:** read current rows, call the service, and save dependent writes in one `ctx.transaction([…])` against the revisions read.
- **Shared server reads and writes:** only when two or more declarations use the same `ctx.query`, `ctx.create`, `ctx.notify` or `ctx.ai` steps, put them in `src/service/<domain>/io.ts`. It calls the service, never the reverse.
- **`src/lib/` is for the browser alone:** `.svelte` components, `.svelte.ts` state, workers, and adapters over the DOM, canvas, WASM, `Intl` or the page's `ctx`. No server declaration or service may import it.
