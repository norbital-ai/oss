<script lang="ts">
	/** Two sections as a record's body shows them, read only: values of one line and of several, and a problem that comes and goes. */
	import FieldControl from '../src/form/field-control.svelte';
	import Section from '../src/form/section.svelte';
	import Grid from '../src/layout/grid.svelte';

	let { problems = [] }: { problems?: readonly string[] } = $props();
	const values = [
		['Name', 'A company whose name runs over more than one line'],
		['Stage', 'Lead'],
		['Region', '—'],
		['Website', '—']
	] as const;
</script>

<Section first name="customer" title="Customer">
	<Grid minimum="compact">
		{#each values as [label, value] (label)}
			<FieldControl id={`value-${label}`} {label} readonly
				><span data-readonly class="inline-flex text-sm">{value}</span></FieldControl
			>
		{/each}
	</Grid>
</Section>
<Section name="research" title="Research" hint="What the web says" {problems}>
	<Grid minimum="compact">
		<FieldControl id="value-findings" label="Findings" readonly><span>—</span></FieldControl>
		<FieldControl id="value-uses" label="Uses" readonly><span>—</span></FieldControl>
	</Grid>
</Section>
