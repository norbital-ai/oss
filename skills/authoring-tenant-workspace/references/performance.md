# Performance

What a screen and a body may cost. Read before writing a page read, a report, a table, a drawer or a formatter. `fuselage check` notes the statically visible breaches as advice (`check/<rule>` below); keep a considered exception with `fuselage-check:allow <rule> -- <reason>` on the line above.

## Reads

1. Read what the screen shows. A figure is an `aggregate` (`count`, `sum`, `by`) or a root's `total`, never rows fetched to be counted or summed in the browser.
2. A list is one page: `limit` near what the screen shows (25–200), `after` for the next. A page read never asks 1,000 rows or more, and never omits `limit` (the default is the 10,000-row host cap). `check/page-read-limit`.
3. Name the `fields` the screen shows; a list never reads every field of a wide output. `check/page-read-fields`.
4. One request per screen state. Join related rows as declared layers and filter through them in `where`; never read ids, then read by those ids. A report is one database aggregate, not a pipeline of reads in the browser, each waiting for the last. A `$derived` read used only in markup that waits for another answer is asked only then: use it in the page's loading or failure state too, so all go together. `check/page-read-waterfall`.
5. A `Table` relation column shows labels its output joins: declare the layer `'<model>.<relation>'` with the target's label fields in the output the table reads, or the table reads the labels in a second request after its page. `check/table-ref-label`.
6. A read's `where` follows the day or hour clock; a minute-clock request reads again every minute. `check/minute-clock`.

## Rendering

7. Derive projections that walk rows (group, sort, map, availability) from the read and the day clock; read the minute clock only where the time shows. `check/minute-clock`.
8. Build an `Intl` formatter once: at module scope per locale and options, or in a script-level `$derived` of `ctx.locale`; never per call, per row or in markup. `check/intl-per-call`.
9. Load a drawer, sheet or dialog when it opens: a dynamic `import()` inside the `{#if}` that shows it, never a static import into the page or representation bundle. `check/eager-overlay`.
10. The first paint shows rows, not every row's detail: no nested detail table rendered open for each row; a row opens its record, or its detail on request.

## Server

11. Batch: one read with `in` or a layer for a set of keys, the two-argument batched `ctx.query` for scans (`references/data-access.md`); never a read or an act per row.
12. A queued automation that calls the AI declares `concurrency: { max }`; without it each run waits out the model calls of the one before it. `max: 1` says that is meant. `check/serial-ai`.
