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

	type SheetOrigin = {
		readonly el: HTMLElement;
		readonly rect: DOMRect;
		readonly radius: string;
		readonly at: number;
	};

	const ORIGIN_SELECTOR =
		'[data-record-card], [data-board-card], [data-calendar-event], [data-list-row], [role="row"], tr, button, a';
	const MORPH_EASING = 'cubic-bezier(0.2, 0, 0, 1)';
	let lastOrigin: SheetOrigin | null = null;
	let hadUserInteraction = false;
	let originListenerBound = false;

	const ensureOriginListener = (): void => {
		if (originListenerBound || typeof document === 'undefined' || 'happyDOM' in globalThis) return;
		originListenerBound = true;
		const markInteracted = () => {
			hadUserInteraction = true;
		};
		document.addEventListener('pointerdown', markInteracted, { capture: true, passive: true });
		document.addEventListener('keydown', markInteracted, { capture: true, passive: true });
		document.addEventListener(
			'click',
			(event) => {
				hadUserInteraction = true;
				if (!(event.target instanceof Element)) return;
				if (event.target.closest('[data-sheet-side]') !== null) return;
				const candidate = event.target.closest<HTMLElement>(ORIGIN_SELECTOR);
				if (candidate === null) return;
				const rect = candidate.getBoundingClientRect();
				if (rect.width < 24 || rect.height < 20) return;
				lastOrigin = {
					el: candidate,
					rect,
					radius: getComputedStyle(candidate).borderTopLeftRadius || '8px',
					at: performance.now()
				};
			},
			{ capture: true, passive: true }
		);
	};

	const consumeOrigin = (): SheetOrigin | null => {
		if (lastOrigin === null) return null;
		const hit = lastOrigin;
		lastOrigin = null;
		if (performance.now() - hit.at > 400) return null;
		if (
			hit.rect.bottom <= 0 ||
			hit.rect.top >= innerHeight ||
			hit.rect.right <= 0 ||
			hit.rect.left >= innerWidth
		)
			return null;
		return hit;
	};

	const liveOriginRect = (origin: SheetOrigin | null): { rect: DOMRect; radius: string } | null => {
		if (origin === null || !origin.el.isConnected) return null;
		const rect = origin.el.getBoundingClientRect();
		if (
			rect.width < 24 ||
			rect.height < 20 ||
			rect.bottom <= 0 ||
			rect.top >= innerHeight ||
			rect.right <= 0 ||
			rect.left >= innerWidth
		)
			return null;
		return { rect, radius: getComputedStyle(origin.el).borderTopLeftRadius || origin.radius };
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
		 * Stable root component key under which this sheet's dragged width and full-screen state are
		 * persisted in this browser (for example the active page/route key `page:<app>/<page>` so
		 * tunneling through child records keeps one steady width and direct URL loads restore it
		 * immediately). Default: `title`, else one shared name.
		 */
		memory?: string;
		/**
		 * Skip the entry animation and paint immediately in final position (used when booting/reloading
		 * directly onto a URL that already has a sheet open so refresh never shows a sequential reveal).
		 */
		instant?: boolean;
	};
</script>

