<script lang="ts">
	import { Tabs } from '@norbital-ai/ui';

	let { value = $bindable() }: { value?: string } = $props();
</script>

{#snippet body(tab: { title: string })}<button type="button">{tab.title} action</button>{/snippet}
<div class="h-40">
	<Tabs
		bind:value
		tabs={[
			{ name: 'one', title: 'One', body },
			{ name: 'two', title: 'Two', body }
		]}
	/>
</div>
