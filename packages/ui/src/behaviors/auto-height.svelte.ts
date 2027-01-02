// Interruptible height transitions (`bind_auto_height`) and gliding active-segment indicators
// (`bind_active_indicator`) — snappy, zero-overshoot motion matching `--ease-spring-snappy`.
import type { Attachment } from 'svelte/attachments';

/** Default snappy duration in milliseconds for height transitions (opinionated framework cadence). */
export const AUTO_HEIGHT_DURATION = 180;

/** Snappy critically-damped timing curve (matches `--ease-spring-snappy` feel without WAAPI linear() gaps). */
export const SNAPPY_EASING = 'cubic-bezier(0.2, 0, 0, 1)';

const prefersReducedMotion = (): boolean =>
	typeof window !== 'undefined' &&
	('happyDOM' in window ||
		(typeof window.matchMedia === 'function' &&
			window.matchMedia('(prefers-reduced-motion: reduce)').matches));

/** Options for `bind_auto_height`. */
export type AutoHeightOptions = {
	/** Transition duration in ms (default `180`). */
	readonly duration?: number;
	/** Disable animation reactively. */
	readonly disabled?: () => boolean;
	/**
	 * When `true`, animate height only within 400ms of a user click/toggle inside the container
	 * (useful for data-loaded sections that should settle immediately on initial fetch). Default `false`.
	 */
	readonly interaction_only?: boolean;
};

/**
 * Smoothly and interruptibly animates a container's height whenever its inner content changes size
 * (cards expanding, step wizards, inline forms, filter panels, carousel slides).
 *
 * Skips initial mount so pages never roll out on load, starts mid-flight interruptions from the
 * element's current rendered height so rapid toggles never jump, clips overflow only while moving
 * so focus rings and popovers are never clipped at rest, and honours `prefers-reduced-motion`.
 */
export function bind_auto_height(options: AutoHeightOptions = {}): Attachment<HTMLElement> {
	return (node) => {
		if (typeof ResizeObserver === 'undefined') return;
		const duration = options.duration ?? AUTO_HEIGHT_DURATION;
		const interactionOnly = options.interaction_only === true;

		let activeAnim: Animation | null = null;
		let asked = -Infinity;
		const onInteract = () => {
			asked = performance.now();
		};
		if (interactionOnly) {
			node.addEventListener('click', onInteract, true);
			node.addEventListener('toggle', onInteract, true);
		}

		const outerEdges = (): number => {
			const style = getComputedStyle(node);
			return (
				(parseFloat(style.paddingTop) || 0) +
				(parseFloat(style.paddingBottom) || 0) +
				(parseFloat(style.borderTopWidth) || 0) +
				(parseFloat(style.borderBottomWidth) || 0)
			);
		};

		const pickTarget = (): Element | null =>
			node.querySelector(':scope > [data-auto-height-inner]') ?? node.firstElementChild;

		let observed = pickTarget();
		let lastInnerHeight = observed?.getBoundingClientRect().height ?? 0;
		let hasMeasured = lastInnerHeight > 0;

		const cancelAnim = () => {
			if (activeAnim !== null) {
				activeAnim.cancel();
				activeAnim = null;
			}
			delete node.dataset.autoHeightMoving;
			node.style.removeProperty('will-change');
		};

		const animateHeight = (fromOuter: number, toOuter: number) => {
			if (
				duration <= 0 ||
				options.disabled?.() === true ||
				prefersReducedMotion() ||
				typeof node.animate !== 'function' ||
				!node.isConnected ||
				document.hidden
			) {
				cancelAnim();
				return;
			}
			const currentRendered = activeAnim !== null ? node.getBoundingClientRect().height : fromOuter;
			cancelAnim();
			if (Math.abs(toOuter - currentRendered) <= 1) return;
			node.dataset.autoHeightMoving = '';
			node.style.willChange = 'height';
			const anim = node.animate(
				[
					{ height: `${currentRendered}px`, overflow: 'clip' },
					{ height: `${toOuter}px`, overflow: 'clip' }
				],
				{ duration, easing: SNAPPY_EASING }
			);
			activeAnim = anim;
			const settle = () => {
				if (activeAnim !== anim) return;
				activeAnim = null;
				delete node.dataset.autoHeightMoving;
				node.style.removeProperty('will-change');
			};
			void anim.finished.then(settle, settle);
		};

		const resize = new ResizeObserver(([entry]) => {
			if (entry === undefined) return;
			const next =
				entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
			if (!hasMeasured) {
				lastInnerHeight = next;
				hasMeasured = next > 0;
				return;
			}
			const shouldMove =
				lastInnerHeight > 0 &&
				next > 0 &&
				Math.abs(next - lastInnerHeight) > 1 &&
				!('moving' in node.dataset) &&
				node.querySelector('[data-disclosure-moving], [data-auto-height-moving]') === null &&
				(!interactionOnly || performance.now() - asked < 450);

			if (shouldMove) {
				const edge = outerEdges();
				animateHeight(lastInnerHeight + edge, next + edge);
			}
			lastInnerHeight = next;
		});

		// Gently fade and glide newly inserted children in sync with the height change so content
		// never feels abruptly sliced behind the clip mask.
		const reveal = new MutationObserver((records) => {
			if (
				!hasMeasured ||
				duration <= 0 ||
				options.disabled?.() === true ||
				prefersReducedMotion() ||
				!node.isConnected ||
				document.hidden ||
				node.querySelector('[data-disclosure-moving], [data-auto-height-moving]') !== null
			)
				return;
			for (const record of records) {
				for (const added of record.addedNodes) {
					if (!(added instanceof HTMLElement) || typeof added.animate !== 'function') continue;
					added.animate(
						[
							{ opacity: 0, transform: 'translate3d(0, -4px, 0)' },
							{ opacity: 1, transform: 'translate3d(0, 0, 0)' }
						],
						{ duration: Math.min(duration, 140), easing: SNAPPY_EASING }
					);
				}
			}
		});

		const attachObserved = (el: Element | null) => {
			if (el === null) return;
			resize.observe(el);
			reveal.observe(el, { childList: true });
		};

		attachObserved(observed);

		const structure = new MutationObserver(() => {
			const next = pickTarget();
			if (next === observed) return;
			if (observed !== null) resize.unobserve(observed);
			reveal.disconnect();
			observed = next;
			lastInnerHeight = observed?.getBoundingClientRect().height ?? 0;
			hasMeasured = lastInnerHeight > 0;
			attachObserved(observed);
		});
		structure.observe(node, { childList: true });

		return () => {
			structure.disconnect();
			reveal.disconnect();
			resize.disconnect();
			if (interactionOnly) {
				node.removeEventListener('click', onInteract, true);
				node.removeEventListener('toggle', onInteract, true);
			}
			cancelAnim();
		};
	};
}

