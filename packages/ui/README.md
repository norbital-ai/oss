# `@norbital-ai/ui`

The Svelte 5 components every Fuselage workspace and host screen is built from: model views (Table, Board, Form,
RecordShell), field inputs, primitives, layout and design tokens. A workspace gets it with Fuselage and imports it in pages
and record representations.

```svelte
<script lang="ts">
	import { Button, Table } from '@norbital-ai/ui';
	import { Stack } from '@norbital-ai/ui/layout';
</script>
```

Import `@norbital-ai/ui/base.css` once at the application root. Fuselage's generated client entry imports
it automatically, so workspace apps add no base stylesheet or Tailwind setup of their own.

| Entry                         | What it holds                                                               |
| ----------------------------- | --------------------------------------------------------------------------- |
| `@norbital-ai/ui`             | views, inputs, editors and primitives                                       |
| `/layout`                     | `Stack`, `Grid`, `Scroll` and the other layout primitives                   |
| `/behaviors`                  | headless interaction behaviors (focus, menus, drag, selection, persistence) |
| `/effect`                     | running Effects from a mounted page: `run`, `fork`, `attach`, `observe`     |
| `/i18n`, `/i18n-zh`           | the kit's own words, in English and Chinese                                 |
| `/code`                       | the shared CodeMirror theme, colours and languages                          |
| `/read`                       | `label_read` and `unref`, for a view that reads records itself              |
| `/brand`, `/brand/access.css` | brand and sign-in artwork                                                   |
| `/base.css`, `/assets/*`      | tokens and base styles; logo and favicons                                   |

Never import from `build/` or `src/`.

