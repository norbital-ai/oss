<!--
@component
A dense log: one fixed-height line per event (a JSON payload previewed, highlighted and truncated), oldest first,
following the tail, under CustomView's toolbar (search, filter and sort over its
level, message and source). It fills its parent.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { UiContext } from '../client/contract.js';
	import type { LogLine } from './logs.js';

	/** The props of `LogView`. */
	export type LogViewProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** Oldest first; new events append. */
		rows: readonly LogLine[];
		/** Keep the newest line in view; scrolling up pauses it. */
		follow?: boolean;
		/** The toolbar's view-local controls, before search (a title, a scope picker, a run picker). */
		controls?: Snippet;
		/** Before Follow (an Auto-refresh toggle). */
		trailing?: Snippet | undefined;
		/** No lines: this snippet instead of an empty log (what writes here). */
		empty?: Snippet;
	};
</script>

<script lang="ts">
	import CustomView from '../model/CustomView.svelte';
	import { cn, ui_text } from '../primitives/utils.js';
	import LogLines from './LogLines.svelte';

	let {
		ctx,
		rows,
		follow = $bindable(true),
		controls,
		trailing,
		empty
	}: LogViewProps = $props();
	const t = ui_text();
</script>

{#snippet tail()}
	{@render trailing?.()}
	<button
		type="button"
		aria-pressed={follow}
		onclick={() => (follow = !follow)}
		class={cn('h-8 @max-sm:min-h-11 rounded border px-2 text-xs', follow && 'bg-foreground text-background')}
		>{follow ? t('following') : t('follow')}</button
	>
{/snippet}

<CustomView
	{ctx}
	of={rows}
	fields={['level', 'message', 'source']}
	key="logs"
	toolbar={{ title: false, description: false, controls, trailing: tail }}
	empty={empty ?? false}
>
	{#snippet children(shown)}<LogLines {ctx} rows={shown} bind:follow />{/snippet}
</CustomView>
