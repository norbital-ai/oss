<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';
	import { bind_findable, disclosure_slide } from '../../behaviors/index.js';
	import { cn } from '../utils.js';
	import { get_accordion_item } from './context.js';

	let {
		class: className,
		children,
		reveal = 'unmount',
		...restProps
	}: HTMLAttributes<HTMLDivElement> & {
		/**
		 * `'unmount'` (default): removes closed body from DOM and slides open on expand.
		 * `'hidden-until-found'`: keeps closed body mounted with `hidden="until-found"` for Ctrl/Cmd+F reveal.
		 */
		reveal?: 'unmount' | 'hidden-until-found';
		/** Collapsible body content. */
		children?: Snippet;
	} = $props();

	const item = get_accordion_item();
	const open = $derived(item?.open ?? false);
</script>

{#if reveal === 'hidden-until-found'}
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
