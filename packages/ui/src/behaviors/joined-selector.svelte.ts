// Joined selector: the pickers inside one frame (`InputGroup`) hand the open panel to each other as a navigation menu's
// panels do — by a press on a neighbour or by Left/Right, never by hover. Each picker keeps its own open state; the frame
// only reads which one is open, so a picker that closes itself on a choice closes the group.
import { getContext, setContext } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import { motion_duration } from './motion.js';
import { is_composing, is_rtl } from './platform.svelte.js';

/** One picker of the frame: its trigger, its panel while mounted, and whether it is open. */
export type JoinedSegment = {
	readonly open: boolean;
	readonly set_open: (next: boolean) => void;
	readonly trigger_el: HTMLElement | null;
	readonly content_el: HTMLElement | null;
};

/** Whose panel the open one took the place of, and which way along the row that went. */
export type JoinedHandover = {
	readonly from: JoinedSegment;
	readonly toward: 'left' | 'right';
};

/** No panel is open, or one segment's is; `handover` is absent when it opened while none was. */
export type JoinedState =
	| { readonly kind: 'closed' }
	| {
			readonly kind: 'open';
			readonly segment: JoinedSegment;
			readonly handover?: JoinedHandover | undefined;
	  };

/** How a panel moves as one takes another's place: in from one side, or out to the other. */
export type JoinedMotion = 'from-left' | 'from-right' | 'to-left' | 'to-right';

/** Return value of `create_joined_selector`. */
export type JoinedSelector = ReturnType<typeof create_joined_selector>;

/** Whether Left and Right already mean something where the focus is: a caret in typed text, or a grid's cell. */
function keeps_arrows(at: Element): boolean {
	if (at.closest('[role="grid"]') !== null) return true;
	if (at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement) return at.value !== '';
	return at instanceof HTMLElement && at.isContentEditable;
}

/** How long one panel takes to become the next: `--motion-slow`, with `--ease-out`, as the contents slide in `base.css`. */
const HANDOVER_MS = 260;
const HANDOVER_EASING = 'cubic-bezier(0.23, 1, 0.32, 1)';

/** Both panels go from the size of the one that leaves to the size of the one that takes its place. */
function resize(leaving: HTMLElement, arriving: HTMLElement): (() => void) | undefined {
	const duration = motion_duration(HANDOVER_MS);
	// one that had to open on the other side of the frame opens there on its own
	if (duration === 0 || leaving.dataset['side'] !== arriving.dataset['side']) return undefined;
	const size = (el: HTMLElement) => ({
		width: `${el.offsetWidth}px`,
		height: `${el.offsetHeight}px`
	});
	const frames = [size(leaving), size(arriving)];
	const options = { duration, easing: HANDOVER_EASING };
	const leaves = leaving.animate(frames, { ...options, fill: 'forwards' });
	const arrives = arriving.animate(frames, options);
	const settled = () => arriving.removeAttribute('data-resizing');
	arriving.setAttribute('data-resizing', '');
	arrives.onfinish = settled;
	return () => {
		settled();
		leaves.cancel();
		arrives.cancel();
	};
}

