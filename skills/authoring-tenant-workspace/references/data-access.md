# Data access

Use `query` for every read. Exact shape: `import('@norbital-ai/fuselage').ReadRequest`. Decode text IDs once with `id_of(model)` (never cast to `Id<…>`).

## Read requests

- JSON tree: roots map to models, relations are nested keys (`{ orders: { fields: ['number'], customer: { fields: ['name'] } } }`; no dotted path keys). Selecting a ref in `fields` returns its ID; naming the relation returns its row(s).
- Root takes `output` (default `'default'`), `after`, `as_of`; layers take `where`, `fields`, `order_by`, `limit`, `search`, `aggregate`. Native views (`Table`, `Board`, `Map`, `RecordShell`, pickers) pick `default` if held else first granted named output; `RecordShell` opens a row that output misses through the first other held output that reads it; `ctx.query` names its output explicitly.
- Answer per root: `{ rows, next, total }` (`total` counts all matches, on the first page only: a later page (`after`) keeps the first page's count; index search & nested many-layers use `aggregate` instead).
- Server code that needs every row leaves `limit` out: a read with no `limit` answers every row or is refused (`too_large` past 10,000), never cut; a written `limit` answers a page and a `next` cursor. A screen sets `limit` to what it shows. Narrow named `outputs`; filter and project in SQL, never in memory.
- For large scans in automations and syncs, use the 2-arg keyset-batched `ctx.query(req, onBatch, { initial? })` (`id > lastId`, batch limit default 250 max 1,000, durable checkpointing in `sys_run.progress`, automatic batch-salted `ctx.act` idempotency) — never write manual `ctx.query` / `ctx.act` loops (`fuselage check` rejects `check/read-in-loop` and `check/act-in-loop`).
- Find rows by a write sync's delivery state with the root `where`'s `$sync`: `{ orders: { where: { $sync: { <sync>: { status: { eq: 'failed' } } } } } }` (`failed`, `pending`, `ok`; `is_null: true` before its first change) — never by scanning rows for `row.$sync`. Roots only: never a layer, relation or policy.
- Caller read authority: Page = caller; Automation = its `policies`; Effect = its writer; Transform/verdict `ctx.query` = workspace whole rows; File sync = caller; Remote sync = trusted workspace.

## Reactivity, clocks & operands

- `ctx.query` (`PageFuselage.query`) and `ctx.history` return a live `Query` handle that subscribes over SSE on first reactive read (the `current` / `loading` / `error` getters), shares identical subscriptions, and keeps 30s grace + up to 64 inactive client-memory images revalidated by SHA-256 on re-entry (never persisted to browser storage; cleared on release cutover/sign-out).
- Always bind `ctx.query` / `ctx.history` in `<script>` (`const q = ctx.query(…)` or `const q = $derived(id ? ctx.query(…) : null)` when inputs are reactive) and read its getters in markup. `q.loading` is the first load, `q.current` the last good answer (kept after a failure) and `q.error` the latest answer's failure. Never present stale data as a fresh total. Never call `ctx.query(…)` or `ctx.history(…)` inline inside `{#await …}`, `{…}`, `{@const …}`, or `$derived(await …)` (`fuselage check` rejects `check/inline-query`), and never mirror into `$state`, poll with `setInterval`, or wire `$effect` refetches. Outside reactivity (async click/submit handlers), `await ctx.query(…)` performs a one-shot read; inside Effect code, `yield* ctx.query(…)` reads once. Run mutations via `fork`/`run` from `@norbital-ai/ui/effect`; mounted DOM resources via `attach`.
- What the viewer may do with each row comes with the read that asks: `const orders = ctx.query({ orders: { … } }, { permissions: true })`, then `orders.permissions.rows.orders?.[row.id]` (`update`, `delete`, `fields`, `moves`; absent while on its way). It follows the rows and never delays them. `RecordShell`, `Form` and `ChildGrid` already use it; ask only for a control of your own, and let the act decide.
- An `undefined` inside a `where` is refused with its path: leave the key out (`...(owner === undefined ? {} : { owner })`).
- Pass materialized clock values (`ctx.clock('day').today`, `ctx.clock('minute'|'hour').now`); store refuses relative clock variables in read predicates. Value positions accept `{ field: '<col>' }` or `{ var: 'actor.<name>' }` (`id`, `email`, `phone`, `visitor`, `instance`, `party`; `teams`/`team_tree` under `in` on a ref to `sys_team` only).
- Past states: `ctx.history` on pages, root `as_of` in server code. Root `as_of: 'approved'`, on a page or in server code, reads rows or an aggregate without what waits for approval: figures everyone shares (stock, budgets) read it, so a request moves only its own form.

## No N+1, transforms, writes & aggregates

- Batch lookups with `in` filters or nested relation layers — never mount per-row lookups or N+1 `ctx.query` loops (same-microtask reads batch automatically). Compute derived views with one read + a pure `src/lib` helper taking time as an argument.
- Every write verb takes an array. Commit parent+children via nested write layers, or multi-model writes in one atomic `ctx.act({ '<model>.<verb>': inputs })` map using `new_id(model)` to link upfront (separate acts in an automation are separate transactions).
- Select `revision` for audited update/delete targets (`{ target: row, set }` / `{ target: row }`). Acts yield `committed` or `pending_approval`; refusals/conflicts are typed failures.
- **Aggregates:** `{ by?, count?: true, sum?|avg?|min?|max?: [field], where? }` (`by` supports `{ day|week|month|quarter|year: field }`); page grouped buckets with `limit`/`after`.
- **Search:** `{ search: { <index>: input }, limit }` or `/semantic <text>` (hybrid vector top-K + FTS RRF).

## From a selection to a single change

Use the installed model types. For a model named `items` that allows edits to `note`, inside a server generator with a nonempty list of permitted IDs read `const { items } = yield* ctx.query({ items: { where: { id: { in: ids } }, fields: ['revision'] } })`. Check that every distinct requested ID is present and still eligible. Submit `yield* ctx.act({ 'items.update': items.rows.map(({ id, revision }) => ({ target: { id, revision }, set: { note } })) })` once. Inspect the outcome. A revision conflict calls for a new comparison. For a retried operation, supply its stable act key. Use the workspace’s actual names and policy.
