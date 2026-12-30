<!--
@component
A toolbar filter trigger with an active-condition count and a popover for custom filter controls.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { Attachment } from 'svelte/attachments';

	/** The shared toolbar filter trigger and popover, independent of a model or tenant. */
	type ToolbarFilterProps = {
		open?: boolean;
		count?: number;
		label?: string;
		panel_class?: string;
		on_open_change?: (open: boolean) => void;
		/** Extra attributes forwarded to the trigger button (e.g. roving toolbar `item_attrs`). */
		trigger_attrs?: {
			readonly tabindex?: number | undefined;
			readonly onfocus?: (() => void) | undefined;
			readonly [key: `data-${string}`]: string | undefined;
		};
		/** Optional attachment applied to the trigger button (e.g. roving toolbar `item`). */
		trigger_attach?: Attachment<HTMLElement>;
		children: Snippet;
	};
	/** Focuses the panel's describe box, else its first text input; false while it has none. */
	export function focus_first_input(panel: HTMLElement | null): boolean {
		const input =
			panel?.querySelector<HTMLInputElement>('[data-describe] input:not([disabled])') ??
			panel?.querySelector<HTMLInputElement>('input:not([type=checkbox]):not([disabled])') ??
			null;
		if (input === null) return false;
		input.focus({ preventScroll: true });
		return true;
	}
</script>

<script lang="ts">
	import Button from '../../primitives/button/button.svelte';
	import * as Popover from '../../primitives/popover/index.js';
	import { cn, ui_text } from '../../primitives/utils.js';

	let {
		open = $bindable(false),
		count = 0,
		label,
		panel_class,
		on_open_change,
		trigger_attrs,
		trigger_attach,
		children
	}: ToolbarFilterProps = $props();
	const t = ui_text();
	const resolvedLabel = $derived(label ?? t('filterAndSort'));
	let panelEl = $state<HTMLElement | null>(null);
</script>

<Popover.Root bind:open on_open_change={(value) => on_open_change?.(value)}>
	<Popover.Trigger>
		{#snippet child({ props })}
			<Button
				{...props}
				{...trigger_attrs}
				{@attach trigger_attach}
				size={count > 0 ? 'default' : 'icon'}
				variant="ghost"
				class={cn(
					'shrink-0 gap-1 text-foreground/75 hover:text-foreground',
					count > 0 && 'bg-accent px-2 text-foreground'
				)}
				hint={resolvedLabel}
				aria-label={resolvedLabel}
				data-view-popover
				data-view-trigger
			>
				<svg
					viewBox="0 0 24 24"
					class="size-3.5 shrink-0 pointer-coarse:size-[18px]"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
					aria-hidden="true"
					data-icon="sliders"
				>
					<path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4" />
				</svg>
				{#if count > 0}<span
						class="bg-primary text-primary-foreground rounded-full px-1.5 text-xs leading-5"
						data-view-count>{count}</span
					>{/if}
			</Button>
		{/snippet}
	</Popover.Trigger>
	<Popover.Content
		bind:ref={panelEl}
		align="start"
		role="dialog"
		aria-label={resolvedLabel}
		class={cn(
			'flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-3 p-3',
			'[&_input:not([type=checkbox])]:min-h-(--hit-target) [&_select]:min-h-(--hit-target)',
			panel_class
		)}
		data-view-panel
		on_open_auto_focus={(event) => {
			if (focus_first_input(panelEl)) {
				event.preventDefault();
			} else {
				requestAnimationFrame(() => {
					if (open) focus_first_input(panelEl);
				});
			}
		}}
	>
		{@render children()}
	</Popover.Content>
</Popover.Root>
