<script lang="ts">
	// A confirmation card under the shell's registry of representations.
	import { provide_representations } from '@norbital-ai/ui';
	import type { ComponentProps } from 'svelte';
	import ConfirmCard from '../../src/shell/agent/ConfirmCard.svelte';

	let {
		representations,
		...card
	}: ComponentProps<typeof ConfirmCard> & {
		representations: Parameters<typeof provide_representations>[0];
	} = $props();
	// svelte-ignore state_referenced_locally
	provide_representations(representations);
</script>

<ConfirmCard {...card} />
