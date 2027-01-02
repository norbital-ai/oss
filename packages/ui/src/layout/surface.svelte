<!--
@component
A semantic surface container (`card`, `subtle`, `muted`, `lane`, `popover`, `transparent`) with
standardized hairline border, corner geometry (`control` 6px, `overlay` 12px, `inset` 4px) and
spacing — eliminating raw Tailwind border/radius/dark: utility soup in tenant pages.
@example
<Surface tone="card" padding="md" radius="control">
	<Stack gap="sm">...</Stack>
</Surface>
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';

	/** Semantic surface fill role. */
	export type SurfaceTone = 'card' | 'subtle' | 'muted' | 'lane' | 'popover' | 'transparent';
	/** Inner padding scale for `Surface`. */
	export type SurfacePadding = 'none' | 'xs' | 'sm' | 'md' | 'lg';
	/** Corner geometry role for `Surface`. */
	export type SurfaceRadius = 'control' | 'overlay' | 'inset' | 'none';

	/** Props accepted by `Surface`. */
	export type SurfaceProps = HTMLAttributes<HTMLElement> & {
		/** Semantic surface fill (default `'card'`). */
		tone?: SurfaceTone;
		/** Inner padding scale (default `'md'`). */
		padding?: SurfacePadding;
		/** Corner geometry token (default `'control'` — 6px). */
		radius?: SurfaceRadius;
		/** Hairline semantic border (default `true`). */
		bordered?: boolean;
		/** Subtle hover and active press feedback for clickable/interactive surfaces (default `false`). */
		interactive?: boolean;
		/** Smoothly animate height when card contents expand, collapse or swap in place (default `false`). */
		auto_height?: boolean;
		/** Underlying HTML element (default `'div'`). */
		as?: 'div' | 'section' | 'article' | 'aside' | 'li' | 'header' | 'footer';
		/** Inner surface content. */
		children?: Snippet;
	};

	const TONE: Record<SurfaceTone, string> = {
		card: 'bg-surface-card text-card-foreground',
		subtle: 'bg-surface-subtle text-foreground',
		muted: 'bg-surface-muted text-foreground',
		lane: 'bg-surface-lane text-foreground',
		popover: 'bg-surface-popover text-popover-foreground',
		transparent: 'bg-transparent text-foreground'
	};

	const PADDING: Record<SurfacePadding, string> = {
		none: '',
		xs: 'p-2',
		sm: 'p-3',
		md: 'p-4',
		lg: 'p-6'
	};

	const RADIUS: Record<SurfaceRadius, string> = {
		control: 'rounded-control',
		overlay: 'rounded-overlay',
		inset: 'rounded-inset',
		none: 'rounded-none'
	};
</script>

<script lang="ts">
	import { bind_auto_height } from '../behaviors/auto-height.svelte.js';
	import { cn } from '../primitives/utils.js';

	let {
		tone = 'card',
		padding = 'md',
		radius = 'control',
		bordered = true,
		interactive = false,
		auto_height = false,
		as = 'div',
		class: className,
		children,
		...rest
	}: SurfaceProps = $props();
</script>

<svelte:element
	this={as}
	data-surface={tone}
	data-auto-height={auto_height || undefined}
	class={cn(
		TONE[tone],
		PADDING[padding],
		RADIUS[radius],
		bordered && 'border border-border',
		interactive &&
			'transition-[background-color,border-color,transform] duration-100 ease-out [@media(hover:hover)_and_(pointer:fine)]:hover:bg-surface-hover active:scale-[0.99] active:bg-accent/70',
		className
	)}
	{...rest}
>
	{#if auto_height}
		<!-- Animate inside the surface's padding so borders and bottom padding stay crisp during reveals. -->
		<div data-auto-height-track class="min-w-0" {@attach bind_auto_height()}>
			<div data-auto-height-inner class="min-w-0">
				{@render children?.()}
			</div>
		</div>
	{:else}
		{@render children?.()}
	{/if}
</svelte:element>
