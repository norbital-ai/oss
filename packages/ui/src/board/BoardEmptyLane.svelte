<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	import { words_of } from '../client/context.js';
	import { msg } from '../text/messages.js';

	let { ctx, grid = false }: { ctx: UiContext; grid?: boolean } = $props();
	const words = $derived(words_of(ctx));
</script>

<!-- an empty lane remains a quiet drop target without repeated boxed widgets -->
<div
	class={[
		'flex min-h-12 items-start px-[13px] pt-1 text-left',
		grid && 'col-span-full items-center justify-center py-8 text-center'
	]}
	data-lane-empty
>
	<p class="text-content-tertiary text-xs">{msg(words, 'board.laneEmpty')}</p>
</div>
