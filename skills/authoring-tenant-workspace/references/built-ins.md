# What the platform already renders

Configure these before building anything. Where each goes on a page: `references/app-structure.md`. Exact props: `workspace_lang`.

- **Table and board:** search (from text `indexes` and `record_label`), filter, sort, columns, paging, footer, empty states, selection with bulk Edit and Delete, cell selection with copy, drafts and approval marks, New for whoever may create, and the record opening on a click. `toolbar.export` adds a CSV where no file sync gives one.
- **Record:** state, lock, approval decisions, a step that no one can decide, actions, history with restore, runs, drafts, and refused saves shown at the field and beside the footer's buttons. What an open request changed shows where it stands. Grants, state edges, transitions and constraints apply by themselves. Author no alert, badge or panel for any of these.
- **Kinds:** every field kind displays and edits itself. Enum and state words come from the message catalogue (`enum_text`), never from a map of your own.
- **Logs:** `LogViewer` from `@norbital-ai/ui/logs`.
- **Platform screens:** approvals, personal and organization settings, connections, secrets, policies, runs, logs, audit, people, memory, alerts, the finder, Foundry and device setup. Never rebuild one or its pairing and health.
