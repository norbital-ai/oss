<script lang="ts">
	import Combobox from '../src/primitives/combobox/combobox.svelte';
	import type { ComboboxOption } from '../src/primitives/combobox/combobox.svelte';
	type Props = { on_change: (next: string | null) => void; value?: string | null };
	let { on_change, value = null }: Props = $props();
	let options = $state<readonly ComboboxOption[]>([
		{ value: 'a', label: 'Alice' },
		{ value: 'b', label: 'Bob' }
	]);
	let status = $state<'idle' | 'loading'>('idle');
	/** What the server answers with. */
	export function answer(next: readonly ComboboxOption[]) {
		options = next;
		status = 'idle';
	}
</script>

<Combobox
	{options}
	{status}
	{value}
	clearable
	aria-label="Person"
	on_search={(query) => {
		if (query !== '') status = 'loading';
	}}
	{on_change}
/>
