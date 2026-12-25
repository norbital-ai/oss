---
agent: true
authoring: true
name: data-modelling
description: Route data modelling decisions - models, fields, layers, state, invariants, search, migrations.
---

## Protocol

1. Group variants that share identity, lifecycle and access. Store common fields once. Choose a discriminator and typed variant data when constraints allow it. Use separate related models for independent lifecycles, permissions or reference targets. Keep queryable shared facts in declared fields.
2. One fact, one owner: store each fact once, on the model whose lifecycle it belongs to (agreed terms on the agreement, parties as refs, one hierarchy encoding, refs pointing one way, native history instead of revision fields), and derive the rest (`references/model-boundaries.md`). Schema sharing (such as a polymorphic ref) does not obligate every target to render a view, and a timeline model never takes a redundant mirror summary field.
3. Co-locate compound values: prefer built-in kinds (`period`, `money`, `state`, `count`, `file`) first, then reusable custom datatypes — never loose scalar pairs or unused speculative fields.
4. Match storage to persistence semantics: inline parent-bound values; use owned child models (written atomically via nested layers or one `ctx.transaction`) when rows need identity, FKs or row queries; use append-only `locked` transactional ledgers with offsetting entries and derived balances for accounting/entitlement facts; keep supported variation in validated runtime configuration models.
5. Check shapes via `import('@norbital-ai/fuselage').ModelLiteral`, `Kind`. Declare native `constraints` (checks, locks, `no_overlap`, `unique`), `state` edges, `indexes` and `computed` fields before callback code.
6. Declare reads as named queries, the model's read API for pages, automations and Norbius alike: `queries: { default: 'all', board: { fields: [...], owner: { fields: ['name'] } } }`, one per purpose, joins declared there (`{ fields: { exclude: [...] } }` is a shorthand; absent `queries` stays unexposed) and writes as column trees (`fields: 'all' | { exclude: [...] }` auto-excludes `computed`/`seq`/`sum`/`count` and, on `update`, `owned` refs). Transforms validate/derive; declarative policy `where`/`refuse` runs natively without booting a guest isolate before `verdict` callbacks; batches commit whole. Business operations are automations.
7. Choose a readable record_label and only useful search indexes. Verify migration and round trips across variants. Check that changing a variant cannot leave contradictory fields or orphan links.

## Routing (`authoring-tenant-workspace`)

| Need                                                        | Reference                           |
| ----------------------------------------------------------- | ----------------------------------- |
| Model vs inline value, runtime configuration                | `references/model-boundaries.md`    |
| Field kinds, links, layers, locks, callbacks, search, syncs | `references/models-and-modeling.md` |
| Dates, periods                                              | `references/dates-and-time.md`      |
| Reads, batches, transactions                                | `references/data-access.md`         |
| Seeds, migrations                                           | `references/generated-and-build.md` |
