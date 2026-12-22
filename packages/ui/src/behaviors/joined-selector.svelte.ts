// Joined selector: the pickers inside one frame (`InputGroup`) hand the open panel to each other as a menu bar's menus
// do — by moving a mouse onto a neighbour, by pressing it, or by Left/Right. Each picker keeps its own open state; the
// frame only reads which one is open, so a picker that closes itself on a choice closes the group.
import { getContext, setContext } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import { is_composing, is_rtl } from './platform.svelte.js';

/** One picker of the frame: its trigger, its panel while mounted, and whether it is open. */
export type JoinedSegment = {
	readonly open: boolean;
	readonly set_open: (next: boolean) => void;
	readonly trigger_el: HTMLElement | null;
	readonly content_el: HTMLElement | null;
};

/** How the open panel came: `opened` while none was, or handed over by another segment's. */
export type JoinedArrival = 'opened' | 'hovered' | 'pressed' | 'keyed';

/** No panel is open, or one segment's is. */
export type JoinedState =
	| { readonly kind: 'closed' }
	| {
			readonly kind: 'open';
			readonly segment: JoinedSegment;
			readonly arrival: JoinedArrival;
	  };

/** Return value of `create_joined_selector`. */
export type JoinedSelector = ReturnType<typeof create_joined_selector>;

/** Whether Left and Right already mean something where the focus is: a caret in typed text, or a grid's cell. */
function keeps_arrows(at: Element): boolean {
	if (at.closest('[role="grid"]') !== null) return true;
	if (at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement) return at.value !== '';
	return at instanceof HTMLElement && at.isContentEditable;
}

/** Coordinates the pickers inside `frame`, which join it through `get_joined_selector`; at most one panel is open. */
export function create_joined_selector(frame: () => HTMLElement | null) {
	const segments = new SvelteSet<JoinedSegment>();
	let last = $state.raw<{
		readonly segment: JoinedSegment;
		readonly arrival: JoinedArrival;
	} | null>(null);
	const state = $derived.by<JoinedState>(() => {
		const segment = [...segments].find((one) => one.open);
		if (segment === undefined) return { kind: 'closed' };
		return { kind: 'open', segment, arrival: last?.segment === segment ? last.arrival : 'opened' };
	});

	function show(segment: JoinedSegment, arrival: JoinedArrival): void {
		if (state.kind === 'open') {
			state.segment.set_open(false);
			// the focus leaves the panel before it goes; a picker that takes it into its own panel does so once open
			segment.trigger_el?.focus({ preventScroll: true });
		}
		last = { segment, arrival };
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
		show(next, 'keyed');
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
		/** A press on a segment's trigger. The first one after a hover opened it keeps it open: the mouse arrived to press it. */
		press(segment: JoinedSegment): void {
			if (state.kind === 'closed') show(segment, 'opened');
			else if (state.segment !== segment) show(segment, 'pressed');
			else if (state.arrival === 'hovered') last = { segment, arrival: 'pressed' };
			else segment.set_open(false);
		},
		/** The press that confirms a hover leaves the focus in the panel it opened, not back on the trigger. */
		mousedown(segment: JoinedSegment, event: MouseEvent): void {
			if (state.kind === 'closed' || state.segment !== segment) return;
			if (state.arrival === 'hovered') event.preventDefault();
		},
		/** The pointer moved onto a segment's trigger: a mouse or pen takes the open panel there; a finger only presses. */
		enter(segment: JoinedSegment, event: PointerEvent): void {
			if (event.pointerType === 'touch' || event.buttons !== 0) return;
			if (state.kind === 'closed' || state.segment === segment) return;
			if (segment.trigger_el?.matches(':disabled')) return;
			show(segment, 'hovered');
		},
		/** How a segment's panel swaps in place with another's, or `undefined` when it opens or closes on its own. */
		handover(segment: JoinedSegment): Exclude<JoinedArrival, 'opened'> | undefined {
			if (state.kind === 'closed' || !segments.has(segment)) return undefined;
			return state.arrival === 'opened' ? undefined : state.arrival;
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
