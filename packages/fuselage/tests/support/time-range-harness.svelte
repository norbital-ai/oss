<script lang="ts">
	import { untrack } from 'svelte';
	import { TimeRangeInput, type UiContext, type Value } from '@norbital-ai/ui';

	let {
		ctx,
		initial,
		changes
	}: { ctx: UiContext; initial: Value; changes: Value[] } = $props();
	let value = $state(untrack(() => initial));
</script>

<TimeRangeInput
	{ctx}
	of="instant"
	precision="minute"
	{value}
	on_change={(next) => {
		changes.push(next);
		value = next;
	}}
/>
