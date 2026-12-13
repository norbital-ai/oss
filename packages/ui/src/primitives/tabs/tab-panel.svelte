<script lang="ts">
	import type { Snippet } from 'svelte';
	import { provisional_inset } from '../../layout/inset.svelte.js';
	import { INSET_X_CLASS } from '../../layout/layout.shared.js';
	import { cn } from '../utils.js';

	let {
		id,
		labelled_by,
		active,
		label,
		vertical = false,
		children,
		class: className
	}: {
		id: string;
		labelled_by: string;
		active: boolean;
		label: string;
		vertical?: boolean;
		children: Snippet;
		class?: string;
	} = $props();
	const inset = provisional_inset();
</script>

<div
	role="tabpanel"
	{id}
	aria-labelledby={labelled_by}
	aria-label={label}
	hidden={!active}
	data-folded-into={active ? undefined : labelled_by}
	data-state={active ? 'active' : 'inactive'}
	class={cn(
		'min-h-0 min-w-0 overflow-x-clip overflow-y-auto data-[state=active]:animate-[norbital-fade-in_var(--motion-fast)_var(--ease-out)] motion-reduce:animate-none',
		// The strip already separates the panel from the first scrollport. Keep its side and bottom insets.
		vertical
			? '@max-2xl:[&>:first-child:is([data-scroll-inset],[data-bound-inset])]:pt-0'
			: '[&>:first-child:is([data-scroll-inset],[data-bound-inset])]:pt-0',
		inset.padded && [INSET_X_CLASS, vertical && '@2xl:ps-0'],
		className
	)}
>
	{@render children()}
</div>