/** Coordinates the pickers inside `frame`, which join it through `get_joined_selector`; at most one panel is open. */
export function create_joined_selector(frame: () => HTMLElement | null) {
	const segments = new SvelteSet<JoinedSegment>();
	let last = $state.raw<{
		readonly segment: JoinedSegment;
		readonly handover: JoinedHandover | undefined;
	} | null>(null);
	const state = $derived.by<JoinedState>(() => {
		const segment = [...segments].find((one) => one.open);
		if (segment === undefined) return { kind: 'closed' };
		return {
			kind: 'open',
			segment,
			handover: last?.segment === segment ? last.handover : undefined
		};
	});

	/** Whether `b` stands to the right of `a` on screen. */
	const stands_right = (a: JoinedSegment, b: JoinedSegment) =>
		a.trigger_el !== null &&
		b.trigger_el !== null &&
		((a.trigger_el.compareDocumentPosition(b.trigger_el) & Node.DOCUMENT_POSITION_FOLLOWING) !==
			0) !==
			is_rtl(a.trigger_el);

	function show(segment: JoinedSegment): void {
		let handover: JoinedHandover | undefined;
		if (state.kind === 'open') {
			const from = state.segment;
			handover = { from, toward: stands_right(from, segment) ? 'right' : 'left' };
			from.set_open(false);
			// the focus leaves the panel before it goes; a picker that takes it into its own panel does so once open
			segment.trigger_el?.focus({ preventScroll: true });
		}
		last = { segment, handover };
		segment.set_open(true);
	}

	/** The enabled segments as they stand in the frame, whatever order they were mounted in. */
	const in_order = () =>
		[...segments]
			.flatMap((segment) => {
				const el = segment.trigger_el;
				return el === null || el.matches(':disabled') ? [] : [{ segment, el }];
			})
			.sort((a, b) =>
				a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
			)
			.map((one) => one.segment);

	function keydown(event: KeyboardEvent): void {
		if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
		if (event.defaultPrevented || is_composing(event)) return;
		if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
		const at = event.target;
		if (state.kind === 'closed' || !(at instanceof Element)) return;
		const { trigger_el, content_el } = state.segment;
		if (!trigger_el?.contains(at) && !content_el?.contains(at)) return;
		if (keeps_arrows(at)) return;
		const row = in_order();
		const step = (event.key === 'ArrowRight') === is_rtl(trigger_el) ? -1 : 1;
		const next = row[(row.indexOf(state.segment) + step + row.length) % row.length];
		if (next === undefined || next === state.segment) return;
		event.preventDefault();
		show(next);
	}

	$effect(() => {
		if (state.kind === 'closed') return;
		// on the window, after every control inside the panel had the key first
		window.addEventListener('keydown', keydown);
		return () => window.removeEventListener('keydown', keydown);
	});

	return {
		get state() {
			return state;
		},
		/** Adds a picker for as long as it is mounted; returns its removal. */
		join(segment: JoinedSegment): () => void {
			segments.add(segment);
			return () => {
				segments.delete(segment);
			};
		},
		has(segment: JoinedSegment): boolean {
			return segments.has(segment);
		},
		/** Whether `target` stands in the frame: a press there is the group's to answer, not an outside press. */
		holds(target: EventTarget | null): boolean {
			return target instanceof Node && (frame()?.contains(target) ?? false);
		},
		/** A press on a segment's trigger: opens its panel, in place of a neighbour's if one is open, or closes it. */
		press(segment: JoinedSegment): void {
			if (state.kind === 'open' && state.segment === segment) segment.set_open(false);
			else show(segment);
		},
		/** How a segment's panel moves as it takes another's place or gives it up; `undefined` when it opens or closes on its own. */
		motion(segment: JoinedSegment): JoinedMotion | undefined {
			if (state.kind === 'closed' || state.handover === undefined) return undefined;
			const { from, toward } = state.handover;
			if (segment === state.segment) return toward === 'right' ? 'from-right' : 'from-left';
			if (segment === from) return toward === 'right' ? 'to-left' : 'to-right';
			return undefined;
		},
		/** Plays the change of size from the panel that leaves to `segment`'s, once that one is placed; returns its end. */
		take_place(segment: JoinedSegment): (() => void) | undefined {
			if (state.kind === 'closed' || state.segment !== segment) return undefined;
			const leaving = state.handover?.from.content_el;
			const arriving = segment.content_el;
			if (leaving === null || leaving === undefined || arriving === null) return undefined;
			return resize(leaving, arriving);
		}
	};
}

const JOINED_SELECTOR = Symbol.for('norbital.ui.joined_selector');

/** Offers `joined` to every picker beneath; `undefined` starts a region of its own, as a panel does for its contents. */
export function set_joined_selector(joined: JoinedSelector | undefined): void {
	setContext(JOINED_SELECTOR, joined);
}

/** The joined selector a picker stands in, if any. Call at init. */
export function get_joined_selector(): JoinedSelector | undefined {
	return getContext<JoinedSelector | undefined>(JOINED_SELECTOR);
}
