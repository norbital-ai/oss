# Foundry

Tool schemas say what each operation accepts. The order of work is in `fuselage-primer`.

## Working tree

- `workspace_write` a whole file, `workspace_edit` an exact replacement, `workspace_patch` across files, `workspace_move` to rename, or to delete without `to`.
- `workspace_migrate({ generate: true })` writes the next migration. `workspace_migrate({ checks })` runs the migrations on a copy of live with reads before and after.
- `workspace_commit` keeps any state, passing or not. Both checks must pass on the commit that merges.

## Preview and merge

- `workspace_preview` builds the commits on a copy of live. Its smoke check opens up to 12 pages, 60 with `full: true`. Inspect conditional controls, narrow layouts and remaining pages yourself, and effects with `workspace_try`.
- `workspace_logs` reads a preview's log, `workspace_history` the commits.
- Pass a destructive step in `accept` only after the person agrees to what it removes. An ordinary merge needs no preview.
- `workspace_merge({ rebase: true })` replays the commits on live without asking for a merge. Resolve the conflicts, run both checks again, and ask for a fresh review.

## Recovery

- `workspace_revert` drops the named commit and every one after it. Dropping them all removes the preview's data too.
- `workspace_rollback({ commit, summary })` returns live to an earlier version from its history. When it reports that data would be lost, show the cutoff and pass `discardData: true` only after explicit acceptance. Verify data and source afterwards.
