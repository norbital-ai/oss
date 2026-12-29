<!-- What a held call would do, in the form its kind reads best: rows of an act, notes, a request through a connection, a change of a signed-in site, else its input. -->
<script lang="ts">
	import { Badge, Icon, record_labels, StructuredData, type UiContext } from '@norbital-ai/ui';
	import type { HeldCall } from '../../protocol/schema.ts';
	import type { ActCard } from './act-card.svelte.ts';
	import ActInput from './ActInput.svelte';
	import Chevron from './Chevron.svelte';
	import { memoryNotes, scopeWords } from './confirm.ts';
	import { object_of, text_of } from './json.ts';
	import type { Json } from '../../decl/values.ts';
	import ResultView from './ResultView.svelte';
	import { requestOf, siteChange } from './steps.ts';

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
	/** What the request's one line says, or nobody need read. */
	const SHOWN: ReadonlySet<string> = new Set(['tool', 'method', 'path', 'op', 'table', 'output']);
	const request = $derived(call.name === 'request' ? object_of(call.input) : null);
	const change = $derived(call.name === 'signed_in' ? siteChange(object_of(call.input)) : null);
	const labels = $derived.by(() => {
		const { fuselage, kinds } = ctx.ui;
		return fuselage === undefined
			? null
			: record_labels(
					() => fuselage,
					() => kinds.catalog
				);
	});
</script>

{#snippet more(title: string, value: Json)}
	<details class="text-xs text-muted-foreground">
		<summary
			class="flex cursor-pointer list-none items-center gap-1.5 py-0.5 hover:text-foreground [&::-webkit-details-marker]:hidden"
		>
			<Chevron />
			<span>{title}</span>
		</summary>
		<div class="mt-1 max-h-48 min-w-0 overflow-auto">
			<StructuredData {ctx} {value} name={title} frame={false} />
		</div>
	</details>
{/snippet}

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
	{@const { tool, method, target } = requestOf(request)}
	{@const op = object_of(request['op'])}
	<div class="space-y-1.5 px-3 py-2 text-xs" data-confirm-request>
		{#if labels !== null}
			<p class="font-medium text-foreground wrap-anywhere">
				{labels('sys_integration', text_of(request['to']))}
			</p>
		{/if}
		<div class="flex min-w-0 items-center gap-2 font-mono">
			<Badge variant="outline" class={tool === '' ? 'shrink-0' : 'min-w-0'}>{tool || method}</Badge>
			<span class="min-w-0 truncate text-foreground" title={target}>{target}</span>
		</div>
		{#if Object.keys(op).some((part) => !SHOWN.has(part))}
			{@render more(t('Request details'), op)}
		{/if}
	</div>
{:else if change !== null}
	<div class="space-y-1.5 px-3 py-2 text-xs" data-confirm-site>
		<div class="flex min-w-0 items-center gap-1.5 text-muted-foreground">
			<Icon name="lucide:globe" class="size-3.5 shrink-0" />
			<span class="min-w-0 font-mono wrap-anywhere">{change.site}</span>
		</div>
		<p class="font-medium text-foreground wrap-anywhere">{change.what}</p>
		{@render more(t('Steps'), change.steps)}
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
