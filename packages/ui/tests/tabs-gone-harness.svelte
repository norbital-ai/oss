<script lang="ts">
	import Tabs from '../src/primitives/tabs/tabs.svelte';
	// A record's tabs where the last one stands only while its condition holds, as an order's impact does.
	let shown = $state(true);
	let selected = $state('impact');
	export const show = (next: boolean) => (shown = next);
</script>

{#snippet record()}<p>The record</p>{/snippet}
{#snippet impact()}<p>The impact</p>{/snippet}
<Tabs
	tabs={[
		{ name: 'record', title: 'Record', body: record, count: 3 },
		...(shown
			? [{ name: 'impact', title: 'Impact', body: impact, count: 1, tone: 'danger' as const }]
			: [])
	]}
	value={selected}
	on_value_change={(next) => (selected = next)}
/>
