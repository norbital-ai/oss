# App structure

Which primitive serves which job, and where each thing goes on a page. Principles: `product-ux`. Exact props: `workspace_lang`. Layout mechanics: `references/layout-and-scrolling.md`.

## Primitive taxonomy (one primitive, one role)

Apply the `product-ux` mental model first (mental object, human vs. machine boundary, loop vs. cadence split, bulk & exception flows), then pick the simplest native primitive that fits; add custom UI only where a primitive's contract falls short.

| Data / job | Primitive | Notes |
| --- | --- | --- |
| Standalone register or root entity list | `Table` or `Board` | Owns the list, search, filter, sort, paging and bulk selection. Keep owned children inside the root's `RecordShell`, not extra sidebar pages. |
| Continuous operational surface (spatial, temporal, live + stage) | `Split` (`Map` / `DateMatrix` / domain canvas + inline mode/panel) | One shared canvas switching modes (e.g. Live/Read vs. Edit/Plan) or domain lenses, with bulk intake, engine compute, and inline proofs/exceptions. |
| Entity × Date operational grid (rosters, pricing floors) | `DateMatrix` | Owns 2D range fill, Excel TSV paste, locks, grants, and mobile day-strip reflow. |
| Model actions and exports (reports, bulk runs, file syncs) | Toolbar actions menu (`toolbar.actions` + native file syncs) | The one home for model operations; never loose export or batch buttons in a representation. |
| One record: data entry or entity hub | `+representation.svelte` inside `RecordShell` | Lifecycle moves go in `RecordShell` `actions` / `footer_actions`; child models mount in record tabs. |
| Parent and owned children forming one entity | In-place matrix (`ChildGrid save="parent"`, or an editable matrix via `Form` `acts`) | One entity, one Save: never a nested `Table` opening child sheets, never per-row immediate `ctx.act()`. |
| Dated series, effective-dated history, change logs | `Timeline` from `@norbital-ai/ui` | The same primitive `RecordShell` History and `ApprovalPanel` use; never a generic table or a per-template layout. |
| Structured objects and runtime JSON Schemas | `StructuredData` (default) or custom `+renderer.svelte` (when domain UX earns it) | Keep workspace UI uniform and predictable: `StructuredData` handles separated flat blocks, nested tables, unions, and runtime schemas inline (showing all declared schema fields with `required` marking requiredness, never modals for inline declarations); reach for a custom `+renderer.svelte` composed from `@norbital-ai/ui` primitives only when richer domain interaction (e.g. masked/copyable account strip, interactive picker) genuinely improves the task. |

## File placement and co-location

Keep each component and service beside the one module that owns it; move it to `src/lib/` only when two or more consumers share it.

| What | Where |
| --- | --- |
| UI for one custom datatype | `src/data/custom_field/<name>/` beside `+renderer.svelte` |
| UI for one model's representation | beside that model's `+representation.svelte` |
| UI or client helpers for one page | `src/app/<app>/` beside `+<page>.page.svelte` |
| One model's services, calculations, validators, queries | beside its `+model.ts` (or `service/` under it) |
| UI shared by two or more pages, models or datatypes | `src/lib/` (a `src/lib/<feature>/` folder when multi-file) |
| Cross-model pure helpers and shared stores | `src/lib/`, never a grab-bag for one model's logic |

## Slots and toolbar

A model page is its view: no heading card, paragraph or button row above it.

| Thing | Home |
| --- | --- |
| App identity | `AppShell` props (rendered once in the hero) |
| Page-wide scope | `AppShell` `actions` (one picker set every tab reads; scope status inside `Combobox` `badge`) |
| View-local display control | `toolbar.controls` (never scope, never view switching); one choice of a few is a `SegmentedControl` |
| Model action, export, report | `toolbar.actions` (`⚡`) or a model file sync |
| Single-record lifecycle move | `RecordShell` `actions` / `footer_actions` (one primary `Button variant="brand"` visible, the rest in overflow) |
| Create, filter, paging | `toolbar.new` (`RecordShell mode="create"`), the toolbar popover (`where` fixed, `initial_filter` default), the table footer |

