# App structure

Which primitive serves which job, and where each thing goes on a page. Settle the mental object and the flow with `product-ux` first. Exact props: `workspace_lang` and `fuselage-contract` `page.md`.

## One primitive, one job

Take the simplest native primitive that fits. Add custom UI only where its contract falls short.

- **A register or the list of a root entity:** `Table` or `Board`. Owned children stay inside the root's record, never on pages of their own.
- **One continuous surface of work** (a map, a schedule, a live view with its stages): `Split` around one canvas that switches modes, with intake and exceptions beside it.
- **Entity by date:** `DateMatrix`, which brings range fill, paste, locks and a phone layout.
- **One record, for entry or as a hub:** `+representation.svelte` inside `RecordShell`.
- **A parent and the children that make one entity:** `ChildGrid save="parent"`, or a matrix through `Form` `writes`. One entity, one Save: never a nested table that opens child sheets, or a write for each row typed.
- **A dated series, effective history or change log:** `Timeline`.
- **Structured values and runtime JSON Schemas:** `StructuredData`, edited inline. Write a `+renderer.svelte` only when the domain earns a richer control, composed from the same primitives.
- **Model actions, exports and file syncs:** the toolbar's actions menu.

Keep a component or helper beside the one surface that owns it: the custom field, the representation or the page. Shared UI goes in `src/lib/`. A file with `server` in its name or folder, and any declaration file, cannot be imported by a page except by `import type`.

## Page, toolbar and actions

- A model page is its view, with no heading card, paragraph or button row above it. `+app.ts` owns the app's title, description, icon and banner.
- Show at most one `Table` or `Board` in a view (`check/single-data-view`). A workbench may pair one canvas with one side panel. A view of your own over a model goes in `CustomView`, which brings the toolbar, file syncs and New.
- The toolbar is one row that never wraps: title, the ⓘ `description`, search, filter and the actions menu on the left, then `toolbar.trailing` and New on the right. `AppShell` `title` names the browser tab; a person sees it only on a visitor's page, so the view's title stays in the toolbar.
- `AppShell` `actions` holds the page-wide scope that every tab reads. `toolbar.trailing` holds a scope or period of this view alone, or the switch between its modes, and `toolbar.controls` its display choices. The totals of a `Table` or `CustomView` go in `summary`, directly under the toolbar. Never stack a scope bar, a figure strip and a nearly empty toolbar.
- `where` fixes what a view shows, and `initial_filter` is a default the person may change.
- `toolbar.actions` holds the model's own actions and reports. Sync now, Import, Export and Template join it from the syncs. Selecting rows brings up Edit, Delete and the actions with `requires_selection`. `toolbar.context` gives a file sync its scope. Never add a loose export or batch button. A large or multi-file export is a file sync, never a loop of downloads.
- An action's `run` returns nothing, an Effect, a write or `ctx.run`, and the menu shows its progress and outcome. A standalone button runs through `use_act(ctx)`, and a whole chain is one Effect passed to it. A chain that starts a job itself calls `follow_run(ctx, handle)` after it. Never build your own busy state, toast or watcher for a run.
- Print a failure as it is: `.error.message` is already written for the person. Never map error tags to text.

## Tabs and tables

- Use `Tabs` or `TabStrip`, two levels at most, each tab one concern with a title and an icon. Set `keep_alive` on a tab with a form or a heavy viewer. No tab exists only to hold one file.
- Use `Table` for every list, review matrix and inline-edited set. For a local array that needs search, filter, sort or export, leave out `controlled` and `embedded`. A controlled table declares each column's `kind`, `align: 'end'` on numbers and one money column for each amount (`check/controlled-table-kinds`).
- A click opens the row. Turn on `inline_edit` only for frequent tabular entry, never for a triage queue, a ledger, a portal or fields that depend on one another.
- Selected cells total only through `selection_matrix_aggregation`: money by currency, quantities by unit.
- Show a row's own lines in `row_detail` with `NestedTable`, flush under the row, with no empty header above and no column that repeats the row.
- Rows are one line. Cells hold no links or buttons; operations on a row are its `actions`. `fit_content` suits a short table that shows all its rows.
- A board's cards hold one or two lines. Pass `lanes` when the values are known.
- A list paired with a picture of the same records shares one selection: `on_open` selects, `row_class` marks, and `actions` carries Open. The picture shows the selected record and reports a clear. A row with nothing to show opens normally.
- Say what an empty view is for, and how to start, with `EmptyState`.

