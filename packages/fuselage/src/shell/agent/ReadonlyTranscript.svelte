<!--
@component
Stateless read-only conversation transcript viewer: renders `AgentRow[]` turn-by-turn (user messages,
tool/reasoning work blocks, ambient asides, assistant Markdown replies, system notes) without
requiring mutable `Chat` or `SidePanel` controllers. Shared by read-only session inspection surfaces
such as `/workspace/connection/envoys/<id>/sessions/<conv-id>`.
-->
<script lang="ts">
	import {
		Badge,
		Button,
		EmptyState,
		Icon,
		Spinner,
		StructuredData,
		type UiContext
	} from '@norbital-ai/ui';
	import { Scroll } from '@norbital-ai/ui/layout';
	import { SvelteSet } from 'svelte/reactivity';
	import type { AgentRow } from '../../protocol/wire.ts';
	import Aside from './Aside.svelte';
	import Attachments from './Attachments.svelte';
	import ReplyText from './ReplyText.svelte';
	import Steps from './Steps.svelte';
	import SystemNote from './SystemNote.svelte';
	import { replying_to, transcript_items } from './transcript-items.ts';
	import { modelDividers } from './view.ts';

	let {
		ctx,
		rows,
		file_href = (id: string) => `#file-${id}`,
		loading = false,
		error = null,
		has_earlier = false,
		loading_earlier = false,
		on_load_earlier,
		t
	}: {
		ctx: UiContext;
		rows: readonly AgentRow[];
		file_href?: (id: string) => string;
		loading?: boolean;
		error?: string | null;
		has_earlier?: boolean;
		loading_earlier?: boolean;
		on_load_earlier?: () => void;
		t: (key: string) => string;
	} = $props();

	const expanded = new SvelteSet<string>();
	const items = $derived(transcript_items(rows, new Map()));
	const dividers = $derived(modelDividers(rows));
	const replying = $derived(replying_to(rows));
	const noopMeasure = () => () => {};
</script>

<div class="flex h-full min-h-0 flex-1 flex-col" data-readonly-transcript>
	{#if error !== null}
		<p
			role="alert"
			class="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
		>
			{error}
		</p>
	{:else if loading && rows.length === 0}
		<div class="flex min-h-40 flex-1 items-center justify-center" role="status" aria-busy="true">
			<span class="inline-flex items-center gap-2 text-xs text-muted-foreground">
				<Spinner class="size-3.5" />{t('Loading…')}
			</span>
		</div>
	{:else if items.length === 0}
		<EmptyState
			variant="inset"
			icon="inbox"
			title={t('No messages yet')}
			hint={t('Messages and replies in this session appear here.')}
		/>
	{:else}
		<Scroll name={t('Conversation transcript')} size="fill" layout="stack" gap="none">
			<ol class="flex flex-col gap-4 py-2 text-sm leading-6">
				{#if has_earlier && on_load_earlier !== undefined}
					<li class="flex justify-center">
						<Button variant="ghost" disabled={loading_earlier} onclick={on_load_earlier}>
							{loading_earlier ? t('Loading…') : t('Earlier messages')}
						</Button>
					</li>
				{/if}
				{#each items as item (item.key)}
					{#if item.kind === 'aside'}
						<Aside
							rows={item.rows}
							decision={item.decision}
							opened={expanded}
							{file_href}
							measure={noopMeasure}
							{t}
						/>
					{:else if item.kind === 'work'}
						<li
							class="rounded-md border border-border/70 bg-muted/20 px-3 py-2 text-xs"
							data-role="work"
						>
							<details>
								<summary
									class="flex cursor-pointer items-center gap-2 font-medium text-muted-foreground"
								>
									<Icon name="lucide:wrench" class="size-3.5 shrink-0" />
									<span>
										{t('{count} tool steps').replace('{count}', String(item.steps.length))}
									</span>
								</summary>
								<div class="mt-2 border-t border-border/60 pt-2">
									<Steps {ctx} steps={item.steps} {t} {file_href} opened={expanded} />
								</div>
							</details>
						</li>
					{:else if item.kind === 'message'}
						{@const { row } = item}
						{#if row.role === 'user'}
							<li
								class="ml-auto flex max-w-[85%] flex-col gap-1 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5"
								data-role="user"
							>
								{#if row.author}
									<span class="text-xs font-medium text-muted-foreground">{row.author}</span>
								{/if}
								{#if row.text}
									<p class="whitespace-pre-wrap break-words text-foreground">{row.text}</p>
								{/if}
								{#if row.files?.length}
									<Attachments files={row.files} {file_href} {t} />
								{/if}
							</li>
						{:else if row.call !== undefined}
							<li class="rounded-md border border-border/70 bg-background p-3" data-role="call">
								<p class="text-sm font-medium">{row.call.name}</p>
								<StructuredData {ctx} value={row.call.input} name={t('Input')} />
							</li>
						{:else if row.role === 'assistant' && row.text}
							{@const model = dividers.get(row.id)}
							{@const answers = replying.get(row.id)}
							<li class="flex flex-col gap-1" data-role="assistant">
								{#if model !== undefined}
									<p class="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
										<span class="h-px flex-1 bg-border"></span>
										<Icon name="lucide:cpu" class="size-3.5 shrink-0" />
										<span>{model}</span>
										<span class="h-px flex-1 bg-border"></span>
									</p>
								{/if}
								{#if answers !== undefined}
									<p class="truncate text-xs text-muted-foreground">
										{t('Replying to')}: {answers}
									</p>
								{/if}
								<ReplyText text={row.text} writing={row.state === 'streaming'} />
								{#if row.tag === 'cut'}
									<Badge variant="outline" class="w-fit gap-1 font-normal">
										<Icon name="lucide:circle-pause" class="size-3 shrink-0" />{t('Interrupted')}
									</Badge>
								{/if}
								{#if row.detail}
									<p class="text-xs text-muted-foreground wrap-anywhere">{row.detail}</p>
								{/if}
								{#each (row.receipts ?? []).filter((r) => r.outcome === 'pending_approval') as r, i (i)}
									<p class="flex items-center gap-1.5 font-mono text-micro text-muted-foreground">
										<span class="size-1.5 shrink-0 rounded-full bg-brand"></span>
										<span>{t('Awaiting approval')}: {r.callable}</span>
									</p>
								{/each}
							</li>
						{:else if row.role === 'system'}
							<li data-role="note" data-tag={row.tag}><SystemNote {row} {t} /></li>
						{/if}
					{/if}
				{/each}
			</ol>
		</Scroll>
	{/if}
</div>
