# Models

Every field is required unless `optional: true`. Exact shapes: `import('@norbital-ai/fuselage').ModelLiteral`, `Kind`, and `fuselage-contract` `model.md`.

## Field kinds

- **Text:** `text` with `format` (`email`, `phone`, `url`, `zone`, `markdown`, `cel`), `many`, and `translate: true` (`references/internationalization.md`).
- **Numbers:** `int` and `number`. `decimal` and `money` are exact: they read and write as strings, and compute with Effect `BigDecimal`, never floats.
- **Time:** `date`, `instant`, `time`, `period` (`references/dates-and-time.md`). Never name an instant `*_on` or `*_date`.
- **Choices:** `enum` with `values` and optional `transitions`. `state` with `initial` and its `states`, each with its `to` and an optional `stamp`.
- **Numbering:** `seq`, never reused. Its pattern takes one `{0…}` counter with `{yyyy}`, `{yy}` and `{mm}`; `per` gives each scope its own.
- **Roll-ups:** `sum` and `count` over a relation's `inverse`, with an optional `where`.
- **Structures:** `json` typed by its `shape`, `custom` of a custom field, `file` with `accept` and a `max` up to 20 MiB.
- **Others:** `currency`, `bool`, `point`, `vector`.

Common keys are `optional`, `default`, `hidden`, `many`, and `was` for a rename that keeps its data. A default may be a clock on a date or instant, and the actor or their party on a ref. System columns are reserved.

`record_label` is a pure expression over the model's own fields or fields one link away. Every query must carry what it uses. Guard an optional field with a conditional and wrap a number in `string()`; otherwise the label falls back to the id.

## Relations and constraints

- `{ kind: 'ref', to, inverse, on_delete?, owned?, where? }`. A list in `to` is a link to one of several models, and a model with two refs joins many to many. One-to-many needs only the child's ref. `on_delete` is `restrict` by default, `cascade`, or `set_null` on an optional ref. An owned ref cascades.
- `constraints`: `unique` (with `import_key: true` on the one that `import` matches by), `check`, `no_overlap` for periods, and `locked`, which stops every writer, administrators included, except on the fields in `except`. A child needs a lock of its own. Give each a `message`.

## Reads and writes

- `queries` are the only shapes anything reads the model in. Each names fields and the relations that come with every row. A model without `queries` cannot be read. Give a narrower audience or a heavy list a narrower query.
- `create` and `update` name their `fields`, as a list, `'all'` or `{ exclude }`, and nested layers for children. Derived fields are left out. Name what a `transform` fills in `create.filled`.
- An update names what it does to children: `{ create, update, delete, link, unlink }`. Nothing is deleted by being left out.
- `erase: { fields }` belongs only on a model whose records hold personal data that a law may require erasing. `fields` are its personal values. `<model>.erase` removes a record with its whole history, or with `set` overwrites those fields and purges what they were. It runs no callback and waits for no approval. An administrator may erase, and a holder of `erase: {}` on the rows they read. Everything else is archived.

## Write callbacks

- `transform(changes, ctx)` gets `{ before, set, after, changed }` for each row and returns the sets in order, or `{ sets, with, on_approved }`. Read `after`, never `set` or `before` in its place. A delete's gets `before`.
- `with` and `on_approved` carry plain writes to other models: constraints, locks and history apply, callbacks and triggers do not.
- A held write is transformed again at its final approval, with `ctx.approving`, an empty `set`, and `before` equal to `after`. Look everything up again from the held row, and refuse when the basis has changed since the review. That replay changes no field; only its `on_approved` writes, and a held delete's `with`.
- Read at most twice for a whole batch, which may be 1,000 rows. `as_of: 'write'` sees the rows being written, and `as_of: 'approved'` leaves out held ones. A callback has 3 s of CPU.

## Search

- `indexes`: `{ text: [...] }` for words, `{ semantic: … }` for meaning (refused to a caller who cannot read every field it covers), `{ on: [...] }` for a filter or sort the platform does not index by itself, or a custom vector with its own `vector`, `input` and `probe`.

## Syncs

- **Remote:** `sync('<model>', '<sync>', { with: '<integration>', policies, read, write? })`. `read` returns `rows` with `$id`, `$version` and `$deleted`, a `cursor`, and `more`. `write` answers one acknowledgement for each change, in order. Batching, retries, approvals and echoes are handled for you. Declare `http.idempotent_writes: true` only when the provider itself deduplicates by `Idempotency-Key`. Everything else: `integration-sync`.
- **File:** `with: 'file'` and a `parser`. It runs with its caller's grants, and one refusal rolls the whole file back. Report every problem at once as `findings`, each at its row and field, so that a person corrects the sheet in one pass. A `text` column takes a date or time cell as it is written.

## Custom fields

- `custom_field({ description, shape, validate? })`, with an optional `+renderer.svelte` that shows its `view` (`CustomFieldView`) and, in `edit` mode, reports through `view.on_change`. `validate` is pure and reads nothing: check against other records in the write callback.
