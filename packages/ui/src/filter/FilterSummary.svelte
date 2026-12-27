<!--
@component
Renders a filter row's human-readable words on a single truncated line, styling field, operator, value, and join tokens apart with the full text as a tooltip.
-->
<script lang="ts">
	import { cn } from '../primitives/utils.js';
	import { partsText, spaced, type Part } from './text.js';

	let {
		parts,
		class: className
	}: {
		/** Ordered phrase tokens describing the active filter condition. */
		parts: readonly Part[];
		/** Optional extra CSS classes applied to the outer span. */
		class?: string;
	} = $props();
	const ROLE = {
		field: 'text-foreground font-medium',
		op: 'text-muted-foreground',
		value: 'text-foreground',
		join: 'text-muted-foreground italic'
	} as const;
</script>

<span class={cn('min-w-0 truncate', className)} title={partsText(parts)} data-filter-summary
	>{#each parts as p, i (i)}{spaced(parts, i) ? ' ' : ''}<span
			class={ROLE[p.role]}
			data-part={p.role}>{p.text}</span
		>{/each}</span
>
