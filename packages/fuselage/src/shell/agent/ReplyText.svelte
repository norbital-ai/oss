<script lang="ts">
	// A reply's Markdown; while it is written, at the pace it is written (`paced`).
	import { ReadonlyMarkdown } from '@norbital-ai/ui';
	import { paced } from './paced.svelte.ts';

	let { text, writing }: { text: string; writing: boolean } = $props();
	const shown = paced(() => ({ text, writing }));
</script>

<ReadonlyMarkdown
	value={shown.text}
	class="pointer-coarse:text-base pointer-coarse:leading-6 prose-pre:bg-muted prose-pre:text-foreground"
/>
