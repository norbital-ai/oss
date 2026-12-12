<!--
@component
A small label tag in a colour variant.
-->
<script lang="ts" module>
	import { type VariantProps, tv } from 'tailwind-variants';

	// Extended badge variants with additional options.
	export const badge_variants = tv({
		base: 'focus:ring-ring focus:ring-offset-background inline-flex max-w-full items-center gap-1 overflow-hidden rounded-badge whitespace-nowrap border px-2 py-0.5 text-xs leading-4 font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-offset-2',
		variants: {
			variant: {
				default: 'bg-brand-muted text-brand-text hover:[&:any-link]:bg-brand/15 border-brand/20',
				brand: 'bg-brand-muted text-brand-text hover:[&:any-link]:bg-brand/15 border-brand/20',
				outline: 'border-border text-muted-foreground hover:[&:any-link]:bg-accent hover:[&:any-link]:text-accent-foreground',
				destructive:
					'bg-destructive text-destructive-foreground hover:[&:any-link]:bg-destructive/80 border-destructive',
				info: 'bg-info text-info-foreground hover:[&:any-link]:bg-info/80 border-info',
				success: 'bg-success text-success-foreground hover:[&:any-link]:bg-success/80 border-success',
				warning: 'bg-warning text-warning-foreground hover:[&:any-link]:bg-warning/80 border-warning'
			}
		},
		defaultVariants: {
			variant: 'default'
		}
	});

	/** The colour variants of `Badge`. */
	export type BadgeVariant = VariantProps<typeof badge_variants>['variant'];
</script>

<script lang="ts">
	import { cn, type WithElementRef } from '../utils.js';
	import type { HTMLAnchorAttributes } from 'svelte/elements';

	let {
		ref = $bindable(null),
		href,
		class: className,
		variant = 'default',
		children,
		...restProps
	}: WithElementRef<HTMLAnchorAttributes> & {
		/** The colour: `default`/`brand`, `outline`, `destructive`, `info`, `success` or `warning`. */
		variant?: BadgeVariant;
	} = $props();
</script>

<svelte:element
	this={href ? 'a' : 'span'}
	bind:this={ref}
	{href}
	class={/* repository-health:allow UI25 -- the badge recipe is a tailwind-variants `tv()` whose literal classes live in the module script */ cn(
		badge_variants({ variant }),
		className
	)}
	{...restProps}
>
	{@render children?.()}
</svelte:element>
