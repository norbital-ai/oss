<!--
@component
The board administrators work from: each card in the lane its status puts it in, under one search, filter and sort, and
a lane opened whole in a dialog with a search of its own. It draws the lanes and cards of `Board`, over rows already
read; the browser skips the cards out of sight.
-->
<script lang="ts">
	import {
		Badge,
		Button,
		Combobox,
		CustomView,
		Dialog,
		Icon,
		ToolbarSearch,
		type UiContext
	} from '@norbital-ai/ui';
	import { create_lane_pager } from '@norbital-ai/ui/behaviors';
	import type { Snippet } from 'svelte';
	import type { ThreadSummary } from '../../protocol/bulletin.ts';
	import { age, KIND, STATUS, type Lane } from './labels.ts';

	let {
		ctx,
		threads,
		trailing,
		onOpen,
		t
	}: {
		ctx: UiContext;
		threads: readonly ThreadSummary[];
		/** The toolbar's controls, after its search. */
		trailing: Snippet;
		onOpen: (id: string) => void;
		t: (key: string) => string;
	} = $props();

	/** A card with its badges' words, which the toolbar searches and sorts on. */
	type Card = ThreadSummary & { readonly kindLabel: string; readonly statusLabel: string };
	type LaneHead = { readonly value: Lane; readonly label: string; readonly dot: string };

	const lanes = $derived<readonly LaneHead[]>([
		{ value: 'open', label: t('Open'), dot: 'bg-muted-foreground/60' },
		{
			value: 'working',
			label: t('Agent working'),
			dot: 'bg-info animate-pulse motion-reduce:animate-none'
		},
		{ value: 'yours', label: t('Needs you'), dot: 'bg-warning' },
		{ value: 'closed', label: t('Closed'), dot: 'bg-muted-foreground/30' }
	]);
	const cards = $derived(
		threads.map((thread): Card => ({
			...thread,
			kindLabel: t(KIND[thread.kind].label),
			statusLabel: t(STATUS[thread.status].label)
		}))
	);
	const inLane = (shown: readonly Card[], lane: Lane) =>
		shown.filter((card) => STATUS[card.status].lane === lane);
	const saying = (shown: readonly Card[], words: string) => {
		const term = words.trim().toLowerCase();
		return shown.filter(({ number, title, kindLabel, statusLabel, last }) =>
			[`#${number}`, title, kindLabel, statusLabel, last ?? ''].some((text) =>
				text.toLowerCase().includes(term)
			)
		);
	};

	/** The kit's own words in the viewer's language, else in English. */
	const word = (
		key: 'board.expand' | 'board.laneEmpty' | 'table.search',
		english: string,
		lane = ''
	): string => {
		const said = ctx.ui.fuselage?.t(`ui.${key}`, { lane });
		return said === undefined || said === `ui.${key}` ? english.replace('{lane}', lane) : said;
	};

	const pager = create_lane_pager(() => lanes.map((lane) => lane.value));
	let expanded = $state.raw<LaneHead | null>(null);
	let search = $state('');
	let dialog = $state<HTMLDivElement | null>(null);
	let opener: HTMLElement | null = null;
</script>