/** Options for `bind_active_indicator`. */
export type ActiveIndicatorOptions = {
	/** Reactive active key/value; changes trigger measurement and glide. */
	readonly active: () => string | number | undefined;
	/** CSS selector matching the active trigger inside the host (default `[data-state="active"], [aria-checked="true"], [aria-selected="true"]`). */
	readonly selector?: string;
	/** Disable indicator positioning (e.g. when control is collapsed). */
	readonly disabled?: () => boolean;
};

/**
 * Drives a gliding `[data-active-indicator]` pill or underline bar inside a `SegmentedControl`,
 * `Tabs`, or `TabStrip` container. Snaps instantaneously on first paint, glides with GPU
 * `transform` + `width`/`height` on switches (`130ms` snappy), tracks resizes, and hides cleanly
 * when nothing is active.
 */
export function bind_active_indicator(options: ActiveIndicatorOptions): Attachment<HTMLElement> {
	const selector =
		options.selector ??
		':scope > [data-state="active"], :scope > [aria-checked="true"], :scope > [aria-selected="true"]';
	const duration = 130;

	return (container) => {
		if (typeof window === 'undefined' || 'happyDOM' in window) return;

		let mounted = false;
		let raf = 0;

		const sync = (animate: boolean) => {
			const indicator = container.querySelector<HTMLElement>(':scope > [data-active-indicator]');
			if (indicator === null) return;
			if (options.disabled?.() === true) {
				indicator.style.opacity = '0';
				container.removeAttribute('data-indicator-ready');
				return;
			}
			const activeEl = container.querySelector<HTMLElement>(selector);
			if (activeEl === null) {
				indicator.style.opacity = '0';
				container.removeAttribute('data-indicator-ready');
				mounted = false;
				return;
			}
			const cRect = container.getBoundingClientRect();
			const aRect = activeEl.getBoundingClientRect();
			if (cRect.width <= 0 || aRect.width <= 0 || aRect.height <= 0) {
				indicator.style.opacity = '0';
				container.removeAttribute('data-indicator-ready');
				return;
			}
			const x = aRect.left - cRect.left + container.scrollLeft;
			const y = aRect.top - cRect.top + container.scrollTop;
			const useMotion = animate && mounted && !prefersReducedMotion() && duration > 0;
			indicator.style.transition = useMotion
				? `transform ${duration}ms ${SNAPPY_EASING}, width ${duration}ms ${SNAPPY_EASING}, height ${duration}ms ${SNAPPY_EASING}, opacity 90ms ease-out`
				: 'none';
			indicator.style.transform = `translate3d(${x}px, ${y}px, 0)`;
			indicator.style.width = `${aRect.width}px`;
			indicator.style.height = `${aRect.height}px`;
			if (container.dataset.tabsVariant !== 'underline') {
				indicator.style.borderRadius = getComputedStyle(activeEl).borderRadius;
			}
			indicator.style.opacity = '1';
			container.setAttribute('data-indicator-ready', 'true');
			mounted = true;
		};

		const schedule = (animate: boolean) => {
			if (raf !== 0) cancelAnimationFrame(raf);
			raf = requestAnimationFrame(() => {
				raf = 0;
				sync(animate);
			});
		};

		$effect(() => {
			options.active();
			options.disabled?.();
			schedule(true);
		});

		const ro =
			typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => schedule(false));
		ro?.observe(container);

		const mo =
			typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => schedule(false));
		mo?.observe(container, { childList: true });

		return () => {
			if (raf !== 0) cancelAnimationFrame(raf);
			ro?.disconnect();
			mo?.disconnect();
			container.removeAttribute('data-indicator-ready');
		};
	};
}
