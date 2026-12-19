<script lang="ts">
	import Combobox from '../src/primitives/combobox/combobox.svelte';
	let value = $state<string | null>(null);
	const options = [
		{ value: 'a', label: 'Alice' },
		{ value: 'b', label: 'Bob' }
	];
</script>

<Combobox
	{options}
	{value}
	clearable
	aria-label="Person"
	on_change={(next) => {
		value = next;
	}}
/>
