<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';
	import { bind_findable, disclosure_slide } from '../../behaviors/index.js';
	import { cn } from '../utils.js';
	import { get_accordion_item } from './context.js';

	let {
		class: className,
		children,
		force_mount = true,
		hidden_until_found = false,
		...restProps
	}: HTMLAttributes<HTMLDivElement> & {
		/** Keep the transition container mounted cleanly (default `true`). */
		force_mount?: boolean;
		/** Keep closed content findable via Ctrl/Cmd+F (`hidden="until-found"` + `beforematch` reveal). */
		hidden_until_found?: boolean;
		/** Collapsible body content. */
		children?: Snippet;
	} = $props();

	const item = get_accordion_item();
	const open = $derived(item?.open ?? false);
</script>

{#if hidden_until_found && force_mount}
	<div
		id={item?.content_id}
		role="region"
		aria-labelledby={item?.trigger_id}
		data-slot="accordion-content"
		data-state={open ? 'open' : 'closed'}
		class={cn(
			'grid text-sm transition-[grid-template-rows,opacity] duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none',
			open ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
			className
		)}
		{@attach bind_findable({
			open: () => open,
			findable: () => true,
			on_reveal: () => {
				if (!open) item?.toggle();
			}
		})}
		{...restProps}
	>
		<div class="overflow-clip">
			<div class="pt-0 pb-4">
				{@render children?.()}
			</div>
		</div>
	</div>
{:else if open}
	<div
		id={item?.content_id}
		role="region"
		aria-labelledby={item?.trigger_id}
		data-slot="accordion-content"
		data-state="open"
		class={cn('overflow-clip text-sm', className)}
		transition:disclosure_slide
		{...restProps}
	>
		<div class="pt-0 pb-4">
			{@render children?.()}
		</div>
	</div>
{/if}
