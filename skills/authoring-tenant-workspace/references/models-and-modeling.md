# Models and modeling

Every field is required unless `optional: true`. Exact shape: `import('@norbital-ai/fuselage').ModelLiteral`, `Kind`.

## Field kinds

| Kind | Rule |
| --- | --- |
| `text` | `format`: `email` (case-folded), `phone`, `url`, `zone`, `markdown` (edited as it reads; `images: '<many file field>'` stores pasted pictures there), `cel`; `many`; `translate: true` on a plain text keeps it in every language of the workspace (`references/internationalization.md`) |
| `int`, `number`, `decimal`, `money` | `decimal`/`money` are exact (Effect `BigDecimal`, never floats); `money` rounds to currency minor unit unless `scale` |
| `currency`, `bool`, `point`, `vector` | `point` `{ lat, lng }`; `vector` `dim` ≤2000, `metric` |
| `date`, `instant`, `time`, `period` | see `references/dates-and-time.md`; `instant` named `*_on`/`*_date` is refused |
| `enum`, `state` | `enum`: `values`, `many`, `transitions`; `state`: `initial`, `states: { s: { to, stamp? } }` (edit exceptions via `locked` constraint) |
| `seq` | patterned number, never reused; `{yyyy}` in workspace zone; `per` scope; `start` floor |
| `sum`, `count` | roll-ups over relationship `inverse`, optional `where` |
| `json`, `file`, `custom` | `json` typed by `shape`; `file` requires `accept` + `max` (≤20 MiB); `custom` `of` workspace or built-in datatype |

- Common keys: `optional`, `default`, `hidden`, `many`, `was` (rename-safe). System columns (`id`, `revision`, `created_at`, `created_by`, `updated_at`, `updated_by`) are reserved. No inline `label`/`help` (use message catalog).
- Date/instant defaults accept `{ var }` clocks; ref defaults accept `{ var: 'actor.id' | 'actor.party' }`.
- `record_label`: pure CEL over own fields (materialized as `fus_record_label` and text-indexed automatically) or one-hop single-target `ref` fields (resolved at read time from the query read; its unscoped text is kept for search and text-indexed, each reader matching only the label it reads; no clocks; use conditionals for optionals and `string()` for numbers); queries must expose its dependencies or UI falls back to UUID.

## Relations, constraints & layers

- Foreign key: `{ kind: 'ref', to, inverse, optional?, owned?, on_delete?, where?, default? }` (`to` array = polymorphic; two refs on a join model = M:N). `on_delete`: `restrict` (default), `cascade`, or `set_null` (optional only); owned refs cascade.
- Named `constraints`: `unique` (array; one `import_key: true` enables `import`), `check`, `no_overlap` (periods), `locked` (`except` lists editable fields; blocks all writers including admins; own direct fields only; children need own lock), optional `message: '<catalogue key>'`. `computed` lives on fields.
- `queries`: the model's named reads, the only shapes anything reads it in. Each is a `{ fields, <rel>: { ... } }` tree whose relations come with every row; shorthands `queries: { default: 'all' }` and `<name>: { fields: { exclude: [...] } }` (absent `queries` keeps the model unexposed; a narrower audience or a heavy list gets a narrower query). `create`/`update`: column trees (`fields` array or root shorthands `'all'` / `{ exclude: [...] }`, auto-excluding `computed`/`seq`/`sum`/`count` and, on `update`, `owned` refs; plus nested many-relation layers up to 5 levels, `transform`, `effect`; `create.filled` marks transform-filled fields). Updates name explicit child ops `{ create, update, delete, link, unlink }` (nothing deleted by omission). Root model's policies govern every layer. Policies that read the same queries share those grants by spreading one constant (`grants: { ...reads, orders: { create: {}, update: {} } }`).
- `erase: { fields: [...] }`: only on a model whose records hold personal data a law may require erasing (a customer under PDPA or GDPR); records otherwise belong to the workspace and are archived, never erased. `fields` are its personal stored values (no single `ref`, `seq`, roll-up, `state` or computed field). `<model>.erase` takes `{ target }` (a row or rows) to remove them with every revision of their history, or `{ target, set }` to overwrite some of `fields` and purge their earlier values; it runs no transform, verdict or effect, is never held for approval, and only anonymises a `locked` record. An administrator erases, and so does a holder of a policy's `erase: {}` grant on the rows that policy reads; `ctx.catalog?.<model>?.erase` says whether the viewer may.

