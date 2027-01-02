<!--
@component
Native-feeling touch and keyboard slide carousel with CSS scroll-snap, morphing pill pagination,
optional peek cards, desktop arrow controls and optional adaptive auto-height. Built directly on
`create_carousel` so arrow/Home/End navigation, ARIA live announcements and reduced-motion rules
work out of the box.
@example
<Carousel items={cards} label="Featured updates" peek>
	{#snippet slide(item)}
		<Surface tone="card" padding="md">{item.title}</Surface>
	{/snippet}
</Carousel>
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';

	/** Gap scale between adjacent carousel slides. */
	export type CarouselGap = 'none' | 'xs' | 'sm' | 'md';

	/** Props accepted by `Carousel`. */
	export type CarouselProps<T = unknown> = Omit<HTMLAttributes<HTMLDivElement>, 'children'> & {
		/** Ordered list of items rendered as slides. */
		items: readonly T[];
		/** Slide renderer receiving each item and its 0-based index. */
		slide: Snippet<[T, number]>;
		/** Active slide index (0-based, bindable). */
		index?: number;
		/** Called when the active slide changes via swipe, arrows, dots, keyboard or autoplay. */
		on_change?: (index: number) => void;
		/** Accessible label for the carousel region (default `'Carousel'`). */
		label?: string;
		/** Wrap past the first/last slide (default `false`). */
		loop?: boolean;
		/** Optional autoplay interval in ms; pauses on hover, focus and reduced motion. */
		autoplay_ms?: number;
		/** Space between slides (default `'sm'`). */
		gap?: CarouselGap;
		/** Show a sliver of the next slide to signal swipeability on mobile/desktop (default `false`). */
		peek?: boolean;
		/** Show prev/next navigation buttons: `'auto'` (desktop fine pointers only), `true`, or `false`. */
		arrows?: 'auto' | boolean;
		/** Show morphing pill pagination dots below the track (default `true`). */
		dots?: boolean;
		/** Smoothly animate carousel height when slides have different heights (default `false`). */
		auto_height?: boolean;
		/** Classes applied to each slide wrapper. */
		slide_class?: string;
	};

	const GAP_CLASS: Record<CarouselGap, string> = {
		none: 'gap-0',
		xs: 'gap-1.5',
		sm: 'gap-2.5',
		md: 'gap-4'
	};
</script>

<script lang="ts" generics="T">
	import { AUTO_HEIGHT_DURATION, SNAPPY_EASING } from '../../behaviors/auto-height.svelte.js';
	import { create_carousel } from '../../behaviors/widgets-extra.svelte.js';
	import Icon from '../icon/icon-wrapper.svelte';
	import { cn, ui_text } from '../utils.js';

	let {
		items,
		slide,
		index = $bindable(0),
		on_change,
		label = 'Carousel',
		loop = false,
		autoplay_ms,
		gap = 'sm',
		peek = false,
		arrows = 'auto',
		dots = true,
		auto_height = false,
		slide_class,
		class: className,
		...rest
	}: CarouselProps<T> = $props();

	const t = ui_text();
	const carousel = create_carousel({
		count: () => items.length,
		index: () => index,
		on_change: (next) => {
			index = next;
			on_change?.(next);
		},
		get loop() {
			return loop;
		},
		get autoplay_ms() {
			return autoplay_ms;
		},
		get label() {
			return label;
		}
	});

	const showArrows = $derived(arrows !== false && items.length > 1);
	const arrowVisibility = $derived(
		arrows === true
			? 'grid'
			: 'hidden [@media(hover:hover)_and_(pointer:fine)]:grid [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover/carousel:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within/carousel:opacity-100'
	);

	// Track the active slide's true rendered height when `auto_height` is enabled so shorter slides
	// never inherit dead whitespace from taller siblings in the horizontal flex track.
	let viewportEl = $state<HTMLElement | null>(null);
	const slideNodes = new Map<number, HTMLElement>();
	let activeHeight = $state<number | null>(null);
	let activeAnim: Animation | null = null;

	const reducedMotion = () =>
		typeof window !== 'undefined' &&
		('happyDOM' in window ||
			(typeof window.matchMedia === 'function' &&
				window.matchMedia('(prefers-reduced-motion: reduce)').matches));

	function registerSlide(i: number) {
		return (node: HTMLElement) => {
			slideNodes.set(i, node);
			return () => {
				if (slideNodes.get(i) === node) slideNodes.delete(i);
			};
		};
	}

	function setViewportHeight(next: number, animate: boolean) {
		const rounded = Math.ceil(next);
		if (rounded <= 0) return;
		const prev = activeHeight;
		if (prev === null || !animate || Math.abs(rounded - prev) <= 1) {
			activeAnim?.cancel();
			activeAnim = null;
			activeHeight = rounded;
			return;
		}
		const el = viewportEl;
		if (el === null || reducedMotion() || typeof el.animate !== 'function' || document.hidden) {
			activeAnim?.cancel();
			activeAnim = null;
			activeHeight = rounded;
			return;
		}
		const from = activeAnim !== null ? el.getBoundingClientRect().height : prev;
		activeAnim?.cancel();
		activeHeight = rounded;
		const anim = el.animate([{ height: `${from}px` }, { height: `${rounded}px` }], {
			duration: AUTO_HEIGHT_DURATION,
			easing: SNAPPY_EASING
		});
		activeAnim = anim;
		const settle = () => {
			if (activeAnim === anim) activeAnim = null;
		};
		void anim.finished.then(settle, settle);
	}

	$effect(() => {
		if (!auto_height) {
			activeAnim?.cancel();
			activeAnim = null;
			activeHeight = null;
			return;
		}
		const currentIdx = carousel.index;
		const activeSlide = slideNodes.get(currentIdx);
		if (activeSlide === undefined) return;
		const initial = activeHeight === null;
		setViewportHeight(activeSlide.getBoundingClientRect().height, !initial);
		if (typeof ResizeObserver === 'undefined') return;
		const ro = new ResizeObserver(([entry]) => {
			const h = entry?.borderBoxSize?.[0]?.blockSize ?? activeSlide.getBoundingClientRect().height;
			setViewportHeight(h, activeHeight !== null);
		});
		ro.observe(activeSlide);
		return () => ro.disconnect();
	});
</script>

{#if items.length > 0}
	<div
		{...rest}
		{...carousel.root_attrs()}
		{@attach carousel.root}
		data-carousel
		class={cn(
			'group/carousel relative flex min-w-0 flex-col gap-1.5 pointer-coarse:gap-1',
			className
		)}
	>
		<div
			bind:this={viewportEl}
			data-carousel-viewport
			style:height={auto_height && activeHeight !== null ? `${activeHeight}px` : undefined}
			class={cn('relative min-w-0', auto_height && 'overflow-y-clip')}
		>
			<div
				data-carousel-track
				{@attach carousel.track}
				class={cn(
					'flex min-w-0 snap-x snap-mandatory overflow-x-auto overscroll-x-contain scroll-smooth',
					GAP_CLASS[gap],
					auto_height ? 'items-start' : 'items-stretch'
				)}
			>
				{#each items as item, i (i)}
					{@const isActive = i === carousel.index}
					<div
						{...carousel.slide_attrs(i)}
						{@attach registerSlide(i)}
						data-carousel-slide
						data-active={isActive || undefined}
						class={cn(
							'min-w-0 shrink-0 snap-start snap-always transition-opacity duration-[var(--motion-fast)] ease-out motion-reduce:transition-none',
							peek ? 'basis-[86%] sm:basis-[82%]' : 'basis-full',
							!auto_height && '[&>*]:h-full',
							peek && !isActive && 'opacity-80',
							slide_class
						)}
					>
						{@render slide(item, i)}
					</div>
				{/each}
			</div>

			{#if showArrows}
				<button
					type="button"
					disabled={!carousel.can_prev}
					onclick={carousel.prev}
					aria-label={t('previous')}
					data-carousel-prev
					class={cn(
						arrowVisibility,
						'absolute top-1/2 left-2 z-10 size-8 -translate-y-1/2 place-items-center rounded-full border border-border bg-popover/90 text-foreground shadow-sm backdrop-blur-xs transition-[opacity,transform,background-color] duration-[var(--motion-fast)] ease-spring-snappy hover:bg-popover active:scale-95 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-0'
					)}
				>
					<Icon name="lucide:chevron-left" class="size-4" />
				</button>
				<button
					type="button"
					disabled={!carousel.can_next}
					onclick={carousel.next}
					aria-label={t('next')}
					data-carousel-next
					class={cn(
						arrowVisibility,
						'absolute top-1/2 right-2 z-10 size-8 -translate-y-1/2 place-items-center rounded-full border border-border bg-popover/90 text-foreground shadow-sm backdrop-blur-xs transition-[opacity,transform,background-color] duration-[var(--motion-fast)] ease-spring-snappy hover:bg-popover active:scale-95 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-0'
					)}
				>
					<Icon name="lucide:chevron-right" class="size-4" />
				</button>
			{/if}
		</div>

		{#if dots && items.length > 1}
			<div
				class="flex flex-wrap items-center justify-center gap-y-0.5"
				role="tablist"
				aria-label={label}
				data-carousel-dots
			>
				{#each items as _item, i (i)}
					{@const active = i === carousel.index}
					<button
						type="button"
						role="tab"
						aria-selected={active}
						aria-label={`${i + 1} / ${items.length}`}
						data-carousel-dot={i}
						data-active={active || undefined}
						onclick={() => carousel.go_to(i)}
						class="group/dot grid h-6 cursor-pointer place-items-center rounded-full px-1.5 [--hit-target:0px] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none pointer-coarse:h-9 pointer-coarse:px-2"
					>
						<span
							aria-hidden="true"
							class={cn(
								'h-1.5 rounded-full transition-[width,background-color,opacity] duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none',
								active
									? 'w-5 bg-foreground opacity-100'
									: 'w-1.5 bg-muted-foreground/40 opacity-75 group-hover/dot:bg-muted-foreground/70'
							)}
						></span>
					</button>
				{/each}
			</div>
		{/if}
	</div>
{/if}