- The toolbar is one row: a 1–3 word title in plain words, ⓘ `description` explaining the view, view-local controls flush left (`toolbar.controls`), view switchers or tab-local period/date scope pickers in `toolbar.trailing` flush right (beside `+ New` when present), `+ New` flush right. Never hand-roll search, `<select>` or action bars.
- Phone hero collapses to one line (title, info button, `actions` popover that stays mounted while closed).

## The ⚡ menu and mutations

- `⚡` holds every model-level action: Sync now (`capabilities.syncs`), file sync Import/Export/Template, bulk Delete, and author `toolbar.actions`.
- Standalone buttons run through `const save = use_act(ctx)` and `onclick={() => save.run(ctx.run('name', input))}` (an Effect not run writes nothing). A chain (upload, write, follow-up) is one Effect passed to `save.run`: `save.pending` covers all of it, `then` receives its success, `catch` its typed failure (already toasted); never `fork` it with your own busy state. Custom record-header actions pass outcomes to `notify_outcome`.
- `toolbar.actions` items (`icon`, `name`, `description?`, `run(selected)`, `requires_selection?`, `disabled?`) return nothing (closes the menu), an Effect (spinner, then Done or inline + toast failure), `ctx.act` (toasts committed / `pending_approval`) or `ctx.run` (live `RunStatus` under the toolbar). Never manage spinners or toasts by hand.
- A started job's end is told wherever the person is by then: `use_act().run(ctx.run(…))`, a `Form` on an automation, `toolbar.actions` and a `Table`'s row `actions` toast it once, unless a `RunStatus` shows that run. A chain that yields `ctx.run` itself calls `follow_run(ctx, handle)` after it. Never watch `ctx.runs` just to toast. Pass `toolbar.context` for file sync scope.
- `CustomView` over a model inherits its file syncs, title and New. Never loop download clicks; heavy exports belong in a file sync.

## AppShell, tabs and tables

- `AppShell`: `variant="page"` (default) pads one view; `variant="full"` leaves the body to `Tabs` or `<Scroll inset>` (never a single `<Table>` directly in `full`).
- One concern per standalone list view (app page, app tab or record tab): at most one `Table` or `Board` (a domain workbench may pair one canvas with a focused inline side panel for staging inputs, computed drafts, proofs, or issues); tab title = view title + icon; `Tabs` / `TabStrip`, never hand-rolled `role="tab"`. Nested `Tabs` step down automatically (level 1 default, 2 underline, 3 chips; deeper go vertical left). `keep_alive: true` on tabs holding forms or heavy client viewers. Never dedicate a tab solely to uploading or showing one file — keep compact file metadata and upload/replace controls inside the primary tab that consumes the artifact (or its `EmptyState`).
- One compact control size (`Button` `default`, `icon`; `lg` only for a lone non-form CTA). Size controls from the parent layout, never fixed `w-*`/`h-*`.
- **Standard `<Table>` for tabular data:** render lists, review matrices and inline-edited datasets with `<Table>` rather than raw HTML `<table>` or bespoke search bars. Every `<Table>` supports 2D cell-matrix drag/Shift selection and TSV copy out of the box (single click still opens records unless `inline_edit` is opted in). When a table benefits from live totals over selected cells, declare explicit `selection_matrix_aggregation` (`{ <field>: (cells) => ({ label, value }) | MatrixAggregationMetric[] | null }`) so discrete aggregations render inline in the pagination footer using domain-safe math (e.g. grouping money by currency and quantities by unit; never implicit numeric summation). For local-array tables that need search, filter, sort, column controls or export, omit `controlled` (disables search/filter/sort) and `embedded` (hides `ViewToolbar`), wrap in `<Bound size="viewport">` inside `<Scroll>` (or `<Bound size="fill">` in a non-scrolling shell), place lightweight view toggles in `toolbar.controls` and tab-local scope/batch controls in `toolbar.trailing`, and use `cell` snippets for inline edits.
- Model tables read displayed fields, labels and currency dependencies (opening a record reads the full view; custom cells, `selection_matrix_aggregation`, and row actions keep the full row contract). Rows are one line; headers pin, hide and move (no sort). Columns keep the widths the first rows gave them; a short table whose rows all render takes `fit_content`, and its columns follow their values as these load or change (`ChildGrid` does). `Board` lanes load infinitely: pass static `lanes` when the values are known, keep cards to 1–2 lines (`card` snippet), `toolbar={{ select: false }}` when a `Table` already owns bulk selection, no page-level `ctx.query` repeating its scope.