## Write callbacks, operations & search

- Create/update `transform(changes, ctx)` receives `{ before, set, after, changed }` (`after` has `set` applied; read `c.after.x`, never `c.set.x ?? c.before.x`). Return sets in order or `{ sets, with, on_approved }`; delete transforms receive `before` and return void or `{ with, on_approved }`.
- `with`/`on_approved` carry storage writes `{ [model]: { create?, update?: [{ target, set }] } }` (no target transforms/verdicts/effects/triggers; native constraints/locks/history apply). Final approval reruns the transform as the reviewer (`ctx.approving`). Updates replay with an empty `set` and identical `before` and `after`. Recompute lookups from the held row even when nothing changed. Compare current evidence with the reviewed proposal. Refuse a changed basis and require fresh review. Preserve the return shape. The replay does not apply replacement sets. Only `on_approved` writes then, plus `with` for held deletes.
- Batch lookups in ≤2 reads per chunk. `as_of: 'write'` includes the rows being written. `as_of: 'approved'` excludes held writes (pages may read it too). Chunks of up to 1,000 rows share one transaction. Budget 3s CPU per callback. Keep model logic near `+model.ts` and shared helpers in `src/lib/`.
- Business operations are automations (`+<model>_<op>.automation.ts`) taking `{ kind: 'rows', of: '<model>' }` inputs; no named model actions or public upserts.
- `indexes`: `{ text: [...] }`, `{ semantic: { fields, model, dim } }`, `{ on: [...] }`, or custom vector (`description`, `dim`, `metric`, pure `vector`, `input`, `probe`, optional `rerank`, `candidates` 1–16).

## Syncs, notices & custom fields

- `+<sync>.sync.ts` beside `+model.ts`: `sync('<model>', '<sync>', { ... })`.
- **Remote sync:** `with: '<integration>'`, required `policies` (no `actor.*` except `actor.instance`), optional partitions (how often it is read is the integration's `every`), `read` (`rows` with `$id`/`$version`/`$deleted`, `cursor`, `more`), batched `write: function* (changes, ctx)` returning positional `SyncWriteAck[]` (`{ id, $id, $version? } | null` per change). The engine handles no-echo, FIFO batches (default 100, max 500), backoff, approvals, rollback, dead letters and fan-out. Declare `http.idempotent_writes: true` only when the provider deduplicates every HTTP sync mutation by `Idempotency-Key` throughout the retry window. Otherwise send the change’s `$key` as the provider’s client reference. On `reconcile`, only GET is allowed. Check the committed status and payload, then return `{id: row.id, $id, $version, $receipt}` using the remote ID, version and echoed key from one journal entry. Leave uncertain results for review.
- **File sync:** `with: 'file'`, `parser` (or custom IANA `type`/extensions/generator), optional schema/context; runs under caller's grants/scope; one refusal rolls back the file. `read` reports every problem of the file at once as `findings` (`{ at: r.$at, field, message, severity }`, `message` a message key or `msg(key, values)` as a notice's title), so a person fixes the sheet in one pass; `ctx.refuse(key, { row, field })` stops at the first, at `records[row]`. A `text` column reads an xlsx cell formatted as a date or a time as written (`2026-03-26`, `08:00`, `2026-03-26 22:00`), a plain number as its digits.
- Per-verb `effect` sends custom notices via `ctx.notify`; PDFs of records use `ctx.convert.record`.
- `custom_field({ description, shape, validate? })` + optional light `+renderer.svelte` (`{ view }` with `on_change`).
