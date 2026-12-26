---
agent: true
authoring: true
name: data-modelling
description: Route data modelling decisions - models, fields, layers, state, invariants, search, migrations.
---

## Protocol

1. Group variants that share identity, lifecycle and access. Store common fields once, and encode variant data with a discriminated `{ kind: 'union', by, arms }` instead of bags of optional sibling fields beside an enum. Use separate related models for independent lifecycles, permissions or reference targets. Keep queryable shared facts in declared fields.
2. One fact, one owner: store each fact once on the model whose lifecycle owns it (terms on the agreement, parties as refs, one hierarchy encoding, one-way refs, native history instead of revision fields) and derive the rest (`references/model-boundaries.md`). Partition user-authored inputs from server-derived fields: exclude derived fields from `create` and `update` `fields` and compute them in `computed`, `sum`/`count` or `transform`. Schema sharing does not obligate every target to render a view, and a timeline model never holds a redundant mirror summary.
3. Design closed, convergent systems: put calculation, allocation and transition rules in pure deterministic helpers beside the owning model (or `src/lib/<domain>/` when shared). Recompute derived records from canonical source rows on edit, delete, backdate and retry so state converges instead of drifting through incremental deltas or mirror flags.
4. Co-locate compound values: prefer built-in kinds (`period`, `money`, `state`, `count`, `file`) first, then reusable custom datatypes, never loose scalar pairs or unused speculative fields. Parse untrusted values into typed domain shapes once at the boundary.
5. Match storage to persistence semantics: inline parent-bound values; use owned child models (written atomically via nested layers or one `ctx.transaction`) when rows need identity, FKs or row queries; use append-only `locked` transactional ledgers with offsetting entries and derived balances for accounting or entitlement facts; keep supported variation in validated runtime configuration models.
6. Check shapes via `import('@norbital-ai/fuselage').ModelLiteral`, `Kind`. Declare native `constraints` (checks, `locked`, `no_overlap`, `unique`), `state` edges, `indexes` and `computed` fields before callback code.
7. Declare reads as named queries, the model's read API for pages, automations and Norbius alike: `queries: { default: 'all', board: { fields: [...], owner: { fields: ['name'] } } }`, one per purpose with joins declared there (`{ fields: { exclude: [...] } }` is a shorthand; absent `queries` stays unexposed) and writes as column trees (`fields: 'all' | { exclude: [...] }` auto-excludes `computed`/`seq`/`sum`/`count` and, on `update`, `owned` refs). Transforms validate and derive; declarative policy `where`/`refuse` runs natively without booting a guest isolate before `verdict` callbacks; batches commit whole. Business operations are automations.
8. Choose a readable `record_label` and only useful search indexes. When a schema change emits `-- step data:`, write an idempotent `UPDATE` backfill (with `is distinct from` or `not exists` guards) and prove it on populated rows. Verify round trips and confirm variant changes cannot leave contradictory fields or orphan links.

## Routing (`authoring-tenant-workspace`)

| Need | Reference |
| --- | --- |
| Model vs inline value, runtime configuration | `references/model-boundaries.md` |
| Field kinds, links, layers, locks, callbacks, search, syncs | `references/models-and-modeling.md` |
| Dates, periods | `references/dates-and-time.md` |
| Reads, batches, transactions | `references/data-access.md` |
| Seeds, migrations | `references/generated-and-build.md` |
