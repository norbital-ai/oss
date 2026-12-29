<script lang="ts">
	import FieldControl from '../src/form/field-control.svelte';
	import Section from '../src/form/section.svelte';
	import Grid from '../src/layout/grid.svelte';

	const PROBLEM = 'Choose the payment terms the customer agreed to';
	let answer = $state.raw<'right' | 'wrong'>('right');
	const error = $derived(answer === 'wrong' ? PROBLEM : undefined);
	const dirty = $derived(answer === 'wrong');
</script>

{#snippet control(id: string)}<input {id} class="h-8 w-full border" />{/snippet}

<div class="grid gap-3 p-4" data-fields>
	<Grid minimum="compact">
		<FieldControl id="terms" label="Payment terms" {error} {dirty}
			>{@render control('terms')}</FieldControl
		>
		<FieldControl id="currency" label="Currency">{@render control('currency')}</FieldControl>
		<FieldControl id="helped" label="Incoterm" help="Who pays the freight" {error}
			>{@render control('helped')}</FieldControl
		>
	</Grid>
	<!-- hardly wider than its label: an icon beside it has no room of its own -->
	<div style="width:12.25rem">
		<FieldControl id="long" label="Estimated date of delivery at port" {error}
			>{@render control('long')}</FieldControl
		>
	</div>
	<!-- a lone large field takes its section's title as its label -->
	<Section name="remarks" title="Remarks">
		<FieldControl id="remarks" label="Remarks" wide {error} {dirty}
			>{@render control('remarks')}</FieldControl
		>
	</Section>
	<p id="after">What follows the fields</p>
</div>
<button type="button" onclick={() => (answer = 'wrong')} data-refuse>Refuse</button>
