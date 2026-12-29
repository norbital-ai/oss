<script lang="ts">
	import { dissolve } from '@norbital-ai/ui/behaviors';

	let { read }: { read: { answered: boolean } } = $props();
</script>

<div class="relative flex h-40 flex-col">
	{#if read.answered}<p data-testid="content">Answer</p>
	{:else}<div
			class="skeleton-in h-20"
			aria-busy="true"
			data-testid="skeleton"
			out:dissolve
		></div>{/if}
</div>
