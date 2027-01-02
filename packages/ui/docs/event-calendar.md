# Event calendar

`EventCalendar` shows events on a day, week, month or timeline grid. Use it in one of two ways:

- **Over a model:** name the model and its fields. The calendar reads the records, opens them, creates and moves them under
  the viewer's grants and locks, and offers Undo.
- **Over your own events:** pass `events` and write the changes it reports.

```svelte
<EventCalendar
	{ctx}
	of="appointments"
	start="starts_at"
	end="ends_at"
	title="subject"
	view="week"
/>
```

`resource` names the field that makes the swimlanes of the `timeline` view, `all_day` a boolean field, and `where` a filter.
The switcher offers day, week and month; pass `views` to add `timeline` or leave one out.

## Your own events

An event has `id`, `title`, `start` and `end`. Set `all_day: true` to present an event in the
all-day band, including one whose start and end share a date. Set `editable: false` to prevent
dragging and resizing; `locked_reason` supplies the timed event's tooltip. `color` supplies
its accent colour.

Times are instants, drawn, dragged and reported in the workspace's zone, whatever the browser's. A day
has no zone: an all-day event's `start` and `end`, `date` and `on_date_change` are the day the
`Date` reads, as in `new Date(2026, 6, 1)`.

```svelte
<script lang="ts">
	import { EventCalendar, type CalendarEvent } from '@norbital-ai/ui';
	import type { PageContext } from '@norbital-ai/fuselage/page';
	let { ctx, events }: { ctx: PageContext; events: readonly CalendarEvent[] } = $props();
</script>

<EventCalendar {ctx} {events} view="week" />
```

Use `on_event_click` to open an event. The calendar reports an empty-slot selection through
`on_event_create({ start, end })` and a move or resize through
`on_event_move(event, start, end)`. The caller writes the change and supplies updated events.

## Options

`readonly` prevents creation, moving and resizing while preserving event opening.

`start_hour`, `end_hour`, `hour_height`, `snap_minutes` and `col_width` configure the time
grid. `on_view_change` and `on_date_change` report navigation. `event_content` renders an
event with its current `view` and `mode` (`box`, `bar` or `pill`); `actions` adds calendar
controls. Narrow containers present month days above an agenda, week days above a single
day's grid, and the timeline as a list per resource with a resource filter. Touch input scrolls and taps, and a
chosen month day has an Add button; pointer input also creates, moves and resizes.
Over a model, an event is created and edited in a dialog with date and resource pickers.
