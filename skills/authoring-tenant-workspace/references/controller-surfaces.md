# Entity-scoped and effective-dated pages

- **One scope, shared:** sibling pages of one entity or period share one read, in a `.svelte.ts` the app group owns, and one picker in the header that defaults to the first row in force. Loading is not empty. An overview across entities shows counts for each, never one mixed series.
- **Every sibling is scoped:** filter its table or board by `where`, and open create with the scope's ref in `values`.
- **Effective dates:** open a list on what is in force, through an `initial_filter` the person can change, never a fixed `where`.
- **One home per model:** never mount one model's table in two apps, or repeat a child's children on the grandparent. Master data, rules and templates that change rarely move to configuration. Owned children stay in their parent's record.
- **Labels:** `record_label` names a record everywhere, and relation columns and pickers resolve it. Never copy it into a field or show an id. Show `—` for what does not resolve.
- **Your own transition button:** tell `committed` from `pending_approval`, stay blocked while the form has unsaved edits, and keep a refused edit in the draft.
