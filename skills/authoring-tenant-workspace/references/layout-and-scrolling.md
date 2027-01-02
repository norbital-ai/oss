# Layout, spacing and scroll

Compose `@norbital-ai/ui/layout` primitives by their props. Exact props: `workspace_lang`.

1. An element never spaces or sizes itself. The parent's `gap` spaces it, its own `pad` fills it, and the parent's layout sizes it.
2. One primitive does one job. Compose primitives instead of adding classes.
3. Layout answers to the container, never to the viewport.
4. Scroll, padding and height each have one owner for each axis.
5. Use tokens, never arbitrary values.

## Primitives

- `Stack` a column, `Inline` one row, `Cluster` a row that wraps
- `Grid` fitted tracks: `minimum` `compact` (12 rem) for fields and figures, `card` (18 rem), `panel` (26 rem), or exact `tracks`
- `Columns` exact spans, `Split` two panes that stack or switch below 40 rem
- `Center` a measure, `Cover` chrome around a body, `Frame` an aspect ratio, `Imposter` the one sanctioned overlap, inside a `relative` parent
- `Bound` height, `inset`, `pad` and `clip`, `Scroll` a named scroll area
- Every box takes `size`: `content` by default, or `fill` for the remaining space. `Bound` adds `viewport`, for a view inside a `Scroll`.

Never put these classes on a primitive: `flex`, `grid`, `gap-*`, `items-*`, `justify-*`, `self-*`, `flex-1`, `grow`, `h-full`, `h-screen`, `space-*`, `divide-*`, `overflow-*`, `absolute`, `fixed`, `sticky`, or an arbitrary `h-[…]` or `w-[…]`. Never build a class name at run time.

## Scroll

- `Table`, `Board`, `Form`, `RecordShell`, `Sheet` and `Scroll size="fill"` own their scroll. `Tabs`, `Chart` and cards do not.
- Never nest two scroll areas on one axis (`check/scroll-ownership`). Put a table that stands inside a `Scroll` in `<Bound size="viewport">`.
- `AppShell` `variant="page"` pads one view. `variant="full"` leaves the body to `Tabs` or to one `<Scroll name size="fill" inset>`, never to a single table (`check/app-shell-inset`).
- A full-height workbench is a `Split size="fill"` with a `Scroll size="fill"` in each pane. Never compute an offset from the viewport.
- Loading replaces only the data, never the chrome around it.

## Spacing

- `gap` and `pad` take `none`, `xs` (0.25 rem), `sm` (0.5), `md` (1) and `lg` (1.5); `gap` also takes `xl` (2). For another rhythm nest a `Stack`. Use no margins.
- Put `pad` on the element that draws the border, never on its parent.
- `inset` is the page edge. One scroll area or tab panel owns it for each region, and nothing inside adds it again. A sheet, dialog or popover starts a new region. Never combine it with `pad` on one box.
- Full-bleed views (tables, boards, timelines, canvases) sit flush with their toolbar. Never wrap one in more padding.
- Align a record's title, tabs, fields and footer to one edge.

## On a phone

- A `Board` settles on one lane for each horizontal swipe and keeps its lane picker. Never wrap it in another reel or add swipe handlers to its cards.
- A row of independent cards is a `Scroll axis="x" layout="inline"`, which settles on each card. Use `snap={false}` for continuous content.
- Never keep three or more columns of fields side by side with `collapse="none"` (`check/mobile-layout-collapse`).
- Check a short drag, a fast fling, a direct jump, selection and rotation.
