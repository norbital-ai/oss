<!--
@component
One value that changed, where it stands: what it was, struck through, then what it is. Only `was` is a value taken away;
only `now` is one put where there was none.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { ui_text } from '../primitives/utils.js';

	let {
		was,
		now,
		dense = false
	}: {
		/** The value before; left out when there was none. */
		was?: Snippet | undefined;
		/** The value now; left out when it was taken away. */
		now?: Snippet | undefined;
		/** A table's cell: what it was takes a small line above, so the cell grows no wider. */
		dense?: boolean | undefined;
	} = $props();
	const t = ui_text();
</script>

<span class="changed" class:dense
	>{#if was}<del data-before aria-label={t('previousValue')}>{@render was()}</del>{/if}{#if now}<ins
			data-after
			aria-label={t('newValue')}>{@render now()}</ins
		>{/if}</span
>

<style>
	.changed {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 2px 8px;
		min-width: 0;
		margin-inline: -4px;
	}
	/* a field's line: stacked values keep off the label as one value does */
	:global([data-field-body]) > .changed {
		padding-block: 5px;
	}
	del,
	ins {
		display: inline-flex;
		align-items: center;
		min-width: 0;
		max-width: 100%;
		padding: 1px 4px;
		border-radius: 3px;
	}
	del {
		color: var(--color-destructive);
		background: color-mix(in oklab, var(--color-destructive) 8%, transparent);
		text-decoration: line-through;
	}
	ins {
		color: var(--color-success);
		background: color-mix(in oklab, var(--color-success) 8%, transparent);
		text-decoration: none;
	}
	.changed :global([data-enum-value]) {
		color: inherit;
		background: transparent;
	}
	.changed :global([data-readonly]) {
		color: inherit;
	}
	.changed :global([data-readonly] button:not([data-copy-value])) {
		display: none;
	}
	del :global(span) {
		text-decoration: inherit;
	}
	del :global([role='checkbox']) {
		position: relative;
	}
	del :global([role='checkbox']):after {
		content: '';
		position: absolute;
		left: -2px;
		right: -2px;
		top: 50%;
		border-top: 1px solid var(--color-destructive);
		transform: rotate(-35deg);
	}
	.dense {
		flex-flow: column;
		align-items: stretch;
		gap: 0;
		margin-inline: 0;
	}
	.dense > del,
	.dense > ins {
		display: block;
		overflow: hidden;
		padding: 0;
		border-radius: 0;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.dense > del {
		background: transparent;
		font-size: var(--text-tiny);
		line-height: 0.75rem;
	}
	.dense > del :global(*) {
		font-size: inherit;
		line-height: inherit;
	}
</style>
