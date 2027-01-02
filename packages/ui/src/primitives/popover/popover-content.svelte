<script lang="ts">
	import { untrack, type Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';
	import {
		create_floating,
		create_presence,
		get_joined_selector,
		portal,
		set_joined_selector,
		type FloatingAlign,
		type FloatingSide,
		type PortalTarget
	} from '../../behaviors/index.js';
	import { Stack } from '../../layout/index.js';
	import { reset_inset } from '../../layout/inset.svelte.js';
	import { watchKeyboard } from '../sheet/keyboard.js';
	import { cn, type WithElementRef } from '../utils.js';
	import { get_popover_context } from './context.js';

	let {
		ref = $bindable(null),
		class: className,
		side = 'bottom',
		side_offset = 4,
		align = 'center',
		align_offset = 0,
		avoid_collisions = true,
		collision_padding = 8,
		portal_props,
		same_width = false,
		min_width,
		max_width,
		style = '',
		custom_anchor,
		on_open_auto_focus,
		on_close_auto_focus = (e) => e.preventDefault(),
		on_interact_outside,
		interact_outside_behavior = 'close',
		on_escape_keydown,
		escape_keydown_behavior = 'close',
		force_mount = false,
		onpointerenter,
		onpointerleave,
		children,
		...restProps
	}: WithElementRef<HTMLAttributes<HTMLDivElement>, HTMLElement> & {
		/** Preferred side of the anchor (default `'bottom'`). */
		side?: FloatingSide;
		/** Gap from the anchor in px (default `4`). */
		side_offset?: number;
		/** Cross-axis alignment relative to the anchor (default `'center'`). */
		align?: FloatingAlign;
		/** Shift along the cross axis in px. */
		align_offset?: number;
		/** Flip/shift to stay inside viewport bounds (default `true`). */
		avoid_collisions?: boolean;
		/** Viewport edge gutter in px (default `8`). */
		collision_padding?: number;
		/** Portal target configuration (`{ to?, disabled? }`). */
		portal_props?: { to?: PortalTarget; disabled?: boolean };
		/** Match the trigger's exact width. */
		same_width?: boolean;
		/** Minimum width in pixels, or the anchor's. */
		min_width?: number | 'anchor';
		/** Maximum width in pixels. */
		max_width?: number;
		/** Extra inline styles. */
		style?: string;
		/** Alternate anchor element instead of the trigger. */
		custom_anchor?: HTMLElement | null;
		/** Hook before opening autofocus. */
		on_open_auto_focus?: (event: Event) => void;
		/** Hook before closing focus restoration. */
		on_close_auto_focus?: (event: Event) => void;
		/** Called on outside pointer interaction. */
		on_interact_outside?: (event: Event) => void;
		/** Outside interaction mode. */
		interact_outside_behavior?: 'close' | 'ignore';
		/** Escape keydown hook. */
		on_escape_keydown?: (event: KeyboardEvent) => void;
		/** Escape key behavior. */
		escape_keydown_behavior?: 'close' | 'ignore';
		/** Keep mounted while closed. */
		force_mount?: boolean;
		/** Popover body content. */
		children: Snippet;
	} = $props();

	reset_inset(true);
	const popover = get_popover_context();
	const open = $derived(popover?.open ?? false);
	const group = get_joined_selector();
	// the pickers inside this panel are not segments of the frame the panel hangs from
	set_joined_selector(undefined);
	const joined = $derived(popover !== undefined && group?.has(popover) ? group : undefined);
	const motion = $derived(popover && joined?.motion(popover));

	const presence = create_presence({ open: () => open });
	const floating = create_floating({
		open: () => open,
		anchor: () => custom_anchor ?? popover?.trigger_el ?? null,
		side: () => side,
		align: () => align,
		side_offset: () => side_offset,
		align_offset: () => align_offset,
		padding: () => collision_padding,
		flip: () => avoid_collisions,
		escape: () => escape_keydown_behavior !== 'ignore',
		outside: () => interact_outside_behavior !== 'ignore',
		on_dismiss: (reason, event) => {
			if (reason === 'outside' && joined?.holds(event.target)) return;
			if (reason === 'escape' && on_escape_keydown && event instanceof KeyboardEvent) {
				on_escape_keydown(event);
				if (event.defaultPrevented) return;
			}
			if (reason === 'outside' && on_interact_outside) {
				on_interact_outside(event);
				if (event.defaultPrevented) return;
			}
			popover?.set_open(false);
			if (reason === 'escape' && joined !== undefined)
				popover?.trigger_el?.focus({ preventScroll: true });
		}
	});

	$effect(() => {
		if (!open) return;
		watchKeyboard();
		const trigger = popover?.trigger_el ?? null;
		const openEv = new CustomEvent('popover.openAutoFocus', { cancelable: true });
		on_open_auto_focus?.(openEv);
		return () => {
			const closeEv = new CustomEvent('popover.closeAutoFocus', { cancelable: true });
			on_close_auto_focus?.(closeEv);
			if (!closeEv.defaultPrevented && trigger !== null && trigger.isConnected) {
				trigger.focus({ preventScroll: true });
			}
		};
	});

	// a panel that takes a neighbour's place starts at that one's size, once it is placed itself
	const placed = $derived(open && floating.positioned);
	$effect(() => {
		if (!placed || motion === undefined || popover === undefined) return;
		return untrack(() => joined?.take_place(popover));
	});

	const constrainedWidthStyle = $derived.by(() => {
		if (!min_width && !max_width && !same_width) return '';
		const availableWidth =
			'min(var(--available-width, calc(100vw - 1rem)), calc(100vw - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 1rem))';
		const parts = [same_width ? 'width: var(--anchor-width);' : 'width: max-content;'];
		if (min_width)
			parts.push(
				`min-width: min(${min_width === 'anchor' ? 'var(--anchor-width)' : `${min_width}px`}, ${availableWidth});`
			);
		parts.push(
			`max-width: ${max_width ? `min(${max_width}px, ${availableWidth})` : availableWidth};`
		);
		return parts.join(' ');
	});

	const needsWidthConstraints = $derived(Boolean(min_width || max_width || same_width));
	const combinedStyle = $derived(
		[floating.style, constrainedWidthStyle, style].filter(Boolean).join(' ')
	);

	$effect(() => {
		const el = ref;
		if (el !== null) popover?.set_content(el);
		return () => {
			if (el !== null && popover?.content_el === el) popover.set_content(null);
		};
	});
</script>

{#if presence.present || force_mount}
	<div
		{@attach portal(portal_props?.disabled ? null : portal_props?.to)}
		class="contents"
		data-popover-portal
	>
		<div
			bind:this={ref}
			id={popover?.content_id}
			{@attach floating.content}
			{@attach presence.attach}
			data-slot="popover-content"
			data-state={open ? 'open' : 'closed'}
			data-side={floating.side}
			data-positioned={floating.positioned ? 'true' : undefined}
			data-motion={motion}
			style={combinedStyle}
			onpointerenter={(e) => {
				popover?.hover_enter(e);
				onpointerenter?.(e);
			}}
			onpointerleave={(e) => {
				popover?.hover_leave(e);
				onpointerleave?.(e);
			}}
			class={cn(
				// placed, then shown, in one frame: reduced motion gives every transition 0.01ms, which would show it unplaced first
				'transition-none',
				'z-50 max-h-[min(var(--available-height,calc(100dvh-1rem)),calc(100dvh-env(safe-area-inset-top,0px)-var(--safe-bottom,0px)-var(--keyboard-inset,0px)-1rem))] max-w-[min(var(--available-width,calc(100vw-1rem)),calc(100vw-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px)-1rem))] origin-[var(--floating-origin-x,50%)_var(--floating-origin-y,50%)] overflow-y-auto overscroll-contain rounded-control border bg-popover text-popover-foreground shadow-deep outline-hidden animation-duration-180 ease-spring motion-reduce:animate-none data-[side=bottom]:slide-in-from-top-[2px] data-[side=left]:slide-in-from-right-[2px] data-[side=right]:slide-in-from-left-[2px] data-[side=top]:slide-in-from-bottom-[2px] data-[state=closed]:pointer-events-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=closed]:fill-mode-forwards data-[positioned=true]:data-[state=open]:animate-in data-[positioned=true]:data-[state=open]:fade-in-0 data-[positioned=true]:data-[state=open]:zoom-in-95',
				needsWidthConstraints ? '' : 'p-4',
				needsWidthConstraints ? '' : className
			)}
			{...restProps}
		>
			{#if needsWidthConstraints}
				<Stack gap="none" class={cn('p-4', className)}>
					{@render children()}
				</Stack>
			{:else}
				{@render children()}
			{/if}
		</div>
	</div>
{/if}
