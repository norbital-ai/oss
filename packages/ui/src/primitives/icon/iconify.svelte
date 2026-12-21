<!--
@component
An Iconify icon that holds its place: until its drawing has loaded an empty one of the same size stands there, so the
words beside it never move.
-->
<script lang="ts">
	import Icon, { iconLoaded, loadIcons } from '@iconify/svelte';
	import { cn } from '../utils.js';

	let {
		icon,
		class: className,
		'aria-hidden': hidden,
		'aria-label': label
	}: {
		/** An Iconify name (`lucide:users`). */
		icon: string;
		/** Classes on the svg (size and colour). */
		class?: string | undefined;
		'aria-hidden'?: boolean | 'true' | 'false';
		/** What the icon says where no words stand beside it. */
		'aria-label'?: string;
	} = $props();
	let arrived = $state(0);
	const drawn = $derived(arrived >= 0 && iconLoaded(icon));
	const resolvedClass = $derived(cn('shrink-0', className));
	$effect(() => {
		if (!drawn) return loadIcons([icon], () => arrived++);
	});
</script>

{#if drawn}<Icon {icon} class={resolvedClass} aria-hidden={hidden} aria-label={label} />{:else}<svg
		width="1em"
		height="1em"
		class={resolvedClass}
		aria-hidden="true"
	></svg>{/if}
