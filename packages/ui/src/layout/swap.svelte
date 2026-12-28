<!--
@component
A region that shows one view in place of another: top-level apps cut immediately (`direction = 0`, zero latency or
ghosting); sibling pages or sub-tabs pass `direction = 1 | -1` for a crisp 100ms directional micro-slide.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';

	/** The props of `Swap`. */
	export type SwapProps = {
		/** What names the view: another value is another view, mounted anew. */
		view: string;
		/** Directional entrance for sibling views (`1` from right, `-1` from left, `0` instant cut). */
		direction?: -1 | 0 | 1;
		/** The view. */
		children: Snippet;
	};
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	import { directional_enter } from '../behaviors/handover.js';
	import { cn } from '../primitives/utils.js';
	import { SIZE_CLASSES } from './layout.shared.js';

	let { view, direction = 0, children }: SwapProps = $props();
	const FILL = cn('flex min-w-0 flex-col', SIZE_CLASSES.fill);
	// Never slide on the container's very first mount.
	let mounted = false;
	const enter = (el: HTMLElement) => {
		const dir = untrack(() => direction);
		if (mounted && dir !== 0) directional_enter(el, dir, 'x');
		mounted = true;
	};
</script>

<div class={cn(FILL, 'relative isolate overflow-x-clip')} data-layout="swap">
	{#key view}
		<div class={FILL} {@attach enter}>{@render children()}</div>
	{/key}
</div>
