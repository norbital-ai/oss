<!--
@component
The sheet the open card is read and worked in: its kind and status in the header, its composer and actions pinned below.
-->
<script lang="ts">
	import { Badge, Sheet } from '@norbital-ai/ui';
	import { Cluster } from '@norbital-ai/ui/layout';
	import type { Snippet } from 'svelte';
	import type { Opened } from './cards.svelte.ts';
	import type { Mark } from './labels.ts';
	import Waiting from './Waiting.svelte';

	let {
		sheet,
		memory,
		title,
		marks,
		actions: beside,
		footer,
		children,
		onClose,
		t
	}: {
		/** Its card's parts below are shown once this is `ready`. */
		sheet: Opened<unknown>;
		/** What its width is remembered under. */
		memory: string;
		title: string;
		marks: readonly Mark[];
		actions?: Snippet;
		footer: Snippet;
		children: Snippet;
		onClose: () => void;
		t: (key: string) => string;
	} = $props();
</script>

<Sheet
	open={sheet.status !== 'closed'}
	on_open_change={(next) => {
		if (!next && sheet.status !== 'closed') onClose();
	}}
	side="right"
	{memory}
	{title}
	footer={sheet.status === 'ready' ? footer : undefined}
>
	{#snippet header()}
		{#if sheet.status === 'ready'}
			<Cluster gap="xs">
				{#each marks as mark (mark)}
					<Badge variant={mark.variant}>{t(mark.label)}</Badge>
				{/each}
			</Cluster>
		{/if}
	{/snippet}
	{#snippet actions()}
		{#if sheet.status === 'ready'}{@render beside?.()}{/if}
	{/snippet}
	{#if sheet.status === 'ready'}
		{@render children()}
	{:else if sheet.status !== 'closed'}
		<Waiting of={sheet} {t} />
	{/if}
</Sheet>
