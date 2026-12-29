# Authoring in Foundry

Use the operations offered for this workspace. The current tool schemas define accepted arguments. Keep live changes behind human approval.

## Working tree

1. Read the affected files and consult `workspace_lang` for pinned types. Start with the smallest rule, its allowed and refused cases, and a check of the stored result.
2. Use `workspace_write` for a whole file, `workspace_edit` for an exact replacement, `workspace_patch` across files or `workspace_move` to rename. Omitting `to` deletes the file. Only install an exact dependency when needed.
3. Diagnose the affected files. For schema edits call `workspace_migrate({ generate: true })`, inspect the generated migration and fix any type refresh error. A separate `workspace_migrate({ checks })` runs migrations on a copy of live with SQL reads before and after. Keep migration and source changes together.
4. Run full `workspace_diagnose({})` (includes SQL & policy `EXPLAIN` proofs) and `workspace_verify({})` (manifest laws + bounded colocated `verify`-role specs under `src/service/**`) after the final edit. Wait for actual results. Reproduce the first failure or counterexample trace, fix its cause, then repeat both checks. `workspace_commit` checkpoints any state. Verify the committed head.

## Review

- `workspace_preview` builds committed edits on a copy. The smoke check covers up to 12 pages, or 60 with `full: true`. Inspect remaining paths, conditional controls and narrow layouts separately. Exercise preview effects with `workspace_try`.
- Inspect `workspace_history` and a preview's `workspace_logs`. Use only ledgers offered for the current actor. Reconcile unknown outcomes before retrying.
- With a clean tree and passing checks on the current head, ask for a merge via `workspace_merge({ commit, summary })`. Explain impact, risk and any uncovered behavior. Only pass destructive step IDs in `accept` after informed consent. A preview is optional for an ordinary merge. A repair agent must show its preview for independent review and cannot merge itself.
- `workspace_merge({ rebase: true })` replays commits without queuing a merge. Resolve conflicts, repeat verification, and seek review of the updated change. Confirm the live version after approval.

## Recovery

`workspace_revert` drops the named commit and its successors. Reverting the entire line also removes its preview data. For live rollback, select the full Version commit from history and request `workspace_rollback({ commit, summary })`. If the operation reports data loss, show the cutoff and wait for explicit acceptance before passing `discardData: true`. Verify restored data and source after the decision.
