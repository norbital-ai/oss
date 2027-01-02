# UI guide

How to build a page or record view with `@norbital-ai/ui`, and what belongs in the package.

| Page                                    | What it covers                                                   |
| --------------------------------------- | ---------------------------------------------------------------- |
| This page                               | reads, composing views, toolbars, forms, text formats, selection |
| [Filters](./filters.md)                 | the filter editor: scopes, related records and limits            |
| [Structured data](./structured-data.md) | objects, lists and JSON Schemas: view, edit and compare          |
| [Time inputs](./time-inputs.md)         | dates, times, periods and their precision                        |
| [Event calendar](./event-calendar.md)   | day, week, month and timeline views                              |
| [Record history](./record-history.md)   | the revision scrubber and the timeline of related changes        |

## What belongs here

| Layer               | Responsibility                                                                                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Design foundation   | Tokens, base styles, typography, colour, editor themes, logos, and favicons.                                                                                                                                   |
| Headless behaviors  | `@norbital-ai/ui/behaviors`: Svelte 5 runes primitives (focus, dismiss, popups, drag/resize/reorder, table columns, numeric/locale/IME helpers, persistence) shared by built-in components and tenant widgets. |
| Portable primitives | Buttons, cards, dialogs, inputs, layout primitives, navigation, and feedback components built on the behaviors.                                                                                                |
| Views               | Table, Board, Form, RecordShell and the other model views.                                                                                                                                                     |

Keep workspace-specific workflows, data fetching, model hooks and one-off styling out of this package. Entries and the base
stylesheet are in the [package README](../README.md).

Source follows component functions: tables, boards, records, relations, approvals, runs, logs,
charts, date matrices, maps, calendars and filters each own their components and supporting code.
`client` declares the structural host contract; `read` owns read presentation, and `effect` owns
query execution and lifetime. Shared text, cells and actions have their own modules; only
`utilities` groups unrelated small helpers. Add companions beside their owner.

## Async reads

Every view, input and editor takes the page's `ctx` as a prop (`<Table {ctx} of="projects">`); nothing reaches
the view client through Svelte context. A component that renders one takes `ctx` and hands it on whole.
Use `Form` and `RecordShell` for record editing; they own loading, drafts and mutation feedback.
`RecordShell` always keeps its native header and footer outside the scrolling content, including custom
representations and read-only records. Its `record_actions` hoist single-record actions into the header's
single-lightning (`zap`) menu beside History, and its `footer` supplies an optional compact status note on the
single-row footer; workspace code supplies the body instead of recreating the frame or putting the whole record in a scrollport.
Table, Board, RecordShell and the pickers read the caller's view query of the model
(`ModelExposure.query`: `default` when granted, else the first granted named query).
For custom workspace reads, use the `ctx` prop and capture reactive arguments in `$derived`.
`ctx.query.<model>({ name, … })` returns a `Query<T>` whose `.current`, `.error` and `.loading` subscribe
when read in a component. The same query reads once when awaited in an event handler and composes
as an Effect with `yield*`.

```svelte
<script lang="ts">
	import type { Id } from '@norbital-ai/fuselage';
	import type { PageContext } from '@norbital-ai/fuselage/page';
	let { ctx, selected }: { ctx: PageContext; selected: Id<'orders'> | null } = $props();
	const order = $derived(
		selected === null
			? null
			: ctx.query.orders({ name: 'default', where: { id: { eq: selected } }, limit: 1 })
	);
</script>

{#if order?.loading}<p>Loading…</p>{:else if order?.current?.rows[0]}<p>
		{order.current.rows[0].number}
	</p>{/if}
```

Identical reads share a subscription, released after a 30-second grace when its last reactive reader
leaves. Changed arguments create a new query; check its loading and error states before showing an
empty result. Live reads receive relevant commits from the host. `aggregate` and `history` use the
same contract. A public page reads `ctx.query` on the server and hydrates from those answers; its live
queries begin after mount.

Host components with ordinary Effects or Streams can use `observe_once(() => effect)` or
`observe(() => stream)` from `@norbital-ai/ui/effect`. These component-owned helpers return
`QueryState<A, E>` with `current`, `error`, `loading`, native `AsyncResult` and `refetch`. Read reactive
inputs in the source factory. A `null` source pauses; changing sources discards stale completions.
`{ initial: data }` seeds only the first source's render and hydration.

