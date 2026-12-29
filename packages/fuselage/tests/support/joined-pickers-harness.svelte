<script lang="ts">
	import Combobox from '../../../ui/src/primitives/combobox/combobox.svelte';
	import InputGroup from '../../../ui/src/primitives/input-group/input-group.svelte';
	import InputGroupLabel from '../../../ui/src/primitives/input-group/input-group-label.svelte';
	import TimeInput from '../../../ui/src/kinds/time-input.svelte';

	const ctx = { ui: { kinds: { locale: 'en-GB' } } };
	let step = $state<string | null>('day'),
		on = $state<string | null>('2026-06-29');
</script>

<div style="padding:16px">
	<InputGroup label="Period" for="step" class="min-w-96">
		<Combobox
			id="step"
			searchable={false}
			options={['All dates', 'Day', 'Week', 'Month', 'Year'].map((label) => ({
				value: label.toLowerCase(),
				label
			}))}
			value={step}
			on_change={(next) => (step = next)}
		/>
		<InputGroupLabel for="on">Order date</InputGroupLabel>
		<TimeInput
			{ctx}
			id="on"
			of="date"
			value={on}
			on_change={(next: string | null) => (on = next)}
		/>
	</InputGroup>
</div>
