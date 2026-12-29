<!--
	@component How a connection stands, as one mark: a dot and its words in the colour of its tone. With `children` it is a
	button that opens them.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { Popover } from '@norbital-ai/ui';
	import type { ConnectionTone } from './connection-fsm.kernel.ts';

	let {
		tone,
		label,
		hint,
		align = 'start',
		on_open,
		children,
		...rest
	}: {
		tone: ConnectionTone;
		label: string;
		/** What it opens, for a screen reader. */
		hint?: string;
		align?: 'start' | 'end';
		on_open?: () => void;
		children?: Snippet | undefined;
		[data: `data-${string}`]: string | undefined;
	} = $props();

	const TONE: {
		readonly [tone in ConnectionTone]: { readonly badge: string; readonly dot: string };
	} = {
		neutral: {
			badge: 'border-tone-neutral-border bg-tone-neutral-bg text-tone-neutral-text',
			dot: 'bg-muted-foreground/60'
		},
		info: {
			badge: 'border-tone-info-border bg-tone-info-bg text-tone-info-text',
			dot: 'bg-info animate-pulse'
		},
		success: {
			badge: 'border-tone-success-border bg-tone-success-bg text-tone-success-text',
			dot: 'bg-success'
		},
		warning: {
			badge: 'border-tone-warning-border bg-tone-warning-bg text-tone-warning-text',
			dot: 'bg-warning'
		},
		destructive: {
			badge: 'border-tone-destructive-border bg-tone-destructive-bg text-tone-destructive-text',
			dot: 'bg-destructive'
		}
	};
	const SHAPE =
		'inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-badge border px-2 py-0.5 text-xs font-medium';
</script>

{#snippet words()}
	<span class="size-1.5 shrink-0 rounded-full {TONE[tone].dot}" aria-hidden="true"></span>
	<span class="truncate">{label}</span>
{/snippet}

{#if children === undefined}
	<span class="{SHAPE} {TONE[tone].badge}" role="status" {...rest}>{@render words()}</span>
{:else}
	<Popover.Root
		on_open_change={(opened) => {
			if (opened) on_open?.();
		}}
	>
		<!-- a badge keeps its box on a touch screen; its 36px reaches out around it, as a checkbox's does -->
		<Popover.Trigger
			class="{SHAPE} relative cursor-pointer outline-hidden [--hit-target:0px] before:absolute before:inset-x-0 before:top-1/2 before:h-9 before:-translate-y-1/2 focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:before:content-[''] {TONE[
				tone
			].badge}"
			aria-label={hint === undefined ? label : `${label} · ${hint}`}
			{...rest}
		>
			{@render words()}
		</Popover.Trigger>
		<Popover.Content
			{align}
			class="w-72 max-w-[calc(100vw-2rem)] p-3"
			data-connection-health-details
		>
			{@render children()}
		</Popover.Content>
	</Popover.Root>
{/if}
