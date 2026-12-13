<script lang="ts">
	import FieldControl from '../src/form/field-control.svelte';
	import Grid from '../src/layout/grid.svelte';
	import Scroll from '../src/layout/scroll.svelte';
	import Tabs from '../src/primitives/tabs/tabs.svelte';
</script>

{#snippet fields()}
	<Grid minimum="compact">
		<FieldControl id="terms" label="条款版本" readonly><span>预收款</span></FieldControl>
		<FieldControl id="place" label="地点"><input id="place" value="上海" /></FieldControl>
		<FieldControl id="notes" label="Notes" wide><textarea id="notes"></textarea></FieldControl>
	</Grid>
{/snippet}

{#snippet inset()}
	<Scroll name="Details" inset>{@render fields()}</Scroll>
{/snippet}

<Tabs
	tabs={[
		{ name: 'record', title: 'Record', body: fields },
		{ name: 'more', title: 'Details', body: inset }
	]}
/>
