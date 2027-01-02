<!--
@component
A toolbar search trigger and popover with a bound text value or a custom indexed-search body.
@example
<ToolbarSearch label="Search people" bind:value={q} />
-->
<script lang="ts" module>
	import type { ComponentProps, Snippet } from 'svelte';
	import type { Attachment } from 'svelte/attachments';
	import type * as PopoverControls from '../../primitives/popover/index.js';

	/** The shared toolbar search popover; a custom body keeps a view's indexed search UI. */
	type ToolbarSearchProps = {
		/** Whether the popover is open (bindable). Enter or Escape in the default input closes it. */
		open?: boolean;
		/** The search text (bindable), edited by the default input. */
		value?: string;
		/** The trigger's hint and accessible name, and the input's placeholder. */
		label: string;
		/** Highlights the trigger as searching. Default: `value` is not empty. */
		active?: boolean;
		/** Extra classes on the popover panel. */
		panel_class?: string;
		/** Replaces the default focus of the input when the popover opens. */
		on_open_auto_focus?: ComponentProps<typeof PopoverControls.Content>['on_open_auto_focus'];
		/** Extra attributes forwarded to the trigger button (e.g. roving toolbar `item_attrs`). */
		trigger_attrs?: {
			readonly tabindex?: number | undefined;
			readonly onfocus?: (() => void) | undefined;
			readonly [key: `data-${string}`]: string | undefined;
		};
		/** Optional attachment applied to the trigger button (e.g. roving toolbar `item`). */
		trigger_attach?: Attachment<HTMLElement>;
		/** A custom body in place of the default input. */
		children?: Snippet;
	};
</script>

<script lang="ts">
	import Button from '../../primitives/button/button.svelte';
	import Glyph from '../../primitives/icon/Glyph.svelte';
	import * as Popover from '../../primitives/popover/index.js';
	import { cn, ui_text } from '../../primitives/utils.js';

	let {
		open = $bindable(false),
		value = $bindable(''),
		label,
		active,
		panel_class,
		on_open_auto_focus,
		trigger_attrs,
		trigger_attach,
		children
	}: ToolbarSearchProps = $props();
	const t = ui_text();
	let box = $state<HTMLInputElement>();
	// Return to the toolbar on keyboard dismissal, but leave an outside tap in control of focus.
	let dismissedOutside = false;
	const searching = $derived(active ?? value !== '');
</script>

<Popover.Root bind:open>
	<Popover.Trigger>
		{#snippet child({ props })}
			<Button
				{...props}
				{...trigger_attrs}
				{@attach trigger_attach}
				size="icon"
				variant="ghost"
				class={cn(
					'text-foreground/75 hover:text-foreground',
					searching && 'bg-accent text-foreground'
				)}
				hint={label}
				aria-label={label}
				data-search-toggle
				><Glyph name="search" class="size-3.5 pointer-coarse:size-[18px]" /></Button
			>
		{/snippet}
	</Popover.Trigger>
	<Popover.Content
		align="start"
		aria-label={label}
		class={cn(
			'focus-within:border-brand/75 flex w-[min(26rem,calc(100vw-1rem))] flex-col overflow-hidden p-0 transition-colors',
			panel_class
		)}
		data-search-panel
		on_interact_outside={() => {
			dismissedOutside = true;
		}}
		on_close_auto_focus={(event) => {
			if (dismissedOutside) event.preventDefault();
		}}
		on_open_auto_focus={(event) => {
			dismissedOutside = false;
			if (on_open_auto_focus !== undefined) on_open_auto_focus(event);
			else {
				event.preventDefault();
				box?.focus();
			}
		}}
	>
		{#if children}
			{@render children()}
		{:else}
			<div class="flex min-h-9 items-center gap-2 px-2.5">
				<Glyph name="search" class="text-muted-foreground size-3.5 shrink-0" />
				<input
					bind:this={box}
					bind:value
					class="placeholder:text-muted-foreground h-9 min-w-0 flex-1 bg-transparent text-xs outline-none"
					type="search"
					inputmode="search"
					enterkeyhint="search"
					autocomplete="off"
					placeholder={label}
					aria-label={label}
					onkeydown={(event) => {
						if (event.key === 'Enter') open = false;
						if (event.key === 'Escape') {
							// the search is the topmost layer: its Escape must not close the dialog or sheet beneath it
							event.preventDefault();
							event.stopPropagation();
							open = false;
						}
					}}
					data-search
				/>
				{#if value !== ''}
					<button
						type="button"
						class="hit-expand text-muted-foreground hover:bg-surface-hover hover:text-foreground active:bg-accent grid size-5 shrink-0 place-items-center rounded-sm transition-colors"
						aria-label={t('clear')}
						onclick={() => {
							value = '';
							box?.focus();
						}}
					>
						<Glyph name="x" class="size-3" />
					</button>
				{/if}
			</div>
		{/if}
	</Popover.Content>
</Popover.Root>
