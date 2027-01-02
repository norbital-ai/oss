<!--
@component
A tooltip on hover or focus of its trigger, with a text or snippet body; where nothing hovers, a tap opens it as a popover.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import {
		create_hover_intent,
		type FloatingAlign,
		type FloatingSide
	} from '../../behaviors/index.js';
	import * as Popover from '../popover/index.js';
	import { cn, noHover } from '../utils.js';
	import Content from './tooltip-content.svelte';

	let {
		open: controlledOpen = $bindable(),
		delay_duration = 100,
		disabled = false,
		ignore_non_keyboard_focus = false,
		side = 'top',
		side_offset = 4,
		align = 'center',
		avoid_collisions = true,
		collision_padding = 8,
		text,
		content_class,
		trigger,
		content,
		on_open_change,
		on_open_change_complete,
		disable_hoverable_content = false,
		disable_close_on_trigger_click = false,
		touch_popover
	}: {
		/** Controlled open state; bindable. */
		open?: boolean;
		/** Hover open delay in ms. */
		delay_duration?: number;
		/** When true, renders the trigger without a tooltip. */
		disabled?: boolean;
		/** Only open on keyboard `:focus-visible`, not pointer clicks. */
		ignore_non_keyboard_focus?: boolean;
		/** The trigger's side it opens on; default `top`. */
		side?: FloatingSide;
		/** The gap from the trigger, in px; default 4. */
		side_offset?: number;
		/** Its alignment along that side: `start`, `center` or `end`. */
		align?: FloatingAlign;
		/** Flip/shift the content to keep it on screen (default `true`). */
		avoid_collisions?: boolean;
		/** The viewport gutter kept while avoiding collisions, in px; default 8. */
		collision_padding?: number;
		/** Simple string body. Prefer `content` for richer markup. */
		text?: string | undefined;
		/** Classes on the content surface. */
		content_class?: string;
		/** The element it describes; spread the given `props` onto it. */
		trigger: Snippet<[{ props: Record<string, unknown> }]>;
		/** A rich body, in place of `text`. */
		content?: Snippet;
		/** Called as it opens or closes. */
		on_open_change?: (open: boolean) => void;
		/** Called once open or close settles. */
		on_open_change_complete?: (open: boolean) => void;
		/** Close immediately as the pointer leaves the trigger. */
		disable_hoverable_content?: boolean;
		/** Keep an open tooltip open when clicking the trigger. */
		disable_close_on_trigger_click?: boolean;
		/**
		 * Allow tapping the trigger on touch input to toggle the tooltip as a popover.
		 * Defaults to `true` for non-interactive/disabled/info triggers (auto-suppressed on nested popup triggers);
		 * pass `false` on enabled interactive buttons so taps act without opening a sticky tooltip popover.
		 */
		touch_popover?: boolean;
	} = $props();

	const hasBody = $derived(Boolean(text) || Boolean(content));
	let internalOpen = $state(false);
	let anchorEl = $state<HTMLElement | null>(null);
	let popupEl = $state<HTMLDivElement | null>(null);
	let touchOpen = $state(false);
	let lastPointerType = '';

	const open = $derived(controlledOpen ?? internalOpen);

	function isNestedPopupTrigger(el: Element | null, ownControls?: string): boolean {
		if (el === null || el.matches(':disabled, [aria-disabled="true"]')) return false;
		if (el instanceof HTMLAnchorElement && el.hasAttribute('href')) return true;
		if (ownControls !== undefined) {
			const controls = el.getAttribute('aria-controls');
			return controls !== null && controls !== ownControls;
		}
		const host = el.closest('[aria-haspopup]');
		if (host === null) return false;
		const hasPopup = host.getAttribute('aria-haspopup');
		return Boolean(hasPopup && hasPopup !== 'false');
	}

	function setOpen(next: boolean): void {
		if (next === open) return;
		if (controlledOpen !== undefined) controlledOpen = next;
		internalOpen = next;
		on_open_change?.(next);
		queueMicrotask(() => on_open_change_complete?.(next));
	}

	const hover = create_hover_intent({
		trigger: () => anchorEl,
		popup: () => popupEl,
		open: () => open,
		on_open: () => setOpen(true),
		on_close: () => setOpen(false),
		open_delay: () => delay_duration,
		close_delay: 80,
		hoverable: () => !disable_hoverable_content,
		group: controlledOpen === undefined ? 'tooltip' : null
	});

	// Tooltips stay non-blocking over dialogs (never pushed onto the LIFO dismiss stack).
	$effect(() => {
		if (!open || noHover.current || typeof document === 'undefined') return;
		const onKeydown = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				touchOpen = false;
				hover.close_now();
			}
		};
		document.addEventListener('keydown', onKeydown);
		return () => document.removeEventListener('keydown', onKeydown);
	});

	// On hybrid touch-capable laptops where `(hover: hover)` matches, dismiss tap-opened tooltips on outside tap.
	$effect(() => {
		if (!open || !touchOpen || noHover.current || typeof document === 'undefined') return;
		const onPointerDown = (e: PointerEvent) => {
			const target = e.target;
			if (target instanceof Node && (anchorEl?.contains(target) || popupEl?.contains(target))) {
				return;
			}
			touchOpen = false;
			hover.close_now();
		};
		document.addEventListener('pointerdown', onPointerDown, true);
		return () => document.removeEventListener('pointerdown', onPointerDown, true);
	});

	function isTouchEvent(e: MouseEvent): boolean {
		const pt =
			'pointerType' in e && typeof e.pointerType === 'string' && e.pointerType !== ''
				? e.pointerType
				: lastPointerType;
		lastPointerType = '';
		return pt === 'touch';
	}

	function toggleHybridTouch(e: MouseEvent, target: HTMLElement | null): boolean {
		if (touch_popover === false) return false;
		if (touch_popover === undefined && isNestedPopupTrigger(target)) return false;
		if (target !== null) anchorEl = target;
		e.stopPropagation();
		if (open && touchOpen) {
			touchOpen = false;
			hover.close_now();
		} else {
			touchOpen = true;
			hover.open_now();
		}
		return true;
	}

	const hoverTriggerProps = $derived({
		onpointerdown: (e: PointerEvent) => {
			lastPointerType = e.pointerType;
			if (e.currentTarget instanceof HTMLElement) anchorEl = e.currentTarget;
		},
		onpointerenter: (e: PointerEvent) => {
			if (e.currentTarget instanceof HTMLElement) anchorEl = e.currentTarget;
			hover.enter(e, true);
		},
		onpointerleave: (e: PointerEvent) => hover.leave(e),
		onfocus: (e: FocusEvent) => {
			if (lastPointerType === 'touch') return;
			if (e.currentTarget instanceof HTMLElement) {
				anchorEl = e.currentTarget;
				if (ignore_non_keyboard_focus && !e.currentTarget.matches(':focus-visible')) return;
			}
			hover.open_now();
		},
		onblur: () => {
			touchOpen = false;
			hover.close_now();
		},
		onclick: (e: MouseEvent) => {
			if (isTouchEvent(e)) {
				const target = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
				if (toggleHybridTouch(e, target)) return;
			}
			touchOpen = false;
			if (!disable_close_on_trigger_click) hover.close_now();
		},
		onkeydown: (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				touchOpen = false;
				hover.close_now();
			}
		}
	});
