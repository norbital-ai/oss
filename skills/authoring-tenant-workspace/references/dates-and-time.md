# Dates and time

- A calendar day is a `date` (`PlainDate`) and never shifts across zones. A moment is an `instant`, UTC, shown in a zone. A wall time is a `time` (`HH:mm`), tied to no day or offset.
- A span is a `period`: of days `{ from, to }`, both included, or of instants `{ start, end }`, the end left out. An open end is `null`, never a far date.
- A zone is a `text` with `format: 'zone'`, by its IANA name, never an offset.
- `tz` in `+workspace.ts` decides today, document numbers and default cron times. Server code reads `ctx.today`, `ctx.now`, `ctx.today_in(zone)` and `ctx.tz`; a page reads `ctx.clock` and `ctx.tz`. Never derive a day from `toISOString()`.
- Pass a query a value, never a relative clock: `ctx.clock('day').today`, or `ctx.clock('minute' | 'hour').now`. Only field defaults take `{ var }` clocks. A helper takes the time as an argument.
- Do day arithmetic with `PlainDate.addDays` and `PlainDate.diffDays`, and the rest with Effect `DateTime` and `Duration`. Refuse an instant without a zone, and a time that a clock change skips.
- Use `TimeInput` (`of="month"` for months) and `TimeRangeInput`, never a raw date input. Pass `ctx.tz` when formatting a moment.
