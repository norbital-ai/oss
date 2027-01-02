---
name: data-modelling
agent: true
authoring: true
description: Add or change a model - fields, variants, relations, state, constraints, named queries, search and migrations.
---

1. Choose the smallest home for each thing and the one record that owns each fact: `authoring-tenant-workspace` → `references/model-boundaries.md`.
2. Store the fields that variants share once, and the rest as a discriminated `{ kind: 'union', by, arms }`, never as optional sibling bags beside an enum. Keep facts that are queried in declared fields.
3. Derive with `computed`, `sum`, `count` or a `transform`, and leave derived fields out of `create` and `update` `fields`.
4. Make derived records converge: recompute them from source rows on edit, delete, backdate and retry.
5. Declare native `constraints`, `state` edges, `indexes` and `computed` fields before callback code.
6. Declare every read as a named query and every write as a tree of columns. A business operation is an automation, never an action on the model.
7. Choose a readable `record_label` and only the search indexes people use.
8. For `-- step data:` write an idempotent `UPDATE` and check it on populated rows. Confirm that a variant change leaves no contradictory field or orphan link.

Kinds, relations and callbacks: `authoring-tenant-workspace` → `references/models-and-modeling.md`.