## Record hub

- `RecordShell` owns the header, the footer and the scrolling body. Single-record actions go through `record_actions`, in the header beside History with the native Delete. The footer is one row for the record's own decisions, with an optional short status through `footer`.
- A new record and an edit save themselves as a local draft from the first change, and the draft stands at the top of its list. Add no "Save as draft".
- A create that an automation performs is `create={{ label, disabled, pending, run }}`. `create={false}` shows that there is nothing to create yet.
- Tabs divide the record's concerns. The record's own tab holds its identity. A field that belongs to another tab renders there, in an update `Form` with `id={record.id}`, and shares the one draft and Save.
- Settings and single records use `RecordShell` too, with `header={false}` inside a page, never a bare `Form`.
- Once a model has a representation, it decides which fields show. Hide the parent the view is scoped to, lock the keys its context fixes, and scope each dependent `Picker` by the resolved parent. Opened out of that scope, a create offers the parent's picker and a record names the parent in `subtitle`.

## Forms

- Put a field beside the decision it informs, and the standalone ones in one compact grid before the first section.
- Group by task in `Section`s with an icon, each of two or more controls or one large one. Use `<Grid minimum="compact">` for short fields: `Form` with children has no grid of its own, and `Grid` alone defaults to wide cards. Scalars come before wide fields. Keep the order the same in create, edit and read. Create shows only what the record needs to start, in the same sections.
- Never repeat a field, or a section's title inside it. Collapse an optional group with `default_open={false}` and a `summary`, never one that holds a required choice. Never nest accordions. In a stepped form keep every step's fields mounted.
- Wrap a control outside `Form` in `FieldControl` with its label, help and error.
- `readonly` means that the viewer may not edit, `disabled` that the control is unavailable for now. Keep the `Field` of a value the viewer may not read: it shows as redacted and holds its place.
- Show a derived field only when it has a value, read-only. Allocate routine codes on create. Hide sync and system fields.
- On a record with variants, switch by `SegmentedControl` and show only the active variant's fields. Pick a place, a time range or a part of a drawing with a picker of its kind, never a raw id, an array editor or two paired inputs.
- Review a proposal before generating from it in one place: a step header, sections with live counts, and `RunStatus` for the job.

## Walkthrough landmarks

1. Each page declares `landmarks` for what a newcomer needs: its table or board, create, import, and any selection the page needs first, marked `scope: true`. `label` is a message key that says what the control leads to.
2. `model` and `access` hide a landmark from anyone who cannot use it. `toolbar` names the view whose actions menu holds it.
3. A view and a tab strip take their key as the `landmark` prop, and the view's New button and actions menu follow as `<key>:new` and `<key>:actions`. An item of `toolbar.actions` takes its key as `landmark` too. Anchor any other control once with `{@attach ctx.ui.landmarks?.anchor('<key>')}`, on a visible element with a box.
4. Keep a landmark in sight: one the page hides pauses the walkthrough, and one missing or mounted twice is skipped.

## Printable reports

- Keep what the governing standard requires (metadata, provenance, logs, sign-offs) on the records it concerns. Keep layouts as versioned template records that lock when published, with Open and Revise.
- Render with `ctx.preview_pdf` in a `Dialog` with `PdfPreview`, which shows the wait, the failure and the pages. It needs `convert: { to: ['pdf'] }` in `+workspace.ts`. Offer the language and the template beside it.

## Charts and runs

- A chart answers a stated decision from aggregates, never from a page of rows. Give it a panel of 16 to 20 rem, in the tab of the concern it measures (`check/chart-viewport`). Series with one unit share one chart.
- Follow a job with `RunStatus` and a record's jobs with `RunsFor`.
