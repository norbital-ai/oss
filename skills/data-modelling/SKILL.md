---
agent: true
authoring: true
name: data-modelling
description: Route data modelling decisions - models, fields, layers, state, invariants, search, migrations.
---

## Protocol

1. Group variants that share identity, lifecycle and access. Store common fields once, and encode variant data with a discriminated `{ kind: 'union', by, arms }` instead of optional sibling bags beside an enum. Use separate related models for independent lifecycles, permissions or reference targets. Keep queryable shared facts in declared fields.
2. One fact, one owner: store each fact once on the model owning its lifecycle (terms on agreements, parties as refs, one hierarchy encoding, one-way refs, native history instead of revision fields) and derive the rest (`references/model-boundaries.md`). Exclude server-derived fields from `create`/`update` `fields` and compute them in `computed`, `sum`/`count` or `transform`. Timeline models never hold redundant mirror summaries.
3. Design closed, convergent systems: put calculation, allocation and transition rules in pure zero-dep services (`src/service/<domain>/+service.ts`) beside colocated `+verify.tla.ts` specs. Recompute derived records from canonical source rows on edit, delete, backdate and retry so state converges instead of drifting.
4. Co-locate compound values: prefer built-in kinds (`period`, `money`, `state`, `count`, `file`), then custom datatypes, never loose scalar pairs or unused fields. Parse untrusted values into typed domain shapes once at the boundary.
5. Match storage to persistence semantics: inline parent-bound values; use owned child models (written atomically via nested layers or `ctx.transaction`) when rows need identity, FKs or row queries; use append-only `locked` ledgers with offsetting entries and derived balances for accounting or entitlement facts; keep variation in validated runtime configuration models.
6. Check shapes via `import('@norbital-ai/fuselage').ModelLiteral`, `Kind`. Declare native `constraints` (checks, `locked`, `no_overlap`, `unique`), `state` edges, `indexes` and `computed` fields before callback code.
7. Declare reads as named `queries` (`{ default: 'all', board: { fields: [...], owner: { fields: ['name'] } } }`; `{ fields: { exclude: [...] } }` shorthand; absent `queries` stays unexposed) and writes as column trees (`fields: 'all' | { exclude: [...] }` auto-excludes derived fields and `owned` refs on `update`). Transforms validate and derive; declarative policy `where`/`refuse` runs natively without booting a guest before `verdict` callbacks; batches commit whole. Business operations are automations.
8. Choose a readable `record_label` and only useful search indexes. On `-- step data:`, write an idempotent `UPDATE` backfill (`is distinct from` / `not exists`) and verify on populated rows. Confirm variant changes leave no contradictory fields or orphan links.

## Routing (`authoring-tenant-workspace`)

| Need                                                        | Reference                           |
| ----------------------------------------------------------- | ----------------------------------- |
| Model vs inline value, runtime configuration                | `references/model-boundaries.md`    |
| Field kinds, links, layers, locks, callbacks, search, syncs | `references/models-and-modeling.md` |
| Dates, periods                                              | `references/dates-and-time.md`      |
| Reads, batches, transactions                                | `references/data-access.md`         |
| Seeds, migrations                                           | `references/generated-and-build.md` |
