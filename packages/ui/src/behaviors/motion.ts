import { slide, type SlideParams, type TransitionConfig } from 'svelte/transition';

const SPRING_W = 8.4;
const SPRING_NORM = 1 - (1 + SPRING_W) * Math.exp(-SPRING_W);

/** Critically-damped snappy spring easing matching `--ease-spring-snappy` (zero overshoot). */
export const snappy_spring = (t: number): number =>
	t <= 0 ? 0 : t >= 1 ? 1 : (1 - (1 + SPRING_W * t) * Math.exp(-SPRING_W * t)) / SPRING_NORM;

/** Resolves a transition duration in milliseconds, returning `0` when the user prefers reduced motion. */
export const motion_duration = (ms = 160): number =>
	typeof window !== 'undefined' &&
	('happyDOM' in window || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
		? 0
		: ms;

/** Options for `disclosure_slide`. */
export type DisclosureSlideOptions = {
	/** Duration in milliseconds before reduced-motion adjustment (default `160`). */
	duration?: number;
	/** Slide axis (`'y'` default). */
	axis?: SlideParams['axis'];
};

/** Snappy critically-damped slide transition for accordions and in-flow disclosures. */
export const disclosure_slide = (
	node: Element,
	options?: DisclosureSlideOptions
): TransitionConfig =>
	slide(node, {
		duration: typeof node.animate !== 'function' ? 0 : motion_duration(options?.duration ?? 160),
		easing: snappy_spring,
		axis: options?.axis ?? 'y'
	});
