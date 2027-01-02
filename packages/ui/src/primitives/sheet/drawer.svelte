<!--
@component
The mobile navigation drawer: a `Sheet` (the phone's bottom drawer, a left panel on a wide screen) that closes when
the route changes. It has no header: the navigation, flush to its edges in the sidebar's one tone, is the whole drawer.
-->
<script lang="ts" module>
	import type { SheetProps } from './sheet.svelte';

	/** The mobile nav drawer: a left `Sheet` that also closes on navigation. */
	export type DrawerProps = Omit<SheetProps, 'side'> & {
		/** The current route (pathname + search); the drawer closes when it changes. */
		path: string;
	};

	type Clicked = Pick<
		MouseEvent,
		'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'defaultPrevented' | 'target'
	>;

	/** Whether a click inside a drawer navigates in place (a plain click on a link), so the drawer should close. */
	export function navigates(event: Clicked): boolean {
		if (
			event.defaultPrevented ||
			event.button !== 0 ||
			event.metaKey ||
			event.ctrlKey ||
			event.shiftKey ||
			event.altKey
		)
			return false;
		const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
		return !!link && (link.getAttribute('target') ?? '_self') === '_self';
	}
</script>

<script lang="ts">
	import { watch } from '../../behaviors/index.js';
	import { cn, ui_text } from '../utils.js';
	import Sheet from './sheet.svelte';

	let {
		open = $bindable(false),
		on_open_change,
		path,
		children,
		class: className,
		...rest
	}: DrawerProps = $props();
	const t = ui_text();
	const close = () => {
		open = false;
		on_open_change?.(false);
	};
	watch(
		() => path,
		() => close(),
		{ lazy: true }
	);
</script>

<!-- a phone: at least 3/4 of the screen (75dvh) until manually dragged or expanded, capped at 90dvh so the top scrim stays clear, the grabber clear of the first row, and one safe-area inset (the nav's own footer pads it) -->
<Sheet
	bind:open
	{on_open_change}
	side="left"
	class={cn(
		'bg-sidebar [&:not([data-fullscreen])]:h-[var(--sheet-h,auto)] [&:not([data-fullscreen]):not([data-sheet-sized])]:min-h-[75dvh] [&:not([data-fullscreen])]:max-h-[calc(90dvh-var(--keyboard-inset,0px))] pt-8 pb-0 data-fullscreen:pt-[calc(2rem+env(safe-area-inset-top,0px))] md:w-72 md:h-full md:min-h-0 md:max-h-full md:pt-0 [&>header]:hidden [&>[data-sheet-body]]:[--sheet-gutter:0px]',
		className
	)}
	{...rest}
>
	<!-- Reachable close control in the grabber strip when the headerless drawer is expanded on mobile. -->
	<button
		type="button"
		data-drawer-close
		aria-label={t('close')}
		onclick={close}
		class="hit-expand text-muted-foreground hover:bg-muted hover:text-foreground active:bg-accent focus-visible:ring-ring/40 absolute top-0 right-1.5 z-20 grid size-8 place-items-center rounded-md [--hit-target:0px] focus-visible:ring-2 focus-visible:outline-none [[data-fullscreen]_&]:top-[env(safe-area-inset-top,0px)] md:hidden"
	>
		<svg
			viewBox="0 0 24 24"
			class="size-4"
			fill="none"
			stroke="currentColor"
			stroke-width="2"
			stroke-linecap="round"
			aria-hidden="true"
		>
			<path d="M18 6 6 18M6 6l12 12" />
		</svg>
	</button>
	<!-- a tapped nav link closes the drawer even when the route does not change -->
	<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
	<div class="contents" onclick={(e) => navigates(e) && close()}>{@render children()}</div>
</Sheet>
