<!--
@component
The days a log is read for, from one to another with both, in the workspace's zone.
-->
<script lang="ts">
	import { Schema } from 'effect';
	import { TimeRangeInput, type UiContext } from '@norbital-ai/ui';
	import type { LogsRead } from '../../decl/workspace-client.ts';

	let {
		ctx,
		days = $bindable(),
		t
	}: {
		ctx: UiContext;
		/** From the first instant of one day to the last of the other; empty for every day. */
		days: Pick<LogsRead, 'since' | 'until'>;
		t: (key: string) => string;
	} = $props();

	const Picked = Schema.Struct({ start: Schema.NullOr(Schema.String), end: Schema.NullOr(Schema.String) });
</script>

<div class="w-64">
	<TimeRangeInput
		{ctx}
		of="instant"
		precision="day"
		aria-label={t('Written between')}
		placeholder={t('All dates')}
		value={{ start: days.since ?? null, end: days.until ?? null }}
		on_change={(next) => {
			const { start, end } = Schema.is(Picked)(next) ? next : { start: null, end: null };
			days = { ...(start === null ? {} : { since: start }), ...(end === null ? {} : { until: end }) };
		}}
	/>
</div>
