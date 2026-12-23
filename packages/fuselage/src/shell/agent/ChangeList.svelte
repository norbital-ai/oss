<!-- What a conversation changed in the workspace: each write it made, and the ones still waiting for approval. -->
<script lang="ts">
	import { Icon } from '@norbital-ai/ui';
	import type { AgentRow } from '../../protocol/wire.ts';
	import { callableWords } from './steps.ts';

	let {
		receipts,
		icon,
		class: className = 'gap-1.5',
		t
	}: {
		receipts: NonNullable<AgentRow['receipts']>;
		/** A committed write's glyph. */
		icon: string;
		class?: string;
		t: (key: string) => string;
	} = $props();
</script>

<ul class="grid {className}">
	{#each receipts as { callable, outcome }, i (i)}
		<li class="flex min-w-0 items-center gap-2" data-change={outcome}>
			<Icon
				name={outcome === 'committed' ? icon : 'lucide:clock'}
				class="size-3.5 shrink-0 text-muted-foreground"
			/>
			<span class="min-w-0 flex-1 truncate">{callableWords(callable, t)}</span>
			{#if outcome !== 'committed'}<span class="shrink-0 text-muted-foreground">
					{t('Awaiting approval')}
				</span>{/if}
		</li>
	{/each}
</ul>
