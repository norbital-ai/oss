<!-- One folded section of the session rail: its title, what it amounts to, and its detail once opened. -->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import Chevron from './Chevron.svelte';

	let {
		title,
		aside,
		gauge,
		children
	}: { title: string; aside: string; gauge?: Snippet; children: Snippet } = $props();
</script>

<details class="min-w-0">
	<summary
		class="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg text-sm text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden"
	>
		<span>{title}</span>
		<Chevron class="size-3.5" />
		<span class="flex-1"></span>
		{#if aside !== ''}<span class="shrink-0 text-xs tabular-nums">{aside}</span>{/if}
		{@render gauge?.()}
	</summary>
	<div class="pt-1 pb-4 text-xs leading-5">{@render children()}</div>
</details>
