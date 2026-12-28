<!--
@component
A panel sliding in from an edge over the page, with a heading, header actions and a close button. On a phone every sheet
is the same bottom drawer: rounded on top, its grabber or header dragged to resize it, the grabber tapped to take the
whole screen, and the page behind held still. On a wide screen a right sheet drags wider or narrower by its left edge
and goes full screen from its header.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';

	/** Open sheets, innermost last; Esc closes only the last. */
	export const openSheets: object[] = [];

	/** Bumped on every push and pop so a sheet's depth and topmost state stay reactive. */
	let sheetRevision = $state(0);

	/** Push a sheet without ever leaving a duplicate in the stack. */
	export const pushSheet = (sheet: object): void => {
		const index = openSheets.indexOf(sheet);
		if (index >= 0) openSheets.splice(index, 1);
		openSheets.push(sheet);
		sheetRevision += 1;
	};

	/** Remove a sheet by identity; an absent sheet never removes the topmost other one. */
	export const popSheet = (sheet: object): void => {
		const index = openSheets.indexOf(sheet);
		if (index < 0) return;
		openSheets.splice(index, 1);
		sheetRevision += 1;
	};

	/** The props of `Sheet`: `open`, the side, the title or header, actions and body. */
	export type SheetProps = {
		/** Whether it shows; bindable. */
		open?: boolean;
		/** Called with `false` once a close the sheet itself asked for (scrim, Escape, close button, drag) has animated out. */
		on_open_change?: (open: boolean) => void;
		/** The wide-screen edge it slides from; default `right`. On a phone every sheet is the bottom drawer. */
		side?: 'left' | 'right';
		/** The heading and accessible name; a record view inside that claims the header names the dialog when this is absent. */
		title?: string;
		/** Replaces the heading (a record label with badges); the close button stays. */
		header?: Snippet;
		/** Control before the heading (for example a Back button when tunneling through stacked records). */
		leading?: Snippet | undefined;
		/** Header content beside the close button (record actions). */
		actions?: Snippet;
		/** Called on Escape before closing; return `true` to handle (e.g. pop one tunneled record) without closing the sheet. */
		on_escape?: (() => boolean) | undefined;
		/** Pinned bottom action bar below the scrollable body. */
		footer?: Snippet | undefined;
		/** The body, scrolled below the header. */
		children: Snippet;
		/** Classes on the panel. */
		class?: string;
		/**
		 * What its dragged width and full-screen state are remembered under, in this browser: a record's sheet passes its
		 * model, so every record of that model opens as the last one was left. Default: `title`, else one shared name.
		 */
		memory?: string;
	};
</script>

