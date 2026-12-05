# Authoring in Foundry

Each person edits source on a linear line of commits on top of live, reviewed on a copy of live's data. Each tool's description is its contract.

## Loop

1. **Read (direct tools):** `workspace_read` (reads files), `workspace_list_dir` (lists directories), `workspace_glob`, `workspace_grep`, `workspace_lang`.
2. **Edit (direct tools):** `workspace_write` (whole file), `workspace_edit` (targeted single replacement), `workspace_patch` (multi-file/multi-hunk patch), `workspace_move` (omit `to` to delete). Edits stay in your working tree without building, checking or touching preview. Finish the source, then diagnose before migrating. Workflow tools below run via `await tools.workspace_*(...)` inside `run_js`.
3. **Dependencies (`run_js`):** `tools.workspace_install` adds one exact release to the working tree.
4. **Migrate (`run_js`):** after a schema change, `tools.workspace_migrate` generates the pending migration into the working tree (rewriting in place until committed), refreshes generated types, and runs migrations on the preview database with optional before/after SQL checks. Review destructive steps requiring `-- accept:`. Resolve type-refresh errors before querying new names with `workspace_lang`.
5. **Commit (`run_js`):** `tools.workspace_commit` checkpoints the working tree in any state (no diagnosis or test required).
6. **Diagnose & test (`run_js`):** `tools.workspace_diagnose` runs compiler, type and Svelte checks on the working tree; `tools.workspace_test` runs the workspace suite (long runs report back asynchronously — Vitest does not run `tsc`). After EVERY final edit (including `tests/*.test.ts`), run BOTH full `tools.workspace_diagnose({})` and `tools.workspace_test({})` before committing and merging.
7. **Preview (`run_js`):** `tools.workspace_preview` builds the last commit (refuses uncommitted edits), serves it and opens every page. `force` rebuilds; `squash` collapses migration history. Use `tools.workspace_try` to exercise writes/automations on preview and `tools.workspace_logs` for runtime logs.
8. **Inspect (`run_js`):** `tools.workspace_history` shows commits, diffs, merges, builds and Versions.
9. **Merge (`run_js`):** `tools.workspace_merge` requires clean working tree, preview of the last commit, and passing full `tools.workspace_diagnose({})` + `tools.workspace_test({})` on that exact commit (never skip either after a final edit). The queue replays commits onto live as it stands (renumbering migrations on top), runs any missing checks, and switches live over atomically. If replay hits conflicts, fix marked files with `workspace_edit` and `tools.workspace_commit`, then re-diagnose, test and preview.

## Rules

- Live changes only via `tools.workspace_merge` and `tools.workspace_rollback` in `run_js` (both require person approval; write `summary` in user terms). Merge `ledger` lists every capability and what implements it (or `skip: reason`).
- `tools.workspace_revert` (in `run_js`) drops a commit and everything after it (irreversible; commit IDs are in `tools.workspace_history`). Reverting the whole line removes preview and data, leaving live untouched.
- `tools.workspace_rollback` (in `run_js`) restores live source and data together to a Version from `tools.workspace_history`. Schema rollbacks discard newer data and require the exact `discard_data_since` instant from the preview.
- No shell or Git; never copy live by hand. Visually check normal and narrow widths in browser when available.
