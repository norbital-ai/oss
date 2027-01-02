<!--
@component
Smoothly and interruptibly animates its own height when its content grows or shrinks — built for
expandable cards, in-place state changes, step wizards, inline forms and filter panels. Skips first
mount so pages never roll out on load, and clips overflow only while animating so focus rings and
floating popovers remain unclipped at rest.
@example
<AutoHeight>
	{#if expanded}
		<p>Expanded card details...</p>
	{:else}
		<p>Summary</p>
	{/if}
</AutoHeight>
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';

	/** Props accepted by `AutoHeight`. */
	export type AutoHeightProps = HTMLAttributes<HTMLElement> & {
		/** Disable height animation while keeping content rendered normally. */
		disabled?: boolean;
		/** Animate only in response to a user click or toggle inside (default `false`). */
		interaction_only?: boolean;
		/** Underlying semantic HTML element (default `'div'`). */
		as?: 'div' | 'section' | 'article' | 'aside';
		/** Element reference bound to the animated outer wrapper. */
		ref?: HTMLElement | null;
		/** Dynamic content whose height changes are animated. */
		children: Snippet;
	};
</script>

<script lang="ts">
	import { bind_auto_height } from '../../behaviors/auto-height.svelte.js';
	import { cn } from '../utils.js';

	let {
		disabled = false,
		interaction_only = false,
		as = 'div',
		ref = $bindable(null),
		class: className,
		children,
		...rest
	}: AutoHeightProps = $props();
</script>

<svelte:element
	this={as}
	bind:this={ref}
	data-auto-height
	class={cn('min-w-0', className)}
	{@attach bind_auto_height({
		disabled: () => disabled,
		interaction_only
	})}
	{...rest}
>
	<div data-auto-height-inner class="min-w-0">
		{@render children()}
	</div>
</svelte:element>
