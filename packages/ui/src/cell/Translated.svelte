<!--
@component
A text shown in the reader's language, with a mark that shows the original when pressed.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import * as Popover from '../primitives/popover/index.js';
	import { ui_text } from '../primitives/utils.js';
	import Glyph from '../primitives/icon/Glyph.svelte';

	let {
		original,
		class: klass = 'truncate',
		children
	}: {
		/** The text as it was written. */
		original: string;
		/** How the translation is cut to its place. */
		class?: string;
		/** The translation. */
		children: Snippet;
	} = $props();
	const t = ui_text();
</script>

<span class="inline-flex max-w-full min-w-0 items-center gap-1 align-middle" data-translated>
	<span class={['min-w-0', klass]}>{@render children()}</span>
	<Popover.Root>
		<Popover.Trigger
			class="text-muted-foreground hover:text-foreground active:bg-accent focus-visible:ring-ring relative grid size-4 shrink-0 place-items-center rounded-sm [--hit-target:0px] outline-none after:absolute after:-inset-2.5 focus-visible:ring-2"
			aria-label={t('showOriginal')}
			title={t('showOriginal')}
			onclick={(e: MouseEvent) => e.stopPropagation()}
		>
			<Glyph name="languages" class="size-3" />
		</Popover.Trigger>
		<Popover.Content
			align="start"
			class="flex max-h-72 w-[min(18rem,calc(100vw-1rem))] flex-col gap-1 overflow-auto p-3 text-sm"
		>
			<span class="text-meta">{t('original')}</span>
			<p class="wrap-anywhere whitespace-pre-wrap" data-original>{original}</p>
		</Popover.Content>
	</Popover.Root>
</span>