{#snippet dot(lane: LaneHead)}
	<span class={['size-2 shrink-0 rounded-full', lane.dot]} aria-hidden="true"></span>
{/snippet}

{#snippet list(shown: readonly Card[], lane: Lane, grid: boolean)}
	{#each shown as card (card.id)}
		{@const status = STATUS[card.status]}
		<div role="listitem" class={grid ? 'contents' : undefined}>
			<button
				type="button"
				class={[
					'group bg-surface-raised text-card-foreground hover:border-border-control relative flex w-full cursor-pointer flex-col gap-1 overflow-clip rounded-control max-md:rounded-overlay border p-[12px] text-left text-sm transition-colors [contain-intrinsic-height:auto_5rem] [content-visibility:auto] focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none',
					grid && 'min-h-24'
				]}
				data-board-card={card.id}
				data-improvement={card.id}
				onclick={() => {
					expanded = null;
					onOpen(card.id);
				}}
			>
				<span class="flex items-center justify-between gap-2">
					<span class="flex min-w-0 items-center gap-1">
						<span class="font-mono text-micro text-muted-foreground tabular-nums">#{card.number}</span>
						<Badge variant="outline">{card.kindLabel}</Badge>
						{#if lane === 'yours' || lane === 'closed'}
							<Badge variant={status.variant}>{card.statusLabel}</Badge>
						{/if}
					</span>
					{#if card.change_id !== null}
						<span
							class="rounded-badge border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-micro text-foreground tabular-nums"
						>
							!{card.change_id}
						</span>
					{/if}
				</span>
				<span class="line-clamp-2 text-[13px] leading-snug font-medium text-foreground">{card.title}</span>
				{#if card.route !== null}
					<code class="truncate font-mono text-micro text-muted-foreground">{card.route}</code>
				{/if}
				{#if card.last !== null}
					<span class="text-meta line-clamp-2">{card.last}</span>
				{/if}
				<span
					class="flex flex-wrap items-center justify-between gap-1.5 border-t border-border/50 pt-1.5 text-micro text-muted-foreground"
				>
					<span class="inline-flex items-center gap-1 tabular-nums">
						<Icon name="lucide:layers" class="size-3" />
						{card.report_count}
						{t(card.report_count === 1 ? 'report' : 'reports')}
						{#if card.reporters > 1}
							· {card.reporters} {t('people')}
						{/if}
					</span>
					<span>{age(card.updated_at, t)}</span>
				</span>
			</button>
		</div>
	{:else}
		<div
			class={[
				'flex min-h-12 items-start px-[13px] pt-1 text-left',
				grid && 'col-span-full items-center justify-center py-8 text-center'
			]}
			data-lane-empty
		>
			<p class="text-content-tertiary text-xs">{word('board.laneEmpty', 'Nothing here')}</p>
		</div>
	{/each}
{/snippet}

{#snippet column(shown: readonly Card[], lane: LaneHead)}
	{@const within = inLane(shown, lane.value)}
	{@const expand = word('board.expand', 'Expand {lane}', lane.label)}
	<section
		aria-label={lane.label}
		class={[
			'group/lane flex min-h-0 flex-col gap-2 rounded-control border border-border-lane bg-surface-lane p-[10px] max-md:rounded-overlay max-md:pt-0 max-md:gap-1 transition-colors motion-reduce:transition-none',
			pager.paged ? '' : 'min-w-0 snap-start'
		]}
		data-lane={lane.value}
		inert={pager.paged && pager.active !== lane.value}
	>
		<header
			class="flex min-h-6 items-center justify-between gap-2 border border-transparent px-[12px] text-[13px] font-medium"
		>
			<span class="flex min-w-0 items-center gap-1.5">
				{@render dot(lane)}
				{#if pager.paged}
					<Combobox
						variant="ghost"
						class="min-w-0 px-1 text-sm font-medium"
						aria-label={lane.label}
						value={lane.value}
						options={lanes.map(({ value, label }) => ({
							value,
							label,
							suffix: String(inLane(shown, value).length)
						}))}
						searchable={false}
						readonly={false}
						on_change={(next) => {
							if (next !== null) pager.choose(next);
						}}
					/>
				{:else}
					<span class="truncate">{lane.label}</span>
					<span class="text-muted-foreground shrink-0 text-xs tabular-nums" data-lane-count>
						{within.length}
					</span>
				{/if}
			</span>
			<Button
				size="icon"
				variant="ghost"
				class="size-6 opacity-0 transition-opacity group-hover/lane:opacity-100 group-focus-within/lane:opacity-100 focus-visible:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100"
				hint={expand}
				aria-label={expand}
				aria-haspopup="dialog"
				onclick={(event) => {
					opener = event.currentTarget;
					search = '';
					expanded = lane;
				}}
				data-lane-expand={lane.value}
			>
				<Icon name="lucide:maximize-2" class="size-3.5" />
			</Button>
		</header>
		<div role="list" class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto" data-lane-scroll>
			{@render list(within, lane.value, false)}
		</div>
	</section>
{/snippet}

{#snippet whole(shown: readonly Card[], lane: LaneHead)}
	<div class="flex min-h-0 flex-1 flex-col bg-surface-lane">
		<Dialog.Header class="flex-row items-center gap-3 border-b px-4 py-2 pr-12">
			<Dialog.Title class="flex min-w-0 items-center gap-1.5">
				{@render dot(lane)}
				<span class="truncate">{lane.label}</span>
				<span class="text-muted-foreground text-sm tabular-nums">{shown.length}</span>
			</Dialog.Title>
			<div class="flex shrink-0 items-center gap-1" data-lane-toolbar>
				<ToolbarSearch bind:value={search} label={word('table.search', 'Search')} />
			</div>
		</Dialog.Header>
		<div class="min-h-0 flex-1 overflow-y-auto p-4" data-lane-scroll>
			<div
				role="list"
				class="grid grid-cols-[repeat(auto-fill,minmax(min(16rem,100%),1fr))] content-start gap-3"
				data-lane-grid
			>
				{@render list(shown, lane.value, true)}
			</div>
		</div>
	</div>
{/snippet}

<section class="@container flex h-full min-h-0 min-w-0 flex-1 flex-col gap-2" data-view="board">
	<CustomView
		{ctx}
		of={cards}
		fields={[
			{ field: 'title', label: t('Subject') },
			{ field: 'kindLabel', label: t('Source') },
			{ field: 'statusLabel', label: t('Status') },
			{ field: 'last', label: t('Latest') }
		]}
		key="workspace-improvements"
		toolbar={{
			title: t('Bulletin'),
			description: t('Handle requests yourself or assign them to Norbius.'),
			trailing
		}}
		empty={false}
	>
		{#snippet children(shown)}
			<div
				{@attach pager.attach}
				data-lane-reel={pager.paged || undefined}
				class={[
					'h-full min-h-0 flex-1 gap-3 pb-2',
					!pager.paged && 'grid auto-rows-fr snap-x overflow-auto'
				]}
				style:grid-template-columns={pager.grid(lanes.length)}
			>
				{#each lanes as lane (lane.value)}
					{@render column(shown, lane)}
				{/each}
			</div>
			<Dialog.Root
				bind:open={
					() => expanded !== null,
					(open) => {
						if (!open) expanded = null;
					}
				}
			>
				<Dialog.Content
					bind:ref={dialog}
					class="flex h-[min(90dvh,56rem)] max-w-[min(72rem,calc(100vw-2rem))] flex-col gap-0 overflow-hidden bg-background p-0 outline-none [--dialog-pad:0px]"
					on_open_auto_focus={(event) => {
						event.preventDefault();
						dialog?.focus({ preventScroll: true });
					}}
					on_close_auto_focus={(event) => {
						event.preventDefault();
						opener?.focus();
					}}
					data-lane-dialog={expanded?.value}
				>
					{#if expanded !== null}
						{@render whole(saying(inLane(shown, expanded.value), search), expanded)}
					{/if}
				</Dialog.Content>
			</Dialog.Root>
		{/snippet}
	</CustomView>
</section>
