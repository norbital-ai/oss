<script lang="ts">
	import { untrack } from 'svelte';
	import { create_values, on_created_callback } from '../src/record/navigation.js';

	let {
		on_read
	}: {
		on_read: (result: {
			values: Partial<{ project: string; count: number }>;
			on_created: ((id: string) => void) | undefined;
		}) => void;
	} = $props();

	const values = create_values<{ project: string; count: number }>();
	const on_created = on_created_callback();
	untrack(() => on_read)({ values, on_created });
</script>
