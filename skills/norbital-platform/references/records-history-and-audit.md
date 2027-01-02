# Records, history and audit

- **System columns:** `id` (UUIDv7), `revision`, `created_at`, `created_by`, `updated_at`, `updated_by` are read-only. A write against a stale revision answers `conflict`.
- **History is always on:** one revision for every committed change, pruned to about 256 a row. Read it with `ctx.history`, or with `as_of` in server code. It needs a query grant with `history: true` on a row the reader still sees. An administrator, or a holder whose history grant has no `where`, also reads a deleted record's history, until it is pruned or erased.
- **Restore** is a guarded update that appends a revision. It never rewinds the database, and never restores a deleted row, an owned child or a derived field.
- **Records belong to the workspace.** They are archived or deleted, a member who leaves is archived, and only a model that declares `erase` can have personal data erased (an author declares it in source). Deleting a whole workspace is a separate host action.
- **Audit** covers 30 days and is read by administrators. An unavailable audit is an error, never an empty one.
- **Logs** live in the host, not in a model. A refused read is logged as `read.refused` with its caller, model and query.
- A write shows at once and rolls back when it is refused or conflicts. Deciding an approval grants no ordinary access to its records.