<script lang="ts">
	import { onDestroy, setContext } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import {
		bind_drag,
		create_dismiss,
		create_resize,
		create_velocity_tracker,
		PersistedState,
		watch
	} from '../../behaviors/index.js';
	import { reset_inset } from '../../layout/inset.svelte.js';
	import { TAB_LEVEL } from '../tabs/level.js';
	import { cn, ui_text } from '../utils.js';
	import { watchKeyboard } from './keyboard.js';

	let {
		open = $bindable(false),
		on_open_change,
		side = 'right',
		title,
		header,
		leading,
		actions,
		on_escape,
		footer,
		children,
		class: className,
		memory
	}: SheetProps = $props();
	type Presence =
		| { readonly kind: 'closed' }
		| { readonly kind: 'open' }
		| {
				readonly kind: 'leaving';
				readonly gen: number;
				readonly animations: readonly Animation[];
				readonly notify: boolean;
		  };
	let presence = $state.raw<Presence>(open ? { kind: 'open' } : { kind: 'closed' });
	const shown = $derived(presence.kind !== 'closed');
	let depth = $state(0);
	const t = ui_text();
	const me = {};
	// a record view inside claims this header for its label, pills and actions: one header, not two
	let claimed = $state<Snippet | null>(null);
	setContext(Symbol.for('ui.sheet.header'), (s: Snippet | null) => (claimed = s));
	// the line above the claimed heading (a record's model, "Variation"): a row of its own, so the toggles
	// centre on the title, not on the two lines
	let eyebrow = $state<string | null>(null);
	setContext(Symbol.for('ui.sheet.eyebrow'), (text: string | null) => (eyebrow = text));
	// a record view inside names the dialog for screen readers: its own heading, never the model noun alone
	let name = $state<string | null>(null);
	setContext(Symbol.for('ui.sheet.name'), (text: string | null) => (name = text));
	// the record's actions beside full screen
	let chrome = $state<{ tools: Snippet } | null>(null);
	setContext(Symbol.for('ui.sheet.chrome'), (c: { tools: Snippet } | null) => (chrome = c));
	// an overlay is a new page edge, a new tab hierarchy and a new record frame (an opener's carried record is not a parent)
	reset_inset(true);
	setContext(TAB_LEVEL, undefined);
	setContext('ui.views.record', undefined);

	/** A close this sheet was asked for (not the owner closing it): the owner hears after the panel has left. */
	let pendingNotify = false;
	let leaveGen = 0;

	// closing never asks: a form keeps its draft in this browser, and reopening the record resumes it
	const close = () => {
		pendingNotify = true;
		open = false;
	};
	// a record view inside closes the sheet once its task ends (an approval decision)
	setContext(Symbol.for('ui.sheet.close'), close);
	function cancelLeaving() {
		leaveGen += 1;
		if (presence.kind === 'leaving') {
			for (const anim of presence.animations) anim.cancel();
		}
		pendingNotify = false;
	}
	onDestroy(cancelLeaving);
	watch(
		() => open,
		(isOpen) => {
			if (!isOpen) return void leave();
			cancelLeaving();
			presence = { kind: 'open' };
			watchKeyboard();
			pushSheet(me);
			depth = openSheets.length - 1;
			return () => popSheet(me);
		}
	);

	const right = $derived(side === 'right');
	const top = $derived(sheetRevision >= 0 && openSheets.at(-1) === me);
	const wide = new MediaQuery('min-width: 48rem');
	const still = new MediaQuery('(prefers-reduced-motion: reduce)');
	/** A phone's sheet rises from the bottom; a wide screen's slides in from its edge. */
	const shift = () => ({ x: wide.current ? (right ? 16 : -16) : 0, y: wide.current ? 0 : 16 });
	let scrim = $state<HTMLElement | null>(null);
	/** A phone's sheet drops away; a wide screen's slides out to its edge. In a DOM without WAAPI it closes at once. */
	async function leave() {
		if (presence.kind !== 'open') return;
		const notify = pendingNotify;
		pendingNotify = false;
		const gen = ++leaveGen;
		const finish = () => {
			if (gen !== leaveGen) return;
			presence = { kind: 'closed' };
			if (notify) on_open_change?.(false);
		};
		const { x, y } = shift();
		const frames = [
			{ opacity: 1, transform: 'translate3d(0, 0, 0)' },
			{ opacity: 0, transform: `translate3d(${x}px, ${y}px, 0)` }
		];
		// both hold their last frame until the sheet is removed: an ended animation snaps back to its start, and the scrim
		// (ending first) flashed back to full dim behind the leaving panel
		const options = {
			duration: still.current ? 0 : 160,
			easing: 'cubic-bezier(0.23, 1, 0.32, 1)',
			fill: 'forwards' as const
		};
		const moves =
			panel !== null && typeof panel.animate === 'function' ? panel.animate(frames, options) : null;
		const fades =
			scrim !== null && typeof scrim.animate === 'function'
				? scrim.animate([{ opacity: 1 }, { opacity: 0 }], {
						...options,
						duration: still.current ? 0 : 140
					})
				: null;
		if (still.current || (moves === null && fades === null)) return finish();
		const animations = [moves, fades].filter((a): a is Animation => a !== null);
		presence = { kind: 'leaving', gen, animations, notify };
		await Promise.allSettled(animations.map((a) => a.finished));
		finish();
	}
	// its width and full-screen state, as this browser last left a sheet of this name: reactive to `memory` so
	// tunneling between representations inside one persistent sheet glides to each model's own saved preference
	const memoryKey = $derived(`ui.sheet.${memory ?? title ?? 'sheet'}`);
	const saved = new PersistedState<{ width: number | null; full: boolean }>(() => memoryKey, {
		width: null,
		full: false
	});
	const savedWidth = $derived(
		typeof saved.current.width === 'number' && saved.current.width > 0 ? saved.current.width : null
	);
	const full = $derived(saved.current.full === true);
	let dragWidth = $state<number | null>(null);
	const width = $derived(dragWidth ?? savedWidth);
	const setFull = (next: boolean) => {
		if (saved.current.full !== next) saved.current = { ...saved.current, full: next };
	};
	watch(
		() => memoryKey,
		() => {
			dragWidth = null;
		},
		{ lazy: true }
	);
	let height = $state<number | null>(null);
	let panel = $state<HTMLElement | null>(null);
	// a right sheet never covers the workspace sidebar: the shell publishes its width as `--shell-sidebar-width`
	function sidebar(): number {
		if (panel === null) return 0;
		const v = getComputedStyle(panel).getPropertyValue('--shell-sidebar-width').trim(),
			n = parseFloat(v) || 0;
		return v.endsWith('rem')
			? n * parseFloat(getComputedStyle(document.documentElement).fontSize)
			: n;
	}
	const clamp = (w: number) =>
		Math.round(Math.min(Math.max(w, 300), innerWidth * 0.9, innerWidth - sidebar()));
	const keep = (w: number) => {
		const next = clamp(w);
		dragWidth = null;
		saved.current = { ...saved.current, width: next };
	};
	const resizer = create_resize({
		value: () => panel?.offsetWidth ?? width ?? 640,
		on_change: (next) => {
			dragWidth = next;
		},
		on_commit: (final) => keep(final),
		on_dragging: (dragging) => {
			if (!dragging) dragWidth = null;
		},
		axis: 'horizontal',
		invert: true,
		min: 300,
		max: () => Math.min(innerWidth * 0.9, innerWidth - sidebar()),
		step: 24,
		label: t('resize')
	});
	const dismiss = create_dismiss({
		open: () => open,
		escape: true,
		outside: false,
		modal: true,
		on_dismiss: () => {
			if (on_escape?.() === true) return;
			close();
		}
	});
	// the phone drawer's grabber and header: a drag sets its height, up to the whole screen (held near the top it takes
	// the screen, below a quarter of it the drawer closes); a tap on the grabber (its click, unless it dragged) expands it
	let dragged = false;
	let dragHeightStart = 0;
	const dragVelocity = create_velocity_tracker();
	const drawerDrag = bind_drag({
		threshold: 4,
		disabled: () => wide.current || panel === null,
		on_start: (e) => {
			if (e.target instanceof Element && e.target.closest('header button, header a')) return false;
			if (panel === null) return false;
			dragHeightStart = panel.offsetHeight;
			dragVelocity.reset();
			dragVelocity.add(e.clientY, e.timeStamp);
			dragged = true;
			setFull(false);
			return true;
		},
		on_move: ({ dy, y, event }) => {
			dragVelocity.add(y, event.timeStamp);
			height = Math.round(Math.min(Math.max(dragHeightStart - dy, 120), innerHeight));
		},
		on_end: (_e, canceled) => {
			const vel = dragVelocity.velocity();
			if (canceled) {
				height = null;
				return;
			}
			if (height === null) return;
			if (height < innerHeight / 4 || vel > 0.45) {
				height = null;
				close();
			} else if (height > innerHeight - 64 || vel < -0.55) {
				height = null;
				setFull(true);
			}
		}
	});
