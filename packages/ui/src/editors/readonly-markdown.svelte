<!--
@component
Renders Markdown text for reading. The Markdown parser loads with the first text shown, never with a page's startup:
until it arrives the text is plain and the block is `aria-busy`.
-->
<script lang="ts">
	// Markdown for reading (`MarkdownEditor readonly`, a preview, a stored document): the kit's typography, no raw HTML.
	import type { HTMLAttributes } from 'svelte/elements';
	import { cn } from '../primitives/utils.js';
	import { markdown_blocks } from './markdown.js';

	// other attributes (`id`, `data-*`, `aria-*`) reach the rendered block
	let {
		value,
		breaks = false,
		class: className,
		...rest
	}: {
		/** The Markdown text; raw HTML is escaped and script-capable links neutered. */
		value: string;
		/** Each newline is a line break, as a person typed it (a chat message), not a soft wrap. */
		breaks?: boolean;
		/** Classes for the rendered block. */
		class?: string;
	} & Omit<HTMLAttributes<HTMLDivElement>, 'class'> = $props();
	// a block whose HTML did not change keeps its elements, so text that grows redraws only its last one
	const blocks = $derived(markdown_blocks(value, breaks));
</script>

<!-- markdown_blocks escapes raw HTML and neuters script-capable hrefs; busy until it can, so a print waits for the Markdown -->
<div
	{...rest}
	class={cn(
		// a wide table scrolls across inside itself; the page keeps the one vertical scroll
		'prose prose-sm max-w-none min-w-0 [overflow-wrap:anywhere] [&_a[data-mention-link]]:inline [&_a[data-mention-link]]:rounded [&_a[data-mention-link]]:bg-info/15 [&_a[data-mention-link]]:px-1 [&_a[data-mention-link]]:py-0.5 [&_a[data-mention-link]]:font-medium [&_a[data-mention-link]]:text-info [&_a[data-mention-link]]:no-underline [&_a[data-mention-link]]:hover:bg-info/25 [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_table]:block [&_table]:w-max [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:[overflow-wrap:normal]',
		blocks === undefined && 'whitespace-pre-wrap',
		className
	)}
	aria-busy={blocks === undefined || undefined}
	data-markdown
>
	{#if blocks === undefined}{value}{:else}{#each blocks as html, at (at)}{@html html}{/each}{/if}
</div>
