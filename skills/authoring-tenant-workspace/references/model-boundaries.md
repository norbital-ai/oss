# Model boundaries

Read before adding a model or field, splitting a catalogue, or designing something people configure. Not every noun or tab is a model.

## Choose the smallest home

Take the first that fits:

1. A value with built-in meaning (range, money, state, count, file): a built-in kind.
2. A figure that can be derived: a `computed` field, a `sum` or `count`, or a read with a pure function.
3. Variants that share a parent, a timeline and an actor: one model with a kind and a union value.
4. A compound value reused with its own validation or editor: a custom field.
5. Values born, edited and discarded with the parent: inline, with a stable key for each item that is referenced.
6. Rows that need references, row queries or edits of their own under a parent: an owned child model, saved with the parent.
7. Accounting, balance, inventory or entitlement: an append-only `locked` ledger with offsetting entries and a derived balance.
8. Variation people tune over time (rates, thresholds, rubrics, schemas): a validated configuration model with effective dates.
9. Its own identity, lifecycle, permissions, history or queries: a separate model, in the folder of the record that owns it. Moving the folder does not rename it.

Before inlining a child, confirm that no reference, approval, history or reuse is lost. Never replace a foreign key with a string that nothing checks. Make no model only to get a table editor.

## Store little

- Keep the latest state on its owner and roll a stream of readings into a bounded summary. Store an incident once, with a count and an end, never one row for each sample. Leave raw volume in the system it came from.
- Skip a write that changes nothing. Each one costs a history row and wakes an idle database.
- Cap arrays, round measurements to the precision people act on, and set a tight `max` on each file field: 5 MiB for photos, receipts and PDFs, up to 20 MiB for large media.
- Never store a figure that can be derived, a raw payload, or a field that no page shows, no rule reads and no write sets.

## One fact, one owner

Before adding a field, name the record that agrees, measures or decides its value.

- Agreed terms live on the agreement, not on the record it serves.
- A party or person is a ref to their record, never text beside a directory that holds them.
- A hierarchy is a parent ref or a path, never both. Two models refer to each other one way only.
- History is native: no revision fields, version counters or snapshot arrays. Keep a version label only where the business names its versions.
- A setting lives at one scope.

## Shape

- Match real cardinality. A parent with one primary artifact holds it as a field, and a breakdown derived from that artifact is one-to-one, shown inline.
- Priced or measured lines pick from a catalogue, and the server derives their units and labels. Never take a free-text code or unit.
- Decide for each parent and child whether they are one entity, edited in place with one Save, or independent, each with a list of its own.

## What people configure

- Source defines the types, the operations and the invariants. Records hold rates, formulas, schemas, prompts, templates and dates. Extend source when a need exceeds that language, never with a free code field or an untyped blob.
- Publish configuration through `state`, locks and policies, and snapshot it where a past result must be reproducible. Policies and approval routes stay in source.
- A schema's properties pick a field's kind by `format`. A `text` with `format: 'cel'` gets the formula editor. Evaluate a stored formula with `context`, `compile` and `evaluate` from `@norbital-ai/fuselage`, never with a parser of your own. Validate on the server whatever the form shows.