Derive presentation with `$derived`; use `$state` for user inputs and drafts. Keep the native query's
subscription ownership and avoid copying its answer into a second state machine. The shell mounts
one runtime for `run`, `fork` and `attach`; its disposer interrupts every owned fiber. A host
application provides its own mounted runtime with `mount_edge`.

Keep mutations separate: event handlers use `fork(effect, onFailure)`; an element-owned resource
uses `{@attach attach((node) => effect)}` with scoped acquisition and finalizers. `run(effect)`
remains the explicit Promise bridge. Effects and Streams stay outside Svelte state.

A representation can call `use_record_controller()` at component initialization to access its enclosing native
controller. After an action changes the record, refresh from the latest readable row and matching record
capabilities before calling `current.edit()`. Check `historical` first: a displayed revision stays readonly.
The controller retains its field permissions, state locks, drafts and native child editors.

## Composing views

1. Every view takes `ctx` and a model name (`of`) and works alone or nested: `Chart of="jobs" x="status" y="count"`
   reads one aggregate bucketed by `x`; `ChildGrid` alone edits through the child model's own verbs (inside a record
   it saves with the parent).
2. Custom content goes through props and snippets: `RecordShell` and `Form` take `editors` and `viewers` (a field's
   own editor or readonly view by name), `Board` takes `card` and `lane_header`, `Map` takes `card` and `item`.
3. The parts a page composes its own view from are exported: `RowMenu`, `CellOverflow`, `ApprovalAccent`,
   `FieldControl`, `RunsFor` and `Timeline`.
4. Size comes from the layout primitives, never a class: `Table`, `Board`, `Map` and `Chart` fill their parent and
   scroll inside, down to `min(18rem, 100%)`; `Form` and `CodeEditor` take `size` (`fill` or `content`); `Field`
   takes `wide` to span its grid's row.
5. A row or card opens its own record: no open button or expand control inside it. A row that stands for another
   record passes `on_open` (`Table`, `Board`, `Map`).
6. A custom grid sits under `CustomView`'s toolbar; `WorkspaceOperations` does.

A page's write is one call: `const save = use_act(ctx)`, then `save.run(ctx.update.orders([…]), { saved, then, catch })`.
`save.pending` is true while it runs; the commit, the hold or the typed failure is toasted in the shared words, then
`then` receives the success or `catch` the failure. A chain (an upload, its write, a follow-up) is one Effect.

## Toolbar actions

