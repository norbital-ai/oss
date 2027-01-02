<!--
@component
A button (or a link, with `href`) in a variant and size.
@example
<Button variant="outline" onclick={save}>Save</Button>
-->
<script lang="ts" module>
	import { cn, merge_props, type WithElementRef } from '../utils.js';
	import type { HTMLAnchorAttributes, HTMLButtonAttributes } from 'svelte/elements';
	import type { HapticKind } from '../utils.js';
	import { type VariantProps, tv } from 'tailwind-variants';

	export const button_variants = tv({
		base: 'focus-visible:ring-ring inline-flex items-center justify-center-safe gap-1.5 whitespace-nowrap rounded-sm text-xs font-medium pointer-coarse:rounded-touch pointer-coarse:text-[0.8125rem] transition-[color,background-color,border-color,box-shadow,scale] duration-[var(--motion-fast)] ease-spring-snappy active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50',
		variants: {
			variant: {
				default: 'bg-primary text-primary-foreground hover:bg-primary/90',
				/** The one chromatic action per view; every other action stays neutral. */
				brand:
					'bg-brand text-brand-foreground hover:bg-brand/90 focus-visible:ring-brand-foreground',
				destructive: 'bg-destructive text-destructive-foreground hover:bg-destructive/90',
				outline:
					'border-input bg-background hover:bg-accent hover:text-accent-foreground active:bg-muted border',
				secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/80',
				ghost: 'hover:bg-accent hover:text-accent-foreground active:bg-accent',
				link: 'text-primary underline-offset-4 hover:underline focus-visible:ring-0 focus-visible:outline-none focus-visible:underline focus-visible:decoration-ring focus-visible:decoration-2 focus-visible:underline-offset-4'
			},
			// the one control size (`CONTROL_SIZE`): a text button and an icon button stand as tall as the fields beside them;
			// `lg` is only for a lone call to action outside forms and toolbars (a kiosk, a landing page)
			size: {
				default: 'h-8 max-w-full overflow-hidden px-3',
				icon: 'size-8',
				lg: 'h-10 max-w-full overflow-hidden rounded-md px-8 text-sm'
			}
		},
		defaultVariants: {
			variant: 'default',
			size: 'default'
		}
	});

	export type ButtonVariant = VariantProps<typeof button_variants>['variant'];
	export type ButtonSize = VariantProps<typeof button_variants>['size'];

	/** The props of `Button`: the button's (or link's) attributes, `variant`, `size` and `haptic`. */
	export type ButtonProps = WithElementRef<HTMLButtonAttributes> &
		WithElementRef<HTMLAnchorAttributes> & {
			/** `default`, `brand` (the one chromatic action per view), `destructive`, `outline`, `secondary`, `ghost` or `link`. */
			variant?: ButtonVariant;
			/** `default` (the field height), `icon` (square) or `lg` (a lone call to action outside forms and toolbars). */
			size?: ButtonSize;
			/** Inert like `disabled` but keeps its normal styling. */
			readonly?: boolean;
			/** A tick on tap where the device has a motor; for decisions, not for every button. */
			haptic?: HapticKind;
			/** A tooltip on hover. */
			hint?: string;
			/** The tooltip while `disabled`, in place of `hint`: why it cannot be pressed. */
			disabled_message?: string;
			/** The tooltip while `readonly`, in place of `hint`. */
			readonly_message?: string;
			/** Accessible description exposed to assistive technology; defaults to `hint` / unavailable message when not duplicating `aria-label`. */
			'aria-description'?: string | null | undefined;
		};
</script>

<script lang="ts">
	import Tooltip from '../tooltip/tooltip.svelte';
	import { haptic as tick } from '../utils.js';

	let {
		class: className,
		variant = 'default',
		size = 'default',
		ref = $bindable(null),
		href = undefined,
		type = 'button',
		children,
		disabled = false,
		readonly = false,
		hint,
		disabled_message,
		readonly_message,
		haptic,
		onclick,
		...restProps
	}: ButtonProps = $props();

	// Determine if interactions should be prevented
	const isInteractive = $derived(!disabled && !readonly);

	// Determine what tooltip message to show
	const tooltipMessage = $derived.by(() => {
		if (disabled && disabled_message) {
			return disabled_message;
		}
		if (readonly && readonly_message) {
			return readonly_message;
		}
		return hint;
	});

	// Should show tooltip if any message is available
	const shouldShowTooltip = $derived(Boolean(tooltipMessage));

	// On touch devices, only open a tap popover when explaining why an unavailable button cannot be pressed;
	// enabled action buttons keep desktop hover tooltips and ARIA labels without popping sticky overlays on tap.
	const allowTouchPopover = $derived(
		(disabled && Boolean(disabled_message)) || (readonly && Boolean(readonly_message))
	);

	// Expose tooltip hints to assistive tech: icon buttons fall back to aria-label; labelled buttons expose aria-description.
	const ariaLabel = $derived(
		restProps['aria-label'] ??
			(size === 'icon' && !restProps['aria-labelledby'] ? tooltipMessage : undefined)
	);
	const ariaDescription = $derived(
		restProps['aria-description'] ??
			(tooltipMessage && ariaLabel !== tooltipMessage ? tooltipMessage : undefined)
	);

	// Handle click events - prevent if disabled or readonly
	function handleClick(event: MouseEvent): boolean {
		if (!isInteractive) {
			event.preventDefault();
			event.stopPropagation();
			return false;
		}
		if (haptic !== undefined) tick(haptic);
		return true;
	}

	const handleButtonClick = (
		event: MouseEvent & { currentTarget: EventTarget & HTMLButtonElement }
	) => {
		if (handleClick(event)) onclick?.(event);
	};

	const handleAnchorClick = (
		event: MouseEvent & { currentTarget: EventTarget & HTMLAnchorElement }
	) => {
		if (handleClick(event)) onclick?.(event);
	};

	// Compute final classes - readonly doesn't get disabled styles
	const computedClass = $derived(
		cn(
			button_variants({ variant, size }),
			{
				// Readonly gets pointer-events-none but no opacity change
				'pointer-events-none': readonly && !disabled
				// Keep the default disabled styles when actually disabled
			},
			className
		)
	);
</script>

{#snippet Button({ props }: { props?: Record<string, unknown> })}
	{#if href}
		{@const mergedProps = merge_props(
			{
				class: computedClass,
				onclick: handleAnchorClick,
				'aria-disabled': disabled || readonly,
				...restProps,
				'aria-label': ariaLabel,
				'aria-description': ariaDescription
			},
			props
		)}
		<a
			bind:this={ref}
			data-button
			data-button-size={size}
			data-button-variant={variant}
			{...mergedProps}
			href={isInteractive ? href : undefined}
		>
			{@render children?.()}
		</a>
	{:else}
		{@const mergedProps = merge_props(
			{
				class: computedClass,
				onclick: handleButtonClick,
				'aria-disabled': disabled || readonly,
				...restProps,
				'aria-label': ariaLabel,
				'aria-description': ariaDescription
			},
			props
		)}
		<button
			bind:this={ref}
			data-button-size={size}
			data-button-variant={variant}
			{...mergedProps}
			{type}
			{disabled}
		>
			{@render children?.()}
		</button>
	{/if}
{/snippet}

{#if shouldShowTooltip}
	<Tooltip
		text={tooltipMessage}
		align="start"
		delay_duration={100}
		touch_popover={allowTouchPopover}
	>
		{#snippet trigger({ props })}
			{@render Button({ props })}
		{/snippet}
	</Tooltip>
{:else}
	{@render Button({})}
{/if}
