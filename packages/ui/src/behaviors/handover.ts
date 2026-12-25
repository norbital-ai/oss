// One view in place of another without a blink. A view left (a page, a tab's body) stays in sight, still and inert, until
// the next one has its first reads, then the two cross-fade; a skeleton fades over the content that took its place. Both
// are Svelte `out:` functions: Svelte keeps what leaves mounted, and its effects paused, until they end.
import type { TransitionConfig } from 'svelte/transition';

/** How long a view left waits for the next one's first reads (ms): past it the next shows as it is, skeletons included. */
const HOLD = 300;
/** The cross-fade (ms), `--motion-fast`: the two opacities add up to one all the way, so nothing dims between them. */
const FADE = 120;
/** Longer than any handover: it ends its own `out:` (`release`), and this ends one whose handover never did. */
const LIMIT = 5000;

/** The handover a parent has under way: the view in sight, and the one that takes its place. */
type Handover = {
	readonly from: HTMLElement;
	readonly next: HTMLElement;
	/** The two are cross-fading: `next` is in sight. */
	shown: boolean;
	/** Leaves `next` in its place, in full sight. */
	readonly settle: () => void;
};
const underway = new WeakMap<HTMLElement, Handover>();

const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
/** A read inside is unanswered: a region says so with `aria-busy`, as every skeleton does. */
const busy = (view: HTMLElement) => view.querySelector('[aria-busy="true"]') !== null;
/** Runs `then` once `view` has its first reads, or `HOLD` passed; the returned function forgets it. */
function when_ready(view: HTMLElement, then: () => void): () => void {
	const started = performance.now();
	const step = () => {
		if (busy(view) && performance.now() - started < HOLD) frame = requestAnimationFrame(step);
		else then();
	};
	let frame = requestAnimationFrame(step);
	return () => cancelAnimationFrame(frame);
}
/** Ends `view`'s `out:` now: Svelte unmounts it as its animation finishes. */
const release = (view: HTMLElement) => {
	for (const animation of view.getAnimations()) animation.finish();
};
const APART = { position: 'absolute', inset: '0', opacity: '0', pointerEvents: 'none' } as const;
const FADING = { mixBlendMode: 'plus-lighter' } as const;
const NONE = {
	position: '',
	inset: '',
	opacity: '',
	pointerEvents: '',
	mixBlendMode: ''
} as const;

/** Shows `next` where `from` is once it is ready; `done` runs when `from` is out of sight. */
function begin(from: HTMLElement, next: HTMLElement, done: () => void): Handover {
	let shown: Animation | undefined;
	from.ariaHidden = 'true';
	// one gone back to while it faded was the view left a moment ago
	next.ariaHidden = null;
	// out of sight and out of flow, in the same box: what is on screen does not move
	Object.assign(next.style, APART);
	const forget = when_ready(next, () => {
		turn.shown = true;
		const timing = { duration: reduced() ? 0 : FADE, fill: 'forwards' } as const;
		Object.assign(next.style, NONE, FADING);
		Object.assign(from.style, { position: 'absolute', inset: '0' }, FADING);
		from.animate({ opacity: [1, 0] }, timing);
		shown = next.animate({ opacity: [0, 1] }, timing);
		shown.onfinish = () => {
			turn.settle();
			done();
		};
	});
	const turn: Handover = {
		from,
		next,
		shown: false,
		settle: () => {
			forget();
			shown?.cancel();
			Object.assign(next.style, NONE);
		}
	};
	return turn;
}

/**
 * The `out:` of the views one parent shows in turn (`{#key view}<div out:hand_over>`): the one left stays where it is
 * until the next has its first reads, or 300 ms passed, then they cross-fade. A view left before it was ever in sight
 * goes at once, and the one still in sight waits for the view after it.
 */
export function hand_over(from: HTMLElement): TransitionConfig | (() => TransitionConfig) {
	// a microtask later the next view is in the document, whichever block renders it, and nothing has painted
	return () => {
		const stage = from.parentElement;
		const next = [...(stage?.children ?? [])].find(
			(view): view is HTMLElement =>
				view instanceof HTMLElement && view !== from && !view.inert && !view.hidden
		);
		const last = stage === null ? undefined : underway.get(stage);
		if (stage === null || next === undefined) return {};
		if (last === undefined) {
			// out of flow before anything is measured: a layout with both in it would move what is around them, and a
			// scroller that grew for it loses its place
			Object.assign(next.style, APART);
			// nothing of it in sight (a hidden region, a document that lays nothing out): nothing to hand over
			if (from.getBoundingClientRect().height === 0) {
				Object.assign(next.style, NONE);
				return {};
			}
		}
		last?.settle();
		underway.delete(stage);
		const unseen = last !== undefined && last.next === from && !last.shown;
		if (last !== undefined && !unseen) release(last.from);
		const seen = unseen ? last.from : from;
		// back to the view still in sight: nothing to hand over
		if (seen === next) seen.ariaHidden = null;
		else
			underway.set(
				stage,
				begin(seen, next, () => {
					underway.delete(stage);
					release(seen);
				})
			);
		return unseen ? {} : { duration: LIMIT };
	};
}

/** Takes `cover` (the document's opening screen) from over `view` once `view` has its first reads, and fades it out. */
export function uncover(cover: HTMLElement, view: HTMLElement): void {
	when_ready(view, () => {
		cover.inert = true;
		cover.animate({ opacity: [1, 0] }, { duration: reduced() ? 0 : FADE }).onfinish = () =>
			cover.remove();
	});
}

/** How far a skeleton's own `skeleton-in` has shown it. */
const appeared = (skeleton: HTMLElement) =>
	Math.max(0, ...skeleton.getAnimations().map((own) => own.effect?.getComputedTiming().progress ?? 0));
/** Skeletons fading out at most at once: each measures where it stands, which a page of nested tables would do by the row. */
const MOST = 8;
let fading = 0;

/**
 * The `out:` of a skeleton that shows itself by `skeleton-in`: it fades where it stood over the content that took its
 * place, which is there from the first frame and does not move. One nobody saw yet (its answer was quick) goes at once.
 */
export function dissolve(skeleton: HTMLElement): TransitionConfig {
	// out of flow before anything is asked of the page (see `hand_over`), then laid over what took its place
	Object.assign(skeleton.style, { position: 'absolute', zIndex: '1', overflow: 'clip' });
	const opacity = appeared(skeleton);
	const next = skeleton.nextElementSibling;
	if (!(next instanceof HTMLElement) || opacity === 0 || fading === MOST || reduced()) return {};
	// one skeleton after another (a record, then its view) stays on as one
	if (next.ariaBusy === 'true') {
		for (const own of next.getAnimations()) own.finish();
		return {};
	}
	const place = next.getBoundingClientRect();
	const { bottom } = (skeleton.parentElement?.lastElementChild ?? next).getBoundingClientRect();
	if (place.height === 0) return {};
	fading++;
	setTimeout(() => fading--, FADE);
	Object.assign(skeleton.style, { width: `${place.width}px`, height: `${bottom - place.top}px` });
	const now = skeleton.getBoundingClientRect();
	skeleton.style.translate = `${place.left - now.left}px ${place.top - now.top}px`;
	return { duration: FADE, css: (t) => `opacity: ${t * opacity}` };
}
