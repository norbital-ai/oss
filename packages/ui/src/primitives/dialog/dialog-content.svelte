<script lang="ts">
	import { reset_inset } from '../../layout/inset.svelte.js';
	import Icon from '../icon/iconify.svelte';
	import { ui_text, cn } from '../utils.js';
	import type { ComponentProps, Snippet } from 'svelte';
	import { watchKeyboard } from '../sheet/keyboard.js';
	import Close from './dialog-close.svelte';
	import Overlay from './dialog-overlay.svelte';
	import Portal from './dialog-portal.svelte';
	import PrimitiveContent from './dialog-primitive-content.svelte';

	const t = ui_text();
	let {
		ref = $bindable(null),
		class: className,
		style,
		overlay_class,
		children,
		...restProps
	}: Omit<ComponentProps<typeof PrimitiveContent>, 'children'> & {
		/** Dialog body content. */
		children: Snippet;
		/** Extra classes on the backdrop overlay. */
		overlay_class?: string;
	} = $props();
	reset_inset(true);
	watchKeyboard();
	const mergedStyle = $derived(
		typeof style === 'string' && style.trim() !== ''
			? `--sheet-height: auto; ${style}`
			: '--sheet-height: auto'
	);
</script>

<Portal>
	<!-- repository-health:allow UI25 -- pass-through of the caller's `overlay_class` prop; its tokens are literal at the call site -->
	<Overlay class={overlay_class} />
	<PrimitiveContent
		bind:ref
		data-slot="dialog-content"
		data-mobile-bottom-sheet="true"
		style={mergedStyle}
		class={cn(
			// repository-health:allow UI19 -- modal dialog owns viewport-centred placement and center-origin scale motion
			// repository-health:allow UI6 -- consumers restyle rhythm through `class` (`gap-0 p-0`) on the content box itself
			// repository-health:allow UI27 -- `gap-4` is the overridable default rhythm of direct children
			'fixed top-[50%] left-[50%] z-50 grid max-h-[calc(100dvh-2rem)] w-full max-w-lg overflow-y-auto overscroll-contain data-[mobile-bottom-sheet=false]:w-[calc(100vw-2rem)] data-[mobile-bottom-sheet=false]:rounded-overlay origin-center translate-x-[-50%] translate-y-[-50%] gap-4 border bg-popover p-6 shadow-deep animation-duration-200 ease-spring motion-reduce:animate-none data-[state=closed]:pointer-events-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=closed]:fill-mode-forwards data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 sm:rounded-overlay',
			className
		)}
		{...restProps}
	>
		{@render children?.()}
		<Close
			class={cn(
				// repository-health:allow UI19 -- direct child so consumers can hide it with `[&>button]:hidden`
				'absolute top-3 right-3 grid size-8 place-items-center rounded-control text-muted-foreground hover:bg-accent active:bg-accent pointer-coarse:top-2 pointer-coarse:right-2 pointer-coarse:size-11 pointer-coarse:rounded-overlay transition-opacity hover:opacity-100 focus:ring-2 focus:ring-ring focus:outline-none focus:ring-inset disabled:pointer-events-none'
			)}
		>
			<Icon icon="lucide:x" class="size-4" />
			<span class="sr-only">{t('close')}</span>
		</Close>
	</PrimitiveContent>
</Portal>
