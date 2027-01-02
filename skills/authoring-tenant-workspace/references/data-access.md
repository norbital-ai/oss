# Data access

Every read is `ctx.query.<model>({ name, … })`, the same on pages, in automations, in callbacks and in Norbius's scripts. Exact shapes: `import('@norbital-ai/fuselage').QueryRead<'<model>', '<query>'>` and `QueryRow<'<model>', '<query>'>`.

## Reads

- `name` is one of the model's declared queries. It alone fixes the row: its fields, `id`, `revision`, and the relations it joins. A joined ref holds its row, any other its id. `omit` leaves out a field, a relation or a field of one. Nothing is joined at the call: for another shape declare another query, named for its purpose.
- `where` may cross the relations the query joins (`is`, `some`, `none`, `every`, `count`). Leave an unused key out, never `undefined`.
- The answer is `{ rows, next, total }`, with `total` on the first page only. An `aggregate` without `by` answers its one row.
- Native views read the `default` query where the viewer holds it, else the first one they do.
- On a page set `limit` to what the screen shows. In server code leave `limit` out to get every row; past 10,000 the read is refused, never cut. Filter in the request, not in memory.
- For a large scan use `ctx.query.<model>(read, onBatch)`, which pages by id, keeps its place across a restart and writes each batch once. Never write a read or a write loop (`check/read-in-loop`, `check/write-in-loop`).
- Ask for several reads at once with `Effect.all`, which makes them one request. On a page give each its own binding.
- Find rows by a sync's delivery with `where: { $sync: { <sync>: { status } } }`, never by scanning them.
- Filter a period by an end (`from` and `to` of days, `start` and `end` of instants, an open end null) or whole (`contains`, `overlaps`, `contained_by`, `starts_within`, `ends_within`).
- Compare with another column by `{ field }`, and with the caller by `{ var: 'actor.…' }`.
- Search with `search: { <index>: <input> }`, and group an aggregate with `by`, a field or `{ day | week | month | quarter | year: <field> }`.
- Read past states with `ctx.history` on a page and `as_of` in server code. Pass `as_of: 'approved'` for every total, report, price or closing run over a model that holds writes for approval: a plain read includes what still waits.
- A page reads as its viewer, an automation with its policies, an effect as its writer. A transform or verdict reads the whole workspace.

## Live reads on a page

- Bind a read in `<script>`, one binding for each model, in `$derived` when its inputs change. Read `current`, `loading` and `error` in markup. `loading` is the first load, `current` the last good answer, `error` the latest failure. Never show a stale answer as a fresh total.
- Never read inline in markup (`check/inline-query`), copy an answer into `$state`, poll with a timer, or refetch from `$effect`. In a handler `await` the read once. In Effect code `yield*` it.
- Run a mutation with `run` or `fork` from `@norbital-ai/ui/effect`, and tie a DOM resource to its element with `attach`.
- `RecordShell`, `Form` and `ChildGrid` know what the viewer may do. For a control of your own ask with the read, `{ permissions: true }`, and let the write decide.

## Writes

- A write is `ctx.create.<model>([…])`, `ctx.update.<model>([{ target, set }])`, `ctx.delete.<model>([{ target }])` or `ctx.import.<model>({ rows, on_conflict })`: a whole list in one commit, never one row at a time.
- Commit a parent with its children through nested layers. `link` takes in a child the writer reads that has no parent yet, or that the writer may itself update.
- Writes of several models that must save together go in one `ctx.transaction([…])`, tied by `new_id(model)`. Two writes one after the other are two commits.
- Pass the row you read as the `target`: it carries the `id` and `revision`. A write answers `committed` or `pending_approval`. A refusal or a conflict is a typed failure: on a conflict read again and compare. A retried operation keeps its `key`.
- Type a batch with `CreateInput<'<model>'>` or `UpdateInput<'<model>'>`. Decode a text id once with `id_of(model)`, never by a cast. Set an optional ref to an id or `null`, or leave it out.
