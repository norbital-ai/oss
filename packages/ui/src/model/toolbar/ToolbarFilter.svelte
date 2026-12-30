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
			<button
				{...props}
				{...trigger_attrs}
				{@attach trigger_attach}
				type="button"
				class={cn(
					'border-border bg-card text-foreground/85 hover:bg-accent hover:text-foreground focus-visible:ring-ring relative inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-sm border px-2 text-xs font-medium shadow-2xs transition-colors focus-visible:ring-2 focus-visible:outline-none sm:px-2.5',
					count > 0 && 'border-brand/50 bg-accent text-foreground'
				)}
				aria-label={resolvedLabel}
				title={resolvedLabel}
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
				<span class="hidden sm:inline">{t('filterShort')}</span>
				{#if count > 0}<span
						class="bg-primary text-primary-foreground rounded-full px-1.5 text-xs leading-4.5"
						data-view-count>{count}</span
					>{/if}
			</button>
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