</script>

{#snippet body()}
	{#if content}
		{@render content()}
	{:else}
		<p class="whitespace-pre-line">{text}</p>
	{/if}
{/snippet}

{#if disabled || !hasBody}
	{@render trigger({ props: {} })}
{:else if noHover.current}
	{#if touch_popover === false}
		{@render trigger({ props: {} })}
	{:else}
		<Popover.Root
			bind:open={() => open, (next) => setOpen(next)}
			{on_open_change}
			{on_open_change_complete}
		>
			<Popover.Trigger>
				{#snippet child({ props })}
					{@const ownControls =
						typeof props['aria-controls'] === 'string' ? props['aria-controls'] : undefined}
					{@const baseClick = props.onclick as ((event: MouseEvent) => void) | undefined}
					<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
					<span
						class="contents has-[>:disabled,>[aria-disabled=true]]:inline-flex [&>:disabled]:pointer-events-none"
						onclick={(e) => {
							if (e.target === e.currentTarget) {
								e.stopPropagation();
								setOpen(!open);
							}
						}}
					>
						{@render trigger({
							props: {
								...props,
								onkeydown: undefined,
								onclick: (e: MouseEvent) => {
									const el = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
									if (touch_popover === undefined && isNestedPopupTrigger(el, ownControls)) {
										return;
									}
									e.stopPropagation();
									baseClick?.(e);
								}
							}
						})}
					</span>
				{/snippet}
			</Popover.Trigger>
			<Popover.Content
				{side}
				{side_offset}
				{align}
				{avoid_collisions}
				{collision_padding}
				on_open_auto_focus={(e: Event) => e.preventDefault()}
				class={cn(
					'max-w-[min(20rem,calc(100vw-1rem))] px-3 py-1.5 text-xs leading-snug text-pretty [overflow-wrap:anywhere]',
					// repository-health:allow UI25 -- pass-through of the caller's `content_class` prop; its tokens are literal at the call site
					content_class
				)}
			>
				{@render body()}
			</Popover.Content>
		</Popover.Root>
	{/if}
{:else}
	{#if touch_popover === true}
		<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
		<span
			class="contents has-[>:disabled,>[aria-disabled=true]]:inline-flex [&>:disabled]:pointer-events-none"
			onpointerdown={(e) => {
				if (e.target === e.currentTarget) {
					lastPointerType = e.pointerType;
					anchorEl = e.currentTarget;
				}
			}}
			onpointerenter={(e) => {
				if (e.target === e.currentTarget) {
					anchorEl = e.currentTarget;
					hover.enter(e, true);
				}
			}}
			onpointerleave={(e) => {
				if (e.target === e.currentTarget) hover.leave(e);
			}}
			onclick={(e) => {
				if (e.target === e.currentTarget && isTouchEvent(e)) {
					toggleHybridTouch(e, e.currentTarget);
				}
			}}
		>
			{@render trigger({ props: hoverTriggerProps })}
		</span>
	{:else}
		{@render trigger({ props: hoverTriggerProps })}
	{/if}
	<Content
		bind:ref={popupEl}
		{open}
		instant={hover.instant}
		anchor={anchorEl}
		{side}
		{side_offset}
		{align}
		{avoid_collisions}
		{collision_padding}
		on_pointer_enter={disable_hoverable_content ? undefined : (e) => hover.enter(e, false)}
		on_pointer_leave={disable_hoverable_content ? undefined : (e) => hover.leave(e)}
		class={/* repository-health:allow UI25 -- pass-through of the caller's `content_class` prop; its tokens are literal at the call site */ content_class}
	>
		{@render body()}
	</Content>
{/if}
