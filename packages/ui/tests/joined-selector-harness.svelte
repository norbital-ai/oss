<script lang="ts">
	import Combobox from '../src/primitives/combobox/combobox.svelte';
	import InputGroup from '../src/primitives/input-group/input-group.svelte';
	import TimeInput from '../src/kinds/time-input.svelte';
	import { bare_ctx } from './bare-ctx.ts';

	let {
		precision = 'month',
		view_disabled = false
	}: { precision?: 'month' | 'day'; view_disabled?: boolean } = $props();
	const ctx = bare_ctx();
	const choices = (...names: string[]) =>
		names.map((label) => ({ value: label.toLowerCase(), label }));
	let basis = $state<string | null>('ordered'),
		view = $state<string | null>('day'),
		on = $state<string | null>('2026-12-01'),
		mount = $state(0);
	/** Mounts the middle segment anew, as a picker keyed by another's value is. */
	export const remount_view = () => mount++;
</script>

<InputGroup label="Counted" for="basis">
	<Combobox
		id="basis"
		searchable={false}
		options={choices('Ordered', 'Delivered')}
		value={basis}
		on_change={(next) => (basis = next)}
	/>
	{#key mount}
		<Combobox
			id="view"
			options={choices('Day', 'Customer')}
			value={view}
			disabled={view_disabled}
			on_change={(next) => (view = next)}
		/>
	{/key}
	<TimeInput
		{ctx}
		id="month"
		of="date"
		{precision}
		value={on}
		on_change={(next: string | null) => (on = next)}
	/>
</InputGroup>
