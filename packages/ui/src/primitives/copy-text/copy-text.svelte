<!--
@component
A selectable value. Touch users can tap plain text to copy. Links and other controls keep their own action.
-->
<script lang="ts">
	import Icon from '../icon/iconify.svelte';
	import type { Snippet } from 'svelte';
	import { create_clipboard } from '../../behaviors/index.js';
	import { cn, coarsePointer, noHover, ui_text } from '../utils.js';

	let {
		text,
		id,
		class: className,
		clamp = false,
		tap_to_copy,
		children
	}: {
		/** The plain value copied (and shown, without `children`). */
		text: string;
		id?: string;
		class?: string;
		/** A one-line value's read form: at most three lines, the whole text as its title; copying still takes all of it. */
		clamp?: boolean;
		/** A richer rendering of the same value (a link, a badge); `text` is still what is copied. */
		children?: Snippet;
		/** Opt in only for snippets without links, buttons or other controls. Plain text defaults to true. */
		tap_to_copy?: boolean;
	} = $props();
	const t = ui_text();
	const clipboard = create_clipboard({ text: () => text });
	const tap = $derived(
		text !== '' && (tap_to_copy ?? !children) && (coarsePointer.current || noHover.current)
	);

	function copy(event: MouseEvent) {
		event.stopPropagation();
		if (event.detail && window.getSelection?.()?.isCollapsed === false) return;
		void clipboard.copy();
	}
</script>

{#snippet value()}
	<span
		class={['min-w-0 break-words whitespace-pre-wrap select-text', clamp && 'line-clamp-3']}
		title={clamp && text.length > 80 ? text : undefined}
		>{#if children}{@render children()}{:else}{text}{/if}</span
	>
{/snippet}

<span
	{id}
	data-readonly
	class={cn(
		'group/copy relative inline-flex max-w-full min-w-0 items-start gap-1 text-sm text-foreground',
		className
	)}
>
	{#if tap}
		<button
			type="button"
			data-copy-value
			aria-label={t('copy') + ' ' + text}
			class="relative isolate flex max-w-full min-w-0 items-center rounded-inset text-start select-text [--hit-target:0px] before:absolute before:start-0 before:top-1/2 before:-z-10 before:h-9 before:w-full before:min-w-9 before:-translate-y-1/2 focus-visible:outline-2 focus-visible:outline-ring active:bg-surface-track"
			onclick={copy}
		>
			{@render value()}
			{#if clipboard.copied}
				<span
					aria-hidden="true"
					class="absolute end-0 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded-full bg-success text-success-foreground"
				>
					<Icon icon="lucide:check" class="size-3.5" />
				</span>
			{/if}
		</button>
	{:else}
		{@render value()}
	{/if}
	{#if text !== '' && !tap}
		<button
			type="button"
			onclick={copy}
			aria-label={t('copy')}
			title={t('copy')}
			class="relative inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-inset text-muted-foreground opacity-0 transition-opacity [--hit-target:0px] group-hover/copy:opacity-100 before:absolute before:-inset-2.5 hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [@media(hover:none)]:opacity-100"
		>
			<Icon icon={clipboard.copied ? 'lucide:check' : 'lucide:copy'} class="size-3.5" />
		</button>
	{/if}
	{#if text !== ''}
		<span class="sr-only" aria-live="polite">{clipboard.copied ? t('copied') : ''}</span>
	{/if}
</span>
