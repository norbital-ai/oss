// View transitions and skeleton handover: sibling tabs/sub-pages settle with a crisp 100ms directional micro-slide
// (immediate unmount of the old view, zero ghosting); skeletons fade over the content that took their place; the
// document opening cover fades once the first view has its reads.
import type { TransitionConfig } from 'svelte/transition';

/** How long the document cover waits for the first view's reads (ms) before uncovering anyway. */
const HOLD = 300;
/** Skeleton dissolve & cover uncover duration (ms), `--motion-fast`. */
const FADE = 120;
/** Directional micro-slide duration for sibling tabs/sub-pages (ms). */
const SLIDE_MS = 100;
/** Directional micro-slide travel (px). */
const SLIDE_X = 10;
const SLIDE_Y = 8;
const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';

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

/**
 * Compositor-only directional entrance for sibling tabs/sub-pages (100ms ease-out micro-slide, zero persistent
 * `transform` once settled so fixed descendants keep their viewport containing block). No-op when `direction === 0`
 * or under `prefers-reduced-motion: reduce`.
 */
export function directional_enter(
	el: HTMLElement,
	direction: -1 | 0 | 1,
	axis: 'x' | 'y' = 'x'
): void {
	if (direction === 0 || reduced()) return;
	for (const running of el.getAnimations()) running.cancel();
	const offset = axis === 'x' ? `${direction * SLIDE_X}px, 0` : `0, ${direction * SLIDE_Y}px`;
	el.animate(
		[
			{ opacity: 0.45, transform: `translate3d(${offset}, 0)` },
			{ opacity: 1, transform: 'translate3d(0, 0, 0)' }
		],
		{ duration: SLIDE_MS, easing: EASE_OUT }
	);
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
	Math.max(
		0,
		...skeleton.getAnimations().map((own) => own.effect?.getComputedTiming().progress ?? 0)
	);
/** Skeletons fading out at most at once: each measures where it stands, which a page of nested tables would do by the row. */
const MOST = 8;
let fading = 0;

/**
 * The `out:` of a skeleton that shows itself by `skeleton-in`: it fades where it stood over the content that took its
 * place, which is there from the first frame and does not move. One nobody saw yet (its answer was quick) goes at once.
 */
export function dissolve(skeleton: HTMLElement): TransitionConfig {
	// out of flow before anything is asked of the page, then laid over what took its place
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
