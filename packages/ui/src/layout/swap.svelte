<!--
@component
A region that shows one view in place of another: a page, a system screen. The view left stays in sight, still and inert,
until the next has its first reads (300 ms at most), then the two cross-fade, so a change of page never blinks.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';

	/** The props of `Swap`. */
	export type SwapProps = {
		/** What names the view: another value is another view, mounted anew. */
		view: string;
		/** The view. */
		children: Snippet;
	};
</script>

<script lang="ts">
	import { hand_over } from '../behaviors/handover.js';
	import { cn } from '../primitives/utils.js';
	import { SIZE_CLASSES } from './layout.shared.js';

	let { view, children }: SwapProps = $props();
	const FILL = cn('flex min-w-0 flex-col', SIZE_CLASSES.fill);
</script>

<div class={cn(FILL, 'relative isolate')} data-layout="swap">
	{#key view}
		<div class={FILL} out:hand_over>{@render children()}</div>
	{/key}
</div>
