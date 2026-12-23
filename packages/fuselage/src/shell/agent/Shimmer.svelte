<!-- The words of work still going on: a light band sweeps across muted text (still under reduced motion). -->
<script lang="ts">
	import type { HTMLAttributes } from 'svelte/elements';

	let {
		children,
		class: className = '',
		...rest
	}: HTMLAttributes<HTMLSpanElement> & { class?: string } = $props();
</script>

<span class="shimmer {className}" {...rest}>{@render children?.()}</span>

<style>
	.shimmer {
		background: linear-gradient(
				90deg,
				var(--color-muted-foreground) 35%,
				var(--color-foreground) 50%,
				var(--color-muted-foreground) 65%
			)
			0 0 / 250% 100%;
		-webkit-background-clip: text;
		background-clip: text;
		color: transparent;
		animation: shimmer 1.8s linear infinite;
	}
	@keyframes shimmer {
		from {
			background-position: 100% 0;
		}
		to {
			background-position: -150% 0;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.shimmer {
			animation: none;
			color: var(--color-muted-foreground);
		}
	}
</style>
