# Performance

What a screen and a callback may cost. The check reports what it can see; keep a considered exception with `fuselage-check:allow <rule> -- <reason>` on the line above.

## Reads

1. A figure is an `aggregate` or a read's `total`, never rows fetched to be counted in the browser.
2. A list is one page of 25 to 200 rows, with `after` for the next (`check/page-read-limit`), from a query no wider than the screen (`check/page-read-fields`).
3. One request for each screen state. Join related rows in the query and filter through them, never read ids and then read by them. Ask for everything at once: a read that waits for another's answer is a fault (`check/page-read-waterfall`).
4. A table's relation column shows labels that its query joins (`check/table-ref-label`).
5. A read follows the day or hour clock, never the minute (`check/minute-clock`).

## Rendering

6. Group, sort and map rows from the read and the day clock. Read the minute clock only where the time itself shows.
7. Build an `Intl` formatter once for each locale, never for each call or row (`check/intl-per-call`).
8. Import a drawer, sheet or dialog when it opens (`check/eager-overlay`).
9. Show rows first. A row's detail opens on request.

## Server

10. Read a set of keys with one `in` or a layer, and scan in batches. Never read or write row by row.
11. Declare `concurrency: { max }` on a queued automation that calls the AI (`check/serial-ai`).