The view toolbar's ⚡ menu derives its standard rows from the model's exposure to the viewer, with no page
configuration: Sync now, file Import, Download template and Export for the model's syncs, else Export CSV. An undeclared or
unpermitted row is absent. It watches an import run to its
end in one step: a spinner, then the counts as a toast with any warnings in the menu, or, when a finding refuses, its
findings and nothing written (each in the reader's language where it names a message key, its column by the caption
the sheet's header has), or that it waits for
approval. A page adds ad-hoc rows (running an automation by hand) with
`toolbar.actions`, listed under Actions, each pure configuration:

```ts
toolbar={{
	actions: [
		{ icon: 'lucide:check', name: ctx.t('settle'), description: ctx.t('settle_hint'), requires_selection: true,
			run: (ids) => settle(ids) }, // the selected ids: read their rows' `revision`, then return one `ctx.update`
		{ icon: 'lucide:refresh-cw', name: ctx.t('refresh'), run: () => ctx.run('catalogue_refresh', {}) }
	]
}}
```

The menu derives each row's state from what `run` returns: nothing closes the menu; an Effect is
pending (spinner, disabled) then Done, or its typed failure is shown in the row and as a toast.
A write's committed or pending-approval answer is toasted; a start Effect's `id` and `automation`
let the toolbar show its live run. Return the Effect directly; the toolbar owns its execution
and teardown.
`requires_selection` turns selection on and disables the row until records are selected; without it the row runs
with whatever is selected (possibly none). `disabled(selected)` returns why it cannot run now.

Selecting records shows Edit and Delete beside the count in the view's footer, as far as the viewer may use them. Edit
offers the permitted update fields: check the ones to change, enter each value and apply once; the others stay untouched.
Delete confirms, then deletes each record on its own and reports how many were deleted and why any was kept. Every
record's grants, locks and approvals still apply.

`toolbar.controls` holds view-local controls before search. `toolbar.trailing` accepts a compact
snippet flushed to the right edge, before New, for view switchers, tab-local period/date scope pickers,
or task controls such as a tooltip icon button. Keep page operations in the actions menu unless the
task needs a direct control.

## Form invariants

`form.add_validation(rule)` registers a synchronous rule returning `SemanticIssue[]`
(`{ field, message }`) and returns its unregister. Rules may read `$state` and the draft; their issues
are `form.semantic_errors`, re-evaluated as values change, so fixing a value clears its issue at once.
`field` is any key the rule chooses (`repayments.3.amount`): a generated `Field` of that name shows it
like a field error once the person has touched the field or tried to save, and a custom cell reads
`form.semantic_error(key)` to highlight itself. `form.can_save` is `can_submit` plus no pending save, no `errors` and
no issue shown; every native Save uses it, and `submit()`, `prepare()` and `validate()` refuse while any issue remains.
`can_submit` stays permission-only, so an invalid field is never locked.

## Text formats

A text field's `format` picks its editor and viewer: `email`, `phone` and `url` (an `http://` or `https://` address) are links, `zone` is a time-zone picker
and `markdown` is edited as it reads (WYSIWYG, loaded on first use) while its value stays Markdown; with `images`
naming a sibling many-file field, pictures pasted, dropped or added are stored there and shown in place. Page code
uses the same editor as `RichMarkdownEditor`. `cel` is a CEL expression: the record form edits it in a wrapped `CodeEditor`,
the readonly form shows it there read-only, and a table cell shows it as wrapped code. It works on a leaf of a json
`shape` as well, so a structured value's expressions need no editor of their own. `CodeEditor` takes `wrap` for the same
line wrapping anywhere else.

`CodeEditor` and `CodeDiff` load CodeMirror with the first editor shown, never with a page's startup; until it
arrives they render nothing, so a test waits for `.cm-editor`. `highlighted_line` and a log line's JSON payload are
plain text until their parser loads, then highlighted. `ReadonlyMarkdown` is plain text and `aria-busy` until its
parser loads, then Markdown, so a print waits for it. A CodeMirror surface of your own takes the shared theme, colours
and languages from `@norbital-ai/ui/code` (`code_theme`, `code_highlight`, `code_language`).

## Custom views

`CustomView` takes an optional `model`: the model its rows stand for (a roster grid of `roster_entry`). With
it, the ⚡ menu offers that model's callables and model syncs, scoped by `toolbar.context`, the title defaults to
its label, and New opens its create (`toolbar.new: false` hides it). Search, filter and sort stay on the view's own rows
and columns.

## Money and selection

A `money` value always shows its currency's minor units (`SGD 5,884.70`, `JPY 1,200`). Without any currency (none on
the row, none in the workspace), it shows two places (`5,884.70`). A `decimal` keeps only the digits it has
(`1,234.5`): declare an amount as `money`, not `decimal`, so it reads as one.

Table and Board select records by default when the catalogue permits edits, deletes or record actions,
or an author item needs the selection. `toolbar.select: false`, `toolbar.actions: false` and
`toolbar: false` disable selection; `toolbar.delete: false` hides the generated delete action.
A table selects its page through the grid's header checkbox, or through "Select all" in its footer. A board's
lane header checkbox selects every loaded card in that lane, including cards outside the scroll window. Each card
also has its own checkbox; its other content still opens the record and supports dragging. Once every loaded card is
selected, "Select all N matching" adds every matching ID with one id-only read. A searching board offers "Select all"
without a count. Authored board lanes also constrain that read, so it cannot select records outside the displayed lanes.
Selection survives paging and clears when its model, scope, filter, sort or search changes, or a successful action
settles. Changing a table's page size also clears it. Clearing or changing a board's selection scope discards an earlier
select-all response that arrives later.

Besides rows, a `Table` selects a block of cells by drag or Shift+click and copies it with `⌘C`. Pass
`selection_matrix_aggregation` per column (`sum_money`, `sum_quantity_by_unit`, `sum_number`, or your own function) to
show a total of the selected cells in the footer.
