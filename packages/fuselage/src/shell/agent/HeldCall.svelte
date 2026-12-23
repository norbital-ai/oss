<!-- What a held call would do, in the form its kind reads best: rows of an act, notes, an HTTP request, else its input. -->
<script lang="ts">
	import { Badge, Icon, StructuredData, type UiContext } from '@norbital-ai/ui';
	import type { HeldCall } from '../../protocol/schema.ts';
	import type { ActCard } from './act-card.svelte.ts';
	import ActInput from './ActInput.svelte';
	import Chevron from './Chevron.svelte';
	import { memoryNotes, scopeWords } from './confirm.ts';
	import { is_object } from './json.ts';
	import ResultView from './ResultView.svelte';

	let {
		ctx,
		call,
		card,
		busy,
		t
	}: {
		ctx: UiContext;
		call: HeldCall;
		/** An act's rows, as the person has them open. */
		card: ActCard;
		busy: boolean;
		t: (key: string) => string;
	} = $props();
	const request = $derived(call.name === 'http' && is_object(call.input) ? call.input : null);
</script>

{#if call.name === 'act'}
	<ActInput {ctx} input={call.input} {card} {busy} {t} />
{:else if call.name === 'memory'}
	<ul class="divide-y divide-border/60" data-confirm-memory>
		{#each memoryNotes(call.input) as { scope, title, text } (`${scope}:${title}`)}
			<li class="space-y-0.5 px-3 py-2 text-xs">
				<p class="text-muted-foreground">
					{scope === 'workspace'
						? t(
								text === undefined
									? 'Remove from the workspace’s memory'
									: 'Save to the workspace’s memory'
							)
						: t(text === undefined ? 'Remove from your memory' : 'Save to your memory')}
				</p>
				<p class="font-medium text-foreground wrap-anywhere">{title}</p>
				{#if text !== undefined}<p class="whitespace-pre-wrap text-foreground wrap-anywhere">
						{text}
					</p>{/if}
			</li>
		{/each}
	</ul>
{:else if request !== null}
	{@const url = String(request['url'] ?? '')}
	<div class="space-y-1.5 px-3 py-2 text-xs" data-confirm-http>
		<div class="flex min-w-0 items-center gap-2 font-mono">
			<Badge variant="outline" class="shrink-0">{String(request['method'] ?? 'POST')}</Badge>
			<span class="min-w-0 truncate text-foreground" title={url}>{url}</span>
		</div>
		{#if request['body'] !== undefined || request['headers'] !== undefined}
			<details class="text-xs text-muted-foreground">
				<summary
					class="flex cursor-pointer list-none items-center gap-1.5 py-0.5 hover:text-foreground [&::-webkit-details-marker]:hidden"
				>
					<Chevron />
					<span>{t('Request details')}</span>
				</summary>
				<div class="mt-1 max-h-48 min-w-0 overflow-auto">
					<StructuredData {ctx} value={call.input} name={t('HTTP Request')} frame={false} />
				</div>
			</details>
		{/if}
	</div>
{:else}
	<div class="grid gap-1.5 px-3 py-2 text-xs">
		<div class="flex items-center gap-1.5 text-muted-foreground">
			<Icon name="lucide:zap" class="size-3.5 shrink-0" />
			<span class="font-medium text-foreground">{scopeWords(call.scope, t) || call.name}</span>
			<span class="font-mono text-tiny opacity-70">{call.name}</span>
		</div>
		<ResultView value={call.input} {t} />
	</div>
{/if}
