<!--
	A line of the transcript's own. A checkpoint runs across it: what came before is summarized (and dimmed), and it opens
	to the summary the agent continues from. Any other note folds to its first line.
-->
<script lang="ts">
	import { Icon, ReadonlyMarkdown } from '@norbital-ai/ui';
	import type { AgentRow } from '../../protocol/wire.ts';
	import { checkpointSections } from './view.ts';

	let { row, t }: { row: AgentRow; t: (key: string) => string } = $props();
	const text = $derived(row.text ?? '');
	const ORIGIN = {
		manual: 'you asked for it',
		requested: 'the assistant asked for it',
		automatic: 'the context was full'
	} as const;
</script>

{#if row.tag === 'compact'}
	<details>
		<summary
			class="flex cursor-pointer list-none items-center gap-2.5 text-xs text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden"
			data-compaction={row.compact?.origin}
		>
			<span class="h-px flex-1 bg-border"></span>
			<span
				class="inline-flex items-center gap-1.5 rounded-full border border-border bg-popover px-2.5 py-0.5 font-mono text-[11px]"
			>
				<Icon name="lucide:shrink" class="size-3 shrink-0" />
				<span>{t('Context compacted')}</span>
				{#if row.compact !== undefined}<span class="opacity-70">
						· {t(ORIGIN[row.compact.origin])}
					</span>{/if}
			</span>
			<span class="h-px flex-1 bg-border"></span>
		</summary>
		<div class="mt-2 rounded-xl border border-border bg-popover p-3.5 text-sm">
			<ReadonlyMarkdown value={checkpointSections(text)} />
		</div>
	</details>
{:else}
	<details
		class="rounded-xl border border-border bg-popover px-3 py-2 text-xs text-muted-foreground"
	>
		<summary class="cursor-pointer">{text.split('\n')[0]}</summary>
		<div class="mt-2"><ReadonlyMarkdown value={text} /></div>
	</details>
{/if}
