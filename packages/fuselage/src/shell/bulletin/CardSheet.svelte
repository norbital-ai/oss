<!--
@component
The sheet the open card is read and worked in: its #number, title and status in the header, its composer and actions
pinned below.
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
		heading,
		number,
		subject,
		route = null,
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
		/** Optional custom heading (e.g. inline-editable title for administrators). */
		heading?: Snippet | undefined;
		number?: number | undefined;
		subject?: string | undefined;
		route?: string | null | undefined;
		marks: readonly Mark[];
		actions?: Snippet | undefined;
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
			<div class="flex min-w-0 flex-col gap-1">
				{#if heading}
					{@render heading()}
				{:else if subject !== undefined}
					<h2
						class="line-clamp-2 min-w-0 text-base leading-snug font-medium break-words text-foreground md:text-heading"
						title={subject}
					>
						{#if number !== undefined}<span
								class="mr-1.5 font-mono text-sm font-medium text-muted-foreground tabular-nums"
								>#{number}</span
							>{/if}<span>{subject}</span>
					</h2>
				{/if}
				<Cluster gap="xs" class="items-center">
					{#each marks as mark (mark)}
						<Badge variant={mark.variant}>{t(mark.label)}</Badge>
					{/each}
					{#if route}
						<code class="truncate font-mono text-micro text-muted-foreground">{route}</code>
					{/if}
				</Cluster>
			</div>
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