</script>

{#if shown}
	<!-- non-modal on a wide screen: no backdrop, no focus trap, no scroll lock; the page behind stays clickable and typeable.
	     A phone's drawer has no ×: a tap outside it (this scrim) or a swipe down on its grabber dismisses it, and the page
	     behind holds still -->
	<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
	{#if top || !open}
		<div
			bind:this={scrim}
			data-sheet-scrim
			data-sheet-top={top || undefined}
			style="z-index:{40 + depth}"
			class={cn(
				'fixed inset-0 animate-in touch-none bg-black/40 fade-in-0 animation-duration-150 ease-out motion-reduce:animate-none md:hidden',
				presence.kind === 'leaving' && 'pointer-events-none'
			)}
			onclick={close}
		></div>
	{/if}
	<div
		bind:this={panel}
		{@attach dismiss.surface}
		role="dialog"
		aria-modal="false"
		aria-label={title ?? name}
		data-sheet-side={side}
		data-sheet-top={top || undefined}
		data-sheet-depth={depth}
		data-fullscreen={full || undefined}
		style={[
			`z-index:${40 + depth}`,
			right && !full && width !== null ? `--sheet-w:${width}px` : '',
			!full && height !== null ? `--sheet-h:${height}px` : ''
		].join(';') || undefined}
		class={cn(
			// a phone: one bottom drawer for every side, its top corners a squircle; expanded, the whole screen
			'bg-popover text-popover-foreground fixed inset-x-0 bottom-[var(--keyboard-inset,0px)] z-40 flex max-h-[calc(100dvh-var(--keyboard-inset,0px))] min-w-0 animate-in flex-col rounded-t-lg border-t pb-[env(safe-area-inset-bottom)] shadow-deep fade-in-0 slide-in-from-bottom-4 animation-duration-200 ease-spring-snappy motion-reduce:animate-none [corner-shape:squircle]',
			presence.kind === 'leaving' && 'pointer-events-none',
			full
				? 'h-[calc(100dvh-var(--keyboard-inset,0px))] rounded-none border-t-0 pt-[env(safe-area-inset-top)] md:pt-0'
				: 'h-[var(--sheet-h,min(90dvh,48rem))]',
			'md:max-h-full md:rounded-none md:border-t-0 md:pb-0 md:inset-y-0 md:h-full md:slide-in-from-bottom-0',
			right
				? full
					? // a full sheet is the page in the layout: it keeps the sidebar and tracks its width with the same transition
						'md:right-0 md:left-[var(--shell-sidebar-width,0px)] md:w-auto md:transition-[left] md:duration-200 md:ease-linear'
					: cn(
							'md:right-0 md:left-auto md:w-[var(--sheet-w,min(40rem,90vw))] md:max-w-[min(90vw,calc(100vw-var(--shell-sidebar-width,0px)))] md:border-l md:slide-in-from-right-4',
							!resizer.dragging &&
								'md:transition-[width] md:duration-200 md:ease-[cubic-bezier(0.45,0,0.55,1)] motion-reduce:transition-none'
						)
				: 'md:right-auto md:left-0 md:w-[min(40rem,90vw)] md:border-r md:slide-in-from-left-4',
			className
		)}
	>
		<!-- a phone's drawer: its grabber, the full width of its top edge so a thumb finds it, is dragged to resize it and
		     tapped to expand it; expanded, the drawer is square and takes the whole screen -->
		<button
			type="button"
			data-sheet-grabber
			aria-label={t('resize')}
			class={cn(
				'group/grab absolute inset-x-0 z-10 flex h-5 cursor-row-resize touch-none items-center justify-center [--hit-target:0px] outline-none md:hidden',
				full ? 'top-[env(safe-area-inset-top)]' : 'top-0'
			)}
			{@attach drawerDrag}
			onclick={() => {
				if (!dragged) {
					setFull(!full);
					height = null;
				}
				dragged = false;
			}}
		>
			<span class="bg-muted-foreground/40 group-focus-visible/grab:bg-ring h-1 w-9 rounded-full"
			></span>
		</button>
		{#if right && !full}
			<!-- the resize handle: a pill on the left edge (wide screens), dragged or moved with the arrow keys -->
			<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
			<div
				{...resizer.handle_attrs()}
				data-sheet-resize
				class="group/resize absolute inset-y-0 -left-2 z-10 hidden w-4 cursor-ew-resize touch-none items-center justify-center outline-none md:flex"
			>
				<span
					class="bg-border group-hover/resize:bg-input group-focus-visible/resize:bg-ring h-12 w-1.5 rounded-full transition-colors duration-150"
				></span>
			</div>
		{/if}
		<header
			class="flex shrink-0 touch-none flex-col border-b px-4 pt-5 pb-2 md:touch-auto md:py-3"
			{@attach drawerDrag}
		>
			{#if eyebrow && !header}<span
					class="text-micro text-muted-foreground truncate leading-4"
					data-sheet-eyebrow
				>
					{eyebrow}
				</span>{/if}
			<div class="flex flex-nowrap items-center gap-x-2">
				{@render leading?.()}
				<div class="min-w-0 flex-1 overflow-hidden">
					{#if header}{@render header()}{:else if claimed}{@render claimed()}{:else if title}<h2
							class="text-heading truncate"
						>
							{title}
						</h2>{/if}
				</div>
				{@render actions?.()}
				{@render chrome?.tools()}
				<!-- a right sheet's full screen on a wide screen; every drawer's expand on a phone -->
				{#if right || !wide.current}
					<button
						type="button"
						data-sheet-fullscreen
						aria-pressed={full}
						aria-label={full ? t('exitFullScreen') : t('fullScreen')}
						title={full ? t('exitFullScreen') : t('fullScreen')}
						onclick={() => setFull(!full)}
						class="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring/40 grid size-8 max-sm:size-11 shrink-0 place-items-center rounded-md focus-visible:ring-2 focus-visible:outline-none"
					>
						<svg
							viewBox="0 0 24 24"
							class="size-4"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
							aria-hidden="true"
						>
							{#if full}<path
									d="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3"
								/>
							{:else}<path
									d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3"
								/>{/if}
						</svg>
					</button>
				{/if}
				<button
					type="button"
					data-sheet-close
					aria-label={t('close')}
					onclick={close}
					class="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring/40 hidden size-8 md:grid shrink-0 place-items-center rounded-md focus-visible:ring-2 focus-visible:outline-none"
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
			</div>
		</header>
		<div
			class={cn(
				'flex min-h-0 flex-1 flex-col overscroll-contain p-(--sheet-gutter) [--sheet-gutter:1rem]',
				claimed ? 'overflow-hidden' : 'overflow-auto'
			)}
			data-sheet-body
		>
			{@render children()}
		</div>
		{#if footer}
			<footer
				class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-4 py-3"
				data-sheet-footer
			>
				{@render footer()}
			</footer>
		{/if}
	</div>
{/if}

<style>
	/* a phone's drawer holds the page still: a swipe its content cannot scroll never reaches the document behind */
	@media (max-width: 47.999rem) {
		:global(html:has([data-sheet-scrim])) {
			overflow: hidden;
			overscroll-behavior: none;
		}
	}
</style>