[The guide](./docs/README.md) covers composing views, reads, toolbars, forms and selection, and lists the deeper pages. Props
are in the [API reference](https://norbital.ai/docs/api-reference).

## Rules the kit keeps

**One tab size.** Every tab strip (an app's pages, a page's `Tabs`, Foundry, the Command center, settings, record sheets, a
calendar's view switch, a `Split` switch) is the same compact size: a 1.75rem trigger with `px-3`, `text-xs` and a `size-3.5` icon, in a 2rem strip
(`src/primitives/tabs/style.ts`). There is no size prop. The three types, default,
underline and chips, differ in appearance only; the nesting level picks the type (`level` overrides
it). `Tabs` (a strip with bodies) and `TabStrip` (a strip alone: page links, or buttons switching a
view the caller renders) are the only tab implementations: never hand-roll a `role="tab"` strip or
restyle a trigger's height, padding or font. On coarse pointers a control keeps its face inside a 36px touch target. Horizontal
strips move overflow into More. One choice of a few that moves nowhere (a filter, a list or a
board, a field's value) is a `SegmentedControl`, never a strip.

**One control size.** Every form and toolbar control is the tab strip's compact size: a 2rem box
with `px-2.5`, `text-xs` and a `size-3.5` icon (`CONTROL_SIZE` in `src/kinds/classes.ts`). That is
every input (text, number, money, date, time, period, tags, file), a textarea's first line, every
select or combobox (`Combobox`, `Picker`, a place picker), filter chips and the
toolbar search, and `Button` (`default` and `icon`; `lg` only for a lone call to action outside forms
and toolbars, such as a kiosk). There are no other sizes: a caller sets a width, never a control's
height, padding or font. On coarse pointers the shared minimum target is 36px, and the class `hit-expand` gives a
smaller control a 44px target without changing its size.
On phones the titled toolbar keeps New beside the title and puts tools below. A labelled
`SegmentedControl` with at least three choices becomes a picker with the same values and counts, and at any width so
does one that does not fit its place.
On a phone, boards page horizontally one full lane at a time, even with desktop `columns`.
Jump directly with the lane heading or custom header tabs. Each lane keeps its own vertical scroll.
Horizontal inline `Scroll` reels snap to each item on phones; set `snap="proximity"` to snap softly and `snap={false}` for
continuous content. Under touch
the card menu offers allowed moves and selection. Selecting a card reveals direct checkboxes.

**Keep standalone fields together.** Generated forms and records collect unassigned fields and
single short fields in one always-open grid above the named groups. A lone large editor keeps its section.
With a custom body, put each field beside the decision it supports and group any remaining metadata
at the top. Plain read-only values in `CopyText` copy on tap on touch devices. A custom snippet keeps a
separate copy action unless it opts into `tap_to_copy` and has no nested interactive content.

**A section groups at least two controls, or one large control** (a structure, a list of
objects, a map, code, long text or a custom datatype's editor: a field that spans its row). A `Section` whose content is a single other field
folds away: no heading, no rule, never collapsed; the field joins the flow under its own label. A
large field alone keeps its section and does not repeat the section's title as its own heading
(its rows and add control stay).

**One border per visual container.** A card never sits inside a card: `StructuredData` draws a card for each first-level
block and flat ruled rows inside it. A disclosure opens and closes without moving anything above it; content that loads
or grows on its own takes its height at once, and only a viewer's toggle animates height. A
field is one control high: its reset or clear button has a place of its own at the control's end, shown on
hover or focus; a list cell's expand mark shows on its cell's hover or focus.

**Datatypes in JSON Schema.** `StructuredData` (forms, tables and popover cells alike) picks a
datatype's control at one dispatch, `json_schema_kind`: explicitly by `format: '<datatype>'`
(`period`, `point`, `money`, `duration`, `currency`; `x-norbital.datatype` for a custom one), else
implicitly when an object's shape is exactly a datatype's (`@norbital-ai/store`'s `DATATYPE_SHAPES`: a date or
instant period, a point). A native kind in a list cell keeps its own editor and renderer; only a
structure opens the cell popover. `fuselage check`/`build` reject a seeded schema naming a datatype in
another shape.

**Popovers stay attached.** `align="start"`/`"end"` is a preference: content that does not fit on
that side of its trigger takes the other edge, and no popover grows taller than the room on its
side (it scrolls), so it never covers its own trigger.

**The cell owns the editor.** A child grid fits its rows, with a single inset shared by the value and its column label. The cell draws focus and indicates locked values. Use Enter or F2 to edit, or a tap on the selected cell, Escape to cancel and arrows to move between selected cells. A mounted text field keeps native horizontal caret movement. Enter advances vertically and Shift+Enter moves up. Tab wraps across staged rows and leaves at the boundary. Links, menus, pickers and multiline editors keep their own controls.

**Table columns stay stable and remembered.** `Table` delegates column widths, ordering, pinning,
visibility and page size to `create_table_columns` (`@norbital-ai/ui/behaviors`). Initial natural
widths are captured once and locked to `table-layout: fixed` with a trailing filler column so
virtualized vertical scrolling never shifts column widths, resizing works smoothly narrower or
wider without stretching siblings, and column order and widths persist per table key in browser
storage. A short table whose rows all render takes `fit_content` instead: its columns follow the
cells they show, as a record's related rows do (`ChildGrid`).

**Cell selection is always on; editing and totals are opt-in.** In every `Table`, a drag or Shift selects a block of cells
and `⌘C` copies it for a spreadsheet, while one click still opens the row. `inline_edit` turns on editing.
`selection_matrix_aggregation` shows a total for a column, such as a sum per currency; nothing is summed without it.

**Compose behaviors, never hand-roll.** Every interaction lives once in `@norbital-ai/ui/behaviors`. The kit's own
components and workspace widgets compose the same ones, with no DOM listeners or state machines of their own.

**Short labels in tight columns.** Set a column's `card_label` to a short unit or name when the full label is too wide. Screen readers keep the full label. A filtered empty table offers Show all and, when creation is available, New. Use a distinguishing option label or description in selectors. Keep the unit or status in the suffix.

## Development

```sh
bun run --filter @norbital-ai/ui build
bun run --filter @norbital-ai/ui lint
```