## Walkthrough landmarks

1. A walkthrough (**Show me around**) spotlights only sidebar items, page titles and declared landmarks. Each page declares `landmarks` for the controls a newcomer needs: its board or table, create, import, and any selection the page needs first, the selection marked `scope: true`.
2. `label` is a message key naming the control and what it leads to, in the person's words. `model` and `access` hide a landmark from anyone who cannot use it. `toolbar` is the `landmark` of the view whose actions menu holds the control; the walkthrough opens that menu.
3. A view and a tab strip take their key as a prop. `<Table landmark="people">` (or `Board`, `Map`, `CustomView`) declares as `people`, its New button as `people:new` and its actions menu as `people:actions`; `<Tabs landmark="sections">` is its strip, and a `toolbar.actions` item's `landmark` its row. Never wrap one to anchor it, or find its buttons by markup.
4. Any other control is anchored once with `{@attach ctx.ui.landmarks?.anchor('<key>')}` on one visible element with a box, never `display: contents`. A key that isn't mounted, or is mounted twice, is skipped.
5. A control the kit folded away (a phone's page scope, a closed `Section`, a `Split`'s or `Tabs`' hidden side, a closed actions menu) is spotlighted as what it folded into. One a page hides itself pauses the walkthrough: keep it in sight.

## Rows and linked views

- A row click opens that row's record by default. Cells hold no links or buttons; per-row operations are `actions`.
- A list paired with a picture of the same records shares one selection (`product-ux`): `on_open` selects (selecting the selected row clears), `row_class` marks the selected row, `actions` carries Open. The picture takes the selection as a prop, shows only that record and frames it, and reports a clear through a callback so the list's selection follows. A row with nothing to show in the picture opens normally.

## Record hub and forms

- `RecordShell` owns the header, footer and scrolling body; decorate it through `footer` / `footer_actions`, never a second footer. A create that is not the model's own (an automation that books) is `create={{ label, disabled, pending, run }}`, the footer's one button; `create={false}` while there is nothing to create yet (a choice before the form). One tab row per record; no duplicate History tab.
- Tabs partition the record's concerns (`product-ux`). The shell's body (the record's own tab) is an update `Form` holding identity and the fields no other tab owns. A field another tab owns renders in that tab inside its own update `Form` with `id={record.id}`; every such form shares the shell's draft and one Save. Create shows the fields needed to start the record, grouped by the same sections.
- Put a field beside the decision it informs. Group remaining standalone fields in one compact, always-visible grid before the first named section. For example, keep status, owner and reference together above order details and lines. Preserve permissions, draft bindings and keyboard order. Generated forms collect unassigned fields and single short fields there automatically. In a custom body, do this explicitly.
- Group fields by task into `<Grid minimum="compact">` (2–3+ short fields per row; passing `children` to `<Form>` drops its built-in compact grid, and `<Grid>` defaults to `minimum="card"` which wastes horizontal space — only keep 1-column stacks in narrow `<Split>` inspectors) inside `Section`s with a stable `name` and a Lucide `icon` (two or more controls, or one large one), keeping scalar fields before `wide` fields. Never repeat a field across sections or tabs, and never repeat a `Section` title as an inner heading or field label for a sole control inside it; collapse optional groups with `default_open={false}` + `summary` without hiding required choices; never nest accordions. Keep field order the same across create, edit and read.
- For custom controls outside `<Form>` (derived editors, modal/sheet forms, read-only detail grids), wrap each control in `<FieldControl id label help? error? readonly?>` rather than hand-assembling `<Stack><Label>...</Label>...</Stack>` with `<p class="text-meta">` notes: `FieldControl` owns the small muted `text-label` typography, `readonly` group semantics, `DescriptionHint` `(i)` help/error chrome, and automatic suppression of a sole field's duplicate `Section` title.
- One view, one Save: settings and singletons use `RecordShell` too, never a bare page-level `Form` (inside an `AppShell` page, pass `header={false}` and `on_done={() => {}}` on create, with presets in `<Section actions>`). Pass the parent ref in `values` on create.
- Staged review-before-generate workflows live in one home with a clear step header, collapsible `Section`s carrying live `summary` counts for reviewable proposals, secondary creation forms in a `Sheet`, and `RunStatus` for job progress.
- Once a model has a `+representation.svelte`, it owns field visibility. Hide the parent ref the view is scoped to (stored records and scoped creates); show a parent picker only on an unscoped standalone create, or name the parent in `subtitle` when opened out of context. Omit internal counters the view already shows as records. Lock (`disabled` / `readonly`) keys fixed by the context that opened the view, and scope every dependent `<Picker>` with `where` to the resolved parent.
- **Readonly vs disabled:** `readonly` (plain copyable text) = the viewer cannot edit; `disabled` (muted editor) = temporarily unavailable. Set it once on the shared record controller.
- Server-derived fields (written by a `transform`) stay out of `create.fields` / `update.fields` and show read-only only when non-empty. Never expose a mirror of a catalogue pick separately. Hide system/sync internals, show auto-populated provenance or baseline fields only when set, and auto-allocate routine display codes in `create` (`filled` + `transform`) when omitted.
- **Polymorphic forms & artifact pickers:** on polymorphic records, render a top-level `SegmentedControl` for the variant and show only the fields relevant to the active variant. Never render raw ID arrays for links into a spatial or visual artifact — wrap the selection summary and trigger in `<FieldControl id label>` and open a `<Sheet>` domain/visual picker. Give structured values domain pickers (`TimeInput`, `TimeRangeInput`, schema-backed controls), never generic array or object chrome.

## Printable documents & reports

- Capture the governing standard's required metadata, provenance, periodic logs and sign-offs on the owning records; store printable layouts as versioned, lock-on-publish template records (`state` + `locked`, auto-incremented version via `create.filled`) with public fallback defaults and editable custom markup, managed in Configuration per document case and locale with Open and Revise (clone-to-draft) actions.
- Render printable exports through `ctx.preview_pdf` (requiring `convert: { to: ['pdf'] }` in `src/+workspace.ts`) inside a preview `<Dialog>`: `<PdfPreview source={pdf} title filename />` over `const pdf = $derived(<the Effect answering its bytes>)` renders it, shows the wait, the failure and the pages, drops a render its inputs left behind, and downloads. Beside it, locale switching (`SegmentedControl`) and a direct action to open or revise the active template.

## Charts and run feedback

- `<Chart {ctx} of="<model>" x="<field>" y="count|sum.f|avg.f" where={…} />`: every chart answers a stated decision with scoped aggregates (never capped pages), in a bounded panel (~16–20rem), never `<Bound size="viewport">`; same-unit series share one multi-series chart. A chart sits in the tab of the concern it measures.
- Track jobs with `RunStatus` and record `RunsFor`; long jobs report `ctx.progress({ text, ratio? })`.
