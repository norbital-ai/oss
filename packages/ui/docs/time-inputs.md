# Time inputs

The public temporal controls are `TimeInput` and `TimeRangeInput`. Both select their implementation through `of` and `precision` and accept a scalar or an array of values.

```svelte
<TimeInput {ctx} of="date" precision="month" value={month} on_change={(next) => (month = next)} />
<TimeInput {ctx} of="date" precision="day" value={dates} on_change={(next) => (dates = next)} />
<TimeRangeInput
	{ctx}
	of="date"
	precision="day"
	value={range}
	on_change={(next) => (range = next)}
/>
<TimeRangeInput
	{ctx}
	of="instant"
	precision="hour"
	value={windows}
	on_change={(next) => (windows = next)}
/>
<TimeRangeInput
	{ctx}
	of="time"
	precision="minute"
	value={clock_intervals}
	on_change={(next) => (clock_intervals = next)}
/>
```

A date remains `YYYY-MM-DD` even at month or year precision. An instant remains an ISO UTC value, picked in the workspace's zone. A clock value is `HH:MM`. Date ranges use `{ from, to }`, instant ranges use `{ start, end }`, and clock ranges use `{ start, end }`. Arrays contain those same scalar values or range objects. New array entries are empty until filled; removal preserves the remaining entries. Readonly controls do not offer add/remove actions.

An instant is picked in one popover: the calendar with an hour (and minute) wheel beside it, or behind a second tab on a narrow screen. A clock value has its own wheel. Each picker has a Clear button; pass `required` where the page cannot do without a value.

Date ranges have one formatted summary trigger, with two calendar months on wide screens and one on narrow screens. The calendar highlights the selected interval. Picking the first date does not publish a partial range and refresh the enclosing view. Week/month/year precision selects whole units via a two-step start → end range header and unit grid; date ends are inclusive and instant ends are exclusive. Existing open-ended values still display an open end. `variant="input"` retains direct date/time segment entry where required.

Instant ranges picked by the hour or minute, and clock ranges, keep their typed segments and open on their times: a scrolling hour (and minute) wheel for each end, snapping, clicked or stepped by key. Each instant end has a day stepper whose day opens the calendar for far jumps; moving the start's day moves the whole range, moving the end's day moves only the end. An end at or before its start runs into the next day, and a clock range marks it `+1`.
