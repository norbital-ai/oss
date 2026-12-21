import { type SlideParams, type TransitionConfig } from 'svelte/transition';

const SPRING_W = 8.4;
const SPRING_NORM = 1 - (1 + SPRING_W) * Math.exp(-SPRING_W);

/** Critically-damped snappy spring easing matching `--ease-spring-snappy` (zero overshoot). */
export const snappy_spring = (t: number): number =>
	t <= 0 ? 0 : t >= 1 ? 1 : (1 - (1 + SPRING_W * t) * Math.exp(-SPRING_W * t)) / SPRING_NORM;

/** Default duration in milliseconds for symmetric disclosure open and close motion. */
export const DISCLOSURE_DURATION = 180;

/** Symmetric ease-in-out CSS timing curve matching `symmetric_ease` (`quadInOut`). */
export const DISCLOSURE_EASING = 'cubic-bezier(0.45, 0, 0.55, 1)';

/** Symmetric ease-in-out (`quadInOut`): satisfies `f(1 - t) === 1 - f(t)` so opening and closing move identically. */
export const symmetric_ease = (t: number): number =>
	t <= 0 ? 0 : t >= 1 ? 1 : t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;

/** Resolves a transition duration in milliseconds, returning `0` when the user prefers reduced motion. */
export const motion_duration = (ms = DISCLOSURE_DURATION): number =>
	typeof window !== 'undefined' &&
	('happyDOM' in window || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
		? 0
		: ms;

/** Options for `disclosure_slide`. */
export type DisclosureSlideOptions = {
	/** Duration in milliseconds before reduced-motion adjustment (default `180`). */
	duration?: number;
	/** Slide axis (`'y'` default). */
	axis?: SlideParams['axis'];
};

const disclosureMoveGen = new WeakMap<Element, number>();

/** Marks `node` as mid-disclosure so enclosing height observers (`contentMotion`) sit out the transition. */
export function mark_disclosure_moving(node: Element, durationMs: number): void {
	if (durationMs <= 0) return;
	const gen = (disclosureMoveGen.get(node) ?? 0) + 1;
	disclosureMoveGen.set(node, gen);
	node.setAttribute('data-disclosure-moving', '');
	setTimeout(() => {
		if (disclosureMoveGen.get(node) === gen) {
			node.removeAttribute('data-disclosure-moving');
		}
	}, durationMs + 40);
}

/**
 * Symmetric slide + fade transition for accordions and in-flow disclosures.
 * Uses `symmetric_ease` on both size and opacity so expanding and collapsing have the exact same cadence and zero blink.
 */
export const disclosure_slide = (
	node: Element,
	options?: DisclosureSlideOptions
): TransitionConfig => {
	const duration =
		typeof node.animate !== 'function'
			? 0
			: motion_duration(options?.duration ?? DISCLOSURE_DURATION);
	const axis = options?.axis ?? 'y';
	const style = getComputedStyle(node);
	const opacity = +style.opacity;
	const primary = axis === 'y' ? 'height' : 'width';
	const primaryValue = parseFloat(style[primary]);
	const paddingStart = parseFloat(style[axis === 'y' ? 'paddingTop' : 'paddingLeft']);
	const paddingEnd = parseFloat(style[axis === 'y' ? 'paddingBottom' : 'paddingRight']);
	const marginStart = parseFloat(style[axis === 'y' ? 'marginTop' : 'marginLeft']);
	const marginEnd = parseFloat(style[axis === 'y' ? 'marginBottom' : 'marginRight']);
	const borderStart = parseFloat(style[axis === 'y' ? 'borderTopWidth' : 'borderLeftWidth']);
	const borderEnd = parseFloat(style[axis === 'y' ? 'borderBottomWidth' : 'borderRightWidth']);
	const pStartName = axis === 'y' ? 'padding-top' : 'padding-left';
	const pEndName = axis === 'y' ? 'padding-bottom' : 'padding-right';
	const mStartName = axis === 'y' ? 'margin-top' : 'margin-left';
	const mEndName = axis === 'y' ? 'margin-bottom' : 'margin-right';
	const bStartName = axis === 'y' ? 'border-top-width' : 'border-left-width';
	const bEndName = axis === 'y' ? 'border-bottom-width' : 'border-right-width';

	mark_disclosure_moving(node, duration);

	return {
		duration,
		easing: symmetric_ease,
		css: (t) =>
			'overflow: hidden;' +
			`opacity: ${t * opacity};` +
			`${primary}: ${t * primaryValue}px;` +
			`${pStartName}: ${t * paddingStart}px;` +
			`${pEndName}: ${t * paddingEnd}px;` +
			`${mStartName}: ${t * marginStart}px;` +
			`${mEndName}: ${t * marginEnd}px;` +
			`${bStartName}: ${t * borderStart}px;` +
			`${bEndName}: ${t * borderEnd}px;`
	};
};