<script lang="ts">
	import { flushSync, onDestroy, setContext } from 'svelte';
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
		memory,
		instant = false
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
	const right = $derived(side === 'right');
	const top = $derived(sheetRevision >= 0 && openSheets.at(-1) === me);
	const wide = new MediaQuery('min-width: 48rem');
	const still = new MediaQuery('(prefers-reduced-motion: reduce)');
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
	let scrim = $state<HTMLElement | null>(null);
	let activeFullClip: Animation | null = null;
	let activeHeaderGlide: Animation | null = null;
	let openOrigin: SheetOrigin | null = null;
	let suppressSlideIn = $state(false);
	let pendingDirectMorph = false;
	ensureOriginListener();

	function armOpen(initialMount: boolean): void {
		const origin = consumeOrigin();
		openOrigin = origin;
		const skipEntry = instant || (initialMount && origin === null && !hadUserInteraction);
		const willMorphDirect =
			!skipEntry &&
			full &&
			origin !== null &&
			!still.current &&
			typeof window !== 'undefined' &&
			!('happyDOM' in window);
		suppressSlideIn = skipEntry || willMorphDirect;
		pendingDirectMorph = willMorphDirect;
	}

	function cleanupFullTransition(): void {
		activeFullClip?.cancel();
		activeFullClip = null;
		activeHeaderGlide?.cancel();
		activeHeaderGlide = null;
	}

	function cancelLeaving() {
		leaveGen += 1;
		if (presence.kind === 'leaving') {
			for (const anim of presence.animations) anim.cancel();
		}
		pendingNotify = false;
	}
	onDestroy(() => {
		cancelLeaving();
		cleanupFullTransition();
	});
	// Handle sheets mounted already `open` (e.g. RecordSheet mounting for `?record=…`) before `attachPanel` runs.
	if (open) armOpen(true);
	watch(
		() => open,
		(isOpen) => {
			if (!isOpen) return void leave();
			const wasClosed = presence.kind !== 'open';
			cancelLeaving();
			height = null;
			if (wasClosed) armOpen(false);
			presence = { kind: 'open' };
			watchKeyboard();
			pushSheet(me);
			depth = openSheets.length - 1;
			return () => popSheet(me);
		}
	);

	// Direct card/row → full-screen morph: expands directly out of the tapped card's rect and
	// corners with zero text stretch, matching the website card-to-page transition feel.
	function attachPanel(node: HTMLElement): () => void {
		panel = node;
		if (pendingDirectMorph && openOrigin !== null && typeof node.animate === 'function') {
			pendingDirectMorph = false;
			const origin = openOrigin;
			const after = node.getBoundingClientRect();
			if (after.width > 0 && after.height > 0) {
				const dx = origin.rect.left - after.left;
				const dy = origin.rect.top - after.top;
				const clipR = Math.max(0, after.width - origin.rect.width);
				const clipB = Math.max(0, after.height - origin.rect.height);
				const anim = node.animate(
					[
						{
							transform: `translate3d(${dx}px, ${dy}px, 0)`,
							clipPath: `inset(0px ${clipR}px ${clipB}px 0px round ${origin.radius})`,
							opacity: 1
						},
						{
							transform: 'translate3d(0, 0, 0)',
							clipPath: 'inset(0px 0px 0px 0px round 0px)',
							opacity: 1
						}
					],
					{ duration: 240, easing: MORPH_EASING }
				);
				activeFullClip = anim;
				const done = () => {
					if (activeFullClip === anim) activeFullClip = null;
				};
				void anim.finished.then(done, done);
			}
		}
		return () => {
			if (panel === node) panel = null;
		};
	}

	/** A phone's sheet slides completely off-screen (`translateY(100%)`); a wide screen's slides out to its edge. In a DOM without WAAPI it closes at once. */
	async function leave() {
		if (presence.kind !== 'open') return;
		const notify = pendingNotify;
		pendingNotify = false;
		const gen = ++leaveGen;
		const finish = () => {
			if (gen !== leaveGen) return;
			height = null;
			presence = { kind: 'closed' };
			if (notify) on_open_change?.(false);
		};
		const originTarget = full && panel !== null ? liveOriginRect(openOrigin) : null;
		let frames: Keyframe[];
		let leaveDuration = wide.current ? 150 : 170;
		let leaveEasing = wide.current
			? 'cubic-bezier(0.22, 1, 0.36, 1)'
			: 'cubic-bezier(0.32, 0.72, 0, 1)';
		if (originTarget !== null && panel !== null) {
			const now = panel.getBoundingClientRect();
			const dx = originTarget.rect.left - now.left;
			const dy = originTarget.rect.top - now.top;
			const clipR = Math.max(0, now.width - originTarget.rect.width);
			const clipB = Math.max(0, now.height - originTarget.rect.height);
			frames = [
				{
					offset: 0,
					transform: 'translate3d(0, 0, 0)',
					clipPath: 'inset(0px 0px 0px 0px round 0px)',
					opacity: 1
				},
				{
					offset: 0.78,
					opacity: 1
				},
				{
					offset: 1,
					transform: `translate3d(${dx}px, ${dy}px, 0)`,
					clipPath: `inset(0px ${clipR}px ${clipB}px 0px round ${originTarget.radius})`,
					opacity: 0
				}
			];
			leaveDuration = 210;
			leaveEasing = MORPH_EASING;
		} else {
			frames = wide.current
				? [
						{ opacity: 1, transform: 'translate3d(0, 0, 0)' },
						{ opacity: 0, transform: `translate3d(${right ? 16 : -16}px, 0, 0)` }
					]
				: [{ transform: 'translate3d(0, 0, 0)' }, { transform: 'translate3d(0, 100%, 0)' }];
		}
		// both hold their last frame until the sheet is removed: an ended animation snaps back to its start, and the scrim
		// (ending first) flashed back to full dim behind the leaving panel
		const options = {
			duration: still.current ? 0 : leaveDuration,
			easing: leaveEasing,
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
	/**
	 * Expands or collapses the sheet between drawer/side-panel and full-screen mode on the GPU
	 * compositor (`clip-path` + `transform`, zero per-frame layout reflow, zero white flash, zero
	 * text stretching, `240ms cubic-bezier(0.2, 0, 0, 1)`):
	 * - Expanding: clips the full-screen surface to the previous drawer/side-panel rect and opens it
	 *   out smoothly while keeping the sticky footer (`bottom: 0`) and desktop right edge (`right: 0`)
	 *   pixel-locked, and gliding the header smoothly along the moving edge.
	 * - Collapsing: glides gently into the restored drawer/side-panel position (`180ms`).
	 */
	function transitionFull(next: boolean, clearHeight = false): void {
		if (saved.current.full === next && (!clearHeight || height === null)) return;
		const el = panel;
		const instant =
			el === null ||
			!el.isConnected ||
			still.current ||
			(typeof window !== 'undefined' && 'happyDOM' in window) ||
			document.hidden ||
			typeof el.animate !== 'function';
		if (instant) {
			setFull(next);
			if (clearHeight) height = null;
			return;
		}
		cleanupFullTransition();
		const before = el.getBoundingClientRect();
		const beforeRadius = getComputedStyle(el).borderTopLeftRadius || '0px';
		flushSync(() => {
			setFull(next);
			if (clearHeight) height = null;
		});
		const after = el.getBoundingClientRect();
		const afterRadius = getComputedStyle(el).borderTopLeftRadius || '0px';
		if (after.width <= 0 || after.height <= 0) return;

		if (next) {
			const insetTop = Math.max(0, before.top - after.top);
			const insetRight = Math.max(0, after.right - before.right);
			const insetBottom = Math.max(0, after.bottom - before.bottom);
			const insetLeft = Math.max(0, before.left - after.left);
			const anim = el.animate(
				[
					{
						clipPath: `inset(${insetTop}px ${insetRight}px ${insetBottom}px ${insetLeft}px round ${beforeRadius} ${beforeRadius} 0px 0px)`
					},
					{ clipPath: `inset(0px 0px 0px 0px round ${afterRadius})` }
				],
				{ duration: 240, easing: MORPH_EASING }
			);
			activeFullClip = anim;
			const settle = () => {
				if (activeFullClip === anim) activeFullClip = null;
			};
			void anim.finished.then(settle, settle);

			// Ride the sheet header smoothly along the moving top/left edge so it never hides behind clip-path.
			const hdr = el.querySelector<HTMLElement>(':scope > header');
			if (hdr !== null && typeof hdr.animate === 'function' && (insetTop > 2 || insetLeft > 2)) {
				const hAnim = hdr.animate(
					[
						{ transform: `translate3d(${insetLeft}px, ${insetTop}px, 0)` },
						{ transform: 'translate3d(0, 0, 0)' }
					],
					{ duration: 240, easing: MORPH_EASING }
				);
				activeHeaderGlide = hAnim;
				const settleHdr = () => {
					if (activeHeaderGlide === hAnim) activeHeaderGlide = null;
				};
				void hAnim.finished.then(settleHdr, settleHdr);
			}
		} else {
			const dx = wide.current && right ? Math.max(-24, Math.min(0, before.left - after.left)) : 0;
			const dy = !wide.current ? Math.max(-24, Math.min(0, before.top - after.top)) : 0;
			const anim = el.animate(
				[
					{ transform: `translate3d(${dx}px, ${dy}px, 0)`, opacity: 0.96 },
					{ transform: 'translate3d(0, 0, 0)', opacity: 1 }
				],
				{ duration: 180, easing: MORPH_EASING }
			);
			activeFullClip = anim;
			const settle = () => {
				if (activeFullClip === anim) activeFullClip = null;
			};
			void anim.finished.then(settle, settle);
		}
	}
	watch(
		() => memoryKey,
		() => {
			dragWidth = null;
		},
		{ lazy: true }
	);
	let height = $state<number | null>(null);
	let panel = $state<HTMLElement | null>(null);
	let latchNear = $state(false);
	// a right sheet never covers the workspace sidebar: the shell publishes its width as `--shell-sidebar-width`
	function sidebar(): number {
		if (panel === null) return 0;
		const v = getComputedStyle(panel).getPropertyValue('--shell-sidebar-width').trim(),
			n = parseFloat(v) || 0;
		return v.endsWith('rem')
			? n * parseFloat(getComputedStyle(document.documentElement).fontSize)
			: n;
	}
	const availableWidth = () => Math.max(300, innerWidth - sidebar());
	const desktopLatchAt = () => Math.round(availableWidth() * 0.84);
	const canDesktopLatch = () => wide.current && right && !full && availableWidth() >= 480;
	const clamp = (w: number) => Math.round(Math.min(Math.max(w, 300), availableWidth()));
	const keep = (w: number) => {
		if (full) return;
		const next = clamp(w);
		dragWidth = null;
		latchNear = false;
		saved.current = { ...saved.current, width: next };
	};
	let prevDragW = 0;
	const resizer = create_resize({
		value: () => panel?.offsetWidth ?? width ?? 640,
		on_change: (next) => {
			const widening = next > prevDragW;
			prevDragW = next;
			if (widening && canDesktopLatch() && next >= desktopLatchAt()) {
				// Latch straight into full-screen mode without clobbering the pre-latch saved width.
				resizer.stop();
				dragWidth = null;
				latchNear = false;
				transitionFull(true);
				return;
			}
			dragWidth = next;
			latchNear = widening && canDesktopLatch() && next >= desktopLatchAt() - 48;
		},
		on_commit: (final) => keep(final),
		on_dragging: (dragging) => {
			if (dragging) {
				prevDragW = panel?.offsetWidth ?? width ?? 640;
			} else {
				dragWidth = null;
				latchNear = false;
			}
		},
		axis: 'horizontal',
		invert: true,
		min: 300,
		max: () => availableWidth(),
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
	// the phone drawer's grabber and header: dragging upward past the height latch threshold snaps straight into
	// full-screen mode; dragging below a quarter or flinging down closes it; tapping the grabber toggles full screen
	let dragged = false;
	let dragHeightStart = 0;
	let latchedInDrag = false;
	const dragVelocity = create_velocity_tracker();
	const mobileLatchAt = (startH: number) =>
		Math.min(innerHeight - 36, Math.max(Math.round(innerHeight * 0.86), startH + 28));
	const drawerDrag = bind_drag({
		threshold: 4,
		axis: 'y',
		disabled: () => wide.current || panel === null,
		on_start: (e) => {
			if (e.target instanceof Element && e.target.closest('header button, header a')) return false;
			if (panel === null) return false;
			dragHeightStart = panel.offsetHeight;
			height = dragHeightStart;
			dragVelocity.reset();
			dragVelocity.add(e.clientY, e.timeStamp);
			dragged = true;
			latchedInDrag = false;
			latchNear = false;
			setFull(false);
			return true;
		},
		on_move: ({ dy, y, event }) => {
			if (latchedInDrag) return;
			dragVelocity.add(y, event.timeStamp);
			const nextHeight = Math.round(Math.min(Math.max(dragHeightStart - dy, 80), innerHeight));
			const threshold = mobileLatchAt(dragHeightStart);
			if (dy < 0 && nextHeight >= threshold) {
				latchedInDrag = true;
				latchNear = false;
				if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function')
					navigator.vibrate(10);
				transitionFull(true, true);
				return;
			}
			height = nextHeight;
			latchNear = dy < 0 && nextHeight >= threshold - 36;
		},
		on_end: (_e, canceled) => {
			latchNear = false;
			if (latchedInDrag) {
				latchedInDrag = false;
				return;
			}
			const vel = dragVelocity.velocity();
			const current = height;
			if (canceled || current === null) {
				height = null;
				return;
			}
			// Positive velocity is downward (shrinking height); project momentum 140ms forward.
			const projected = current - vel * 140;
			if (current < innerHeight / 4 || vel > 0.45 || projected < innerHeight * 0.22) {
				// Keep current dragged height while leave() animates translateY(100%) off-screen cleanly.
				close();
			} else if (current > innerHeight - 64 || vel < -0.55 || projected > innerHeight * 0.94) {
				transitionFull(true, true);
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
				'fixed inset-0 touch-none bg-black/40 motion-reduce:animate-none md:hidden',
				!suppressSlideIn && 'animate-in fade-in-0 animation-duration-150 ease-out',
				presence.kind === 'leaving' && 'pointer-events-none'
			)}
			onclick={close}
		></div>
	{/if}
	<div
		{@attach attachPanel}
		{@attach dismiss.surface}
		role="dialog"
		aria-modal="false"
		aria-label={title ?? name}
		data-sheet-side={side}
		data-sheet-top={top || undefined}
		data-sheet-depth={depth}
		data-sheet-sized={(!full && height !== null) || undefined}
		data-fullscreen={full || undefined}
		style={[
			`z-index:${40 + depth}`,
			right && !full && width !== null ? `--sheet-w:${width}px` : '',
			!full && height !== null ? `--sheet-h:${height}px` : ''
		].join(';') || undefined}
		class={cn(
			// a phone: one bottom drawer for every side, its top corners a squircle; expanded, the whole screen
			'@container bg-popover text-popover-foreground fixed inset-x-0 bottom-[var(--keyboard-inset,0px)] z-40 flex max-h-[calc(100dvh-var(--keyboard-inset,0px))] min-w-0 flex-col rounded-t-lg border-t pb-[var(--safe-bottom,env(safe-area-inset-bottom,0px))] shadow-deep motion-reduce:animate-none [corner-shape:squircle]',
			!suppressSlideIn &&
				'animate-in fade-in-0 slide-in-from-bottom-full animation-duration-180 ease-spring-snappy',
			presence.kind === 'leaving' && 'pointer-events-none',
			full
				? 'h-[calc(100dvh-var(--keyboard-inset,0px))] rounded-none border-t-0 pt-[env(safe-area-inset-top,0px)] md:pt-0'
				: 'h-[var(--sheet-h,min(90dvh,48rem))]',
			'md:max-h-full md:rounded-none md:border-t-0 md:pb-0 md:inset-y-0 md:h-full md:slide-in-from-bottom-0',
			right
				? full
					? // a full sheet is the page in the layout: it keeps the sidebar and tracks its width with the same transition
						'md:right-0 md:left-[var(--shell-sidebar-width,0px)] md:w-auto md:transition-[left] md:duration-200 md:ease-linear'
					: cn(
							'md:right-0 md:left-auto md:w-[var(--sheet-w,min(40rem,90vw))] md:max-w-[min(90vw,calc(100vw-var(--shell-sidebar-width,0px)))] md:border-l',
							!suppressSlideIn && 'md:slide-in-from-right-6',
							!resizer.dragging &&
								'md:transition-[width] md:duration-200 md:ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none'
						)
				: cn(
						'md:right-auto md:left-0 md:w-[min(40rem,90vw)] md:border-r',
						!suppressSlideIn && 'md:slide-in-from-left-6'
					),
			className
		)}
	>
		<!-- a phone's drawer: its grabber, the full width of its top edge so a thumb finds it, is dragged to resize it and
		     tapped to expand it; expanded to full screen, the grabber is hidden so the full-screen sheet reads as a page -->
		{#if !full}
			<button
				type="button"
				data-sheet-grabber
				aria-label={t('resize')}
				class="hit-expand group/grab absolute inset-x-0 top-0 z-10 flex h-8 cursor-row-resize touch-none items-center justify-center [--hit-target:0px] outline-none md:hidden"
				{@attach drawerDrag}
				onclick={() => {
					if (!dragged) {
						transitionFull(true, true);
					}
					dragged = false;
				}}
			>
				<span
					data-latch-near={latchNear || undefined}
					class={cn(
						'h-1 rounded-full transition-[width,background-color] duration-120 ease-out group-focus-visible/grab:bg-ring',
						latchNear ? 'w-12 bg-brand' : 'w-9 bg-muted-foreground/40'
					)}
				></span>
			</button>
		{/if}
		{#if right && !full}
			<!-- the resize handle: a pill on the left edge (wide screens only, hidden in full screen) -->
			<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
			<div
				{...resizer.handle_attrs()}
				data-sheet-resize
				data-latch-near={latchNear || undefined}
				class="group/resize absolute inset-y-0 -left-2 z-10 hidden w-4 cursor-ew-resize touch-none items-center justify-center outline-none md:flex"
			>
				<span
					class={cn(
						'rounded-full transition-[height,width,background-color] duration-120 ease-out group-focus-visible/resize:bg-ring',
						latchNear
							? 'h-16 w-2 bg-brand shadow-sm'
							: 'h-12 w-1.5 bg-muted-foreground/35 group-hover/resize:bg-muted-foreground/65'
					)}
				></span>
			</div>
		{/if}
		<header
			class={cn(
				'flex shrink-0 touch-none flex-col border-b px-4 pb-2 md:touch-auto md:py-3',
				full ? 'pt-2' : 'pt-8'
			)}
			{@attach drawerDrag}
		>
			{#if eyebrow && !header}<span
					class="text-micro text-muted-foreground truncate leading-4"
					data-sheet-eyebrow
				>
					{eyebrow}
				</span>{/if}
			<div class="relative z-20 flex flex-nowrap items-center gap-x-2">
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
						onclick={() => transitionFull(!full, true)}
						class="text-muted-foreground hover:bg-muted hover:text-foreground active:bg-accent focus-visible:ring-ring/40 grid size-11 shrink-0 place-items-center rounded-md focus-visible:ring-2 focus-visible:outline-none md:size-8"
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
					class={cn(
						'text-muted-foreground hover:bg-muted hover:text-foreground active:bg-accent focus-visible:ring-ring/40 shrink-0 place-items-center rounded-md focus-visible:ring-2 focus-visible:outline-none',
						full ? 'grid size-11 md:size-8' : 'hidden size-8 md:grid'
					)}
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
