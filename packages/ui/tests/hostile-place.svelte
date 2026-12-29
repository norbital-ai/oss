<script lang="ts" module>
	/** The parent a part is set in: a block, or one of the shrink-to-fit boxes where a squeezed value shows. */
	export type Place = 'block' | 'inline-flex' | 'min-content' | 'auto-track' | 'table' | 'flex-row';
</script>

<script lang="ts">
	import type { Snippet } from 'svelte';
	let {
		place,
		part,
		control = false,
		children
	}: { place: Place; part: string; control?: boolean; children: Snippet } = $props();
	const marks = $derived({ 'data-part': part, 'data-control': control ? '' : undefined });
</script>

{#snippet beside()}<span style="overflow-wrap:normal"
		>{'neighbouring words that want the row '.repeat(8)}</span
	>{/snippet}

{#if place === 'block'}
	<div {...marks}>{@render children()}</div>
{:else if place === 'inline-flex'}
	<div>
		<span {...marks} style="display:inline-flex;max-width:100%;min-width:0"
			>{@render children()}</span
		>
	</div>
{:else if place === 'table'}
	<!-- a table, a min-content track and an unshrinking flex item are as wide as their content: a scroller clips them -->
	<div style="overflow-x:auto">
		<table style="width:100%">
			<tbody><tr><td {...marks}>{@render children()}</td><td>{@render beside()}</td></tr></tbody>
		</table>
	</div>
{:else if place === 'flex-row'}
	<div style="display:flex;gap:8px;overflow-x:auto">
		<div {...marks}>{@render children()}</div>
		<div>{@render beside()}</div>
	</div>
{:else}
	<div
		style="display:grid;gap:8px;overflow-x:auto;grid-template-columns:{place === 'min-content'
			? 'min-content'
			: 'auto'} minmax(0,1fr)"
	>
		<div {...marks} style={place === 'auto-track' ? 'min-width:0' : undefined}>
			{@render children()}
		</div>
		{@render beside()}
	</div>
{/if}
