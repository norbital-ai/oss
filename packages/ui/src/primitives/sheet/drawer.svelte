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
	import { cn } from '../utils.js';
	import Sheet from './sheet.svelte';

	let {
		open = $bindable(false),
		on_open_change,
		path,
		children,
		class: className,
		...rest
	}: DrawerProps = $props();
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

<!-- a phone: as tall as the navigation until dragged or expanded (not a fixed 90%), the grabber clear of the first row, and one safe-area inset (the nav's own footer pads it) -->
<Sheet
	bind:open
	{on_open_change}
	side="left"
	class={cn(
		'bg-sidebar [&:not([data-fullscreen])]:h-[var(--sheet-h,auto)] pt-5 pb-0 data-fullscreen:pt-[calc(1.25rem+env(safe-area-inset-top))] md:w-72 md:pt-0 [&>header]:hidden [&>[data-sheet-body]]:[--sheet-gutter:0px]',
		className
	)}
	{...rest}
>
	<!-- a tapped nav link closes the drawer even when the route does not change -->
	<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
	<div class="contents" onclick={(e) => navigates(e) && close()}>{@render children()}</div>
</Sheet>
