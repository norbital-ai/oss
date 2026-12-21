<script lang="ts">
	import Combobox from '../src/primitives/combobox/combobox.svelte';
	import InputGroup from '../src/primitives/input-group/input-group.svelte';
	import Input from '../src/primitives/input/input.svelte';
</script>

<InputGroup>
	<Input aria-label="Search" />
	<Combobox
		options={[{ value: 'a', label: 'Acme' }]}
		value={null}
		on_change={() => {}}
		placeholder="Company"
	/>
</InputGroup>
