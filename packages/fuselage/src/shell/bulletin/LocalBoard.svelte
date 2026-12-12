<!--
@component
A kanban board over a caller-supplied local row array, sharing the lane, empty-state, card, toolbar and expanded-lane dialog chrome of `Board`.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { Toolbar, UiContext, Value } from '@norbital-ai/ui';

	import type { BadgeVariant } from '@norbital-ai/ui';
	import type { ThreadSummary } from '../../protocol/bulletin.ts';
	export type Card = ThreadSummary & {
		kindLabel: string;
		statusLabel: string;
		variant: NonNullable<BadgeVariant>;
		lane: string;
		updated: string;
	};

	/** A field searched, filtered and sorted by `LocalBoard`: its name, or `{ field, label }`. */
	export type LocalField = (keyof Card & string) | { field: keyof Card & string; label: string };

	/** One lane column in a `LocalBoard`. */
	export type LocalLane = {
		/** The field value matched against `by` to place a row in this lane. */
		readonly value: Value;
		/** The lane heading shown in the header and expanded-lane dialog. */
		readonly label: string;
		/** Optional Tailwind background class for the status dot beside `label`. */
		readonly dot?: string | null;
	};

	/** Props for `LocalBoard`. */
	export type LocalBoardProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The local rows shown as cards across lanes. */
		of: readonly Card[];
		/** The row property that assigns a card to its lane. */
		by: keyof Card & string;
		/** The lanes in display order. */
		lanes: readonly LocalLane[];
		/** Card content snippet. */
		card: Snippet<[{ row: Card; lane: LocalLane }]>;
		/** The fields the toolbar searches, filters and sorts on. */
		fields: readonly LocalField[];
		/** Lanes per row; unset is a horizontal scrolling reel. */
		columns?: number;
		/** Toolbar configuration (`ViewToolbar`). */
		toolbar?: Toolbar<Card>;
		/** URL prefix for filter/sort state. */
		key: string;
		/** Opening a card; omitted renders non-interactive cards. */
		on_open?: (row: Card) => void;
		/** Per-row gate for interactivity when `on_open` is given. */
		can_open?: (row: Card) => boolean;
	};
</script>

<script lang="ts">
	import {
		Button,
		Combobox,
		CustomView,
		Dialog,
		EmptyState,
		format_value,
		Icon,
		ToolbarSearch
	} from '@norbital-ai/ui';
	import { create_lane_pager } from '@norbital-ai/ui/behaviors';
	import LocalBoardLane from './LocalBoardLane.svelte';

	let {
		ctx,
		of,
		by,
		lanes,
		card,
		fields,
		columns,
		toolbar = {},
		key,
		on_open,
		can_open
	}: LocalBoardProps = $props();

	const boardMsg = (
		keyName: string,
		fallback: string,
		vars: { readonly [name: string]: string | number } = {}
	): string => {
		const full = `ui.${keyName}`;
		const translated = ctx.ui.fuselage?.t(full, vars);
		if (translated !== undefined && translated !== full) return translated;
		return fallback.replace(/\{(\w+)\}/g, (match, name: string) =>
			vars[name] === undefined ? match : String(vars[name])
		);
	};

	const names = $derived(fields.map((f) => (typeof f === 'string' ? f : f.field)));
	const pager = create_lane_pager(() => lanes.map((lane) => JSON.stringify(lane.value)));
	const dotOf = (lane: LocalLane) => lane.dot ?? null;
	const interactive = (row: Card) =>
		on_open !== undefined && (can_open === undefined || can_open(row));
	const openCard = (row: Card) => {
		if (expanded !== null) expanded = null;
		on_open?.(row);
	};

	let expanded = $state<string | null>(null);
	let laneSearch = $state('');
	let laneDialog = $state<HTMLDivElement | null>(null);
	let opener: HTMLElement | null = null;
	const expandedLane = $derived(lanes.find((lane) => JSON.stringify(lane.value) === expanded));
	const filterLaneRows = (
		rows: readonly Card[],
		laneValue: Value,
		query: string
	): readonly Card[] => {
		const inLane = rows.filter((row) => row[by] === laneValue);
		const term = query.trim().toLowerCase();
		if (term === '') return inLane;
		return inLane.filter((row) =>
			names.some((field) => format_value(row[field]).toLowerCase().includes(term))
		);
	};
</script>

{#snippet boardBody(shown: readonly Card[])}
	{#if lanes.length === 0}
		<EmptyState variant="card" title={boardMsg('view.empty', 'Nothing here yet')} />
	{:else}
		<div
			{@attach pager.attach}
			data-lane-reel={pager.paged || undefined}
			class={pager.paged
				? 'h-full min-h-0 flex-1 gap-3 pb-2'
				: columns === undefined
				? 'flex h-full min-h-0 flex-1 snap-x gap-3 overflow-x-auto pb-2'
				: 'grid h-full min-h-0 flex-1 auto-rows-fr gap-3 overflow-auto pr-1 pb-2'}
			style={pager.paged || columns === undefined
				? undefined
				: `grid-template-columns: repeat(${columns}, minmax(min(100%, 19rem), 1fr))`}
		>
			{#each lanes as lane (JSON.stringify(lane.value))}
				{@const laneKey = JSON.stringify(lane.value)}
				{@const dot = dotOf(lane)}
				{@const cards = shown.filter((row) => row[by] === lane.value)}
				<section
					aria-label={lane.label}
					class={[
						'group/lane flex min-h-0 flex-col gap-2 rounded-control border border-border-lane bg-surface-lane p-[10px] transition-colors motion-reduce:transition-none',
						pager.paged ? 'rounded-overlay pt-0' : columns === undefined ? 'w-72 shrink-0 snap-start' : 'min-w-0'
					]}
					data-lane={laneKey}
					inert={pager.paged && pager.active !== laneKey}
				>
					<header
						class="flex min-h-6 items-center justify-between gap-2 px-[13px] text-[13px] font-medium"
					>
						<span class="flex min-w-0 items-center gap-1.5">
							{#if dot}<span class={['size-2 shrink-0 rounded-full', dot]} aria-hidden="true"
								></span>{/if}
							{#if pager.paged && lanes.length > 1}
								<Combobox
									variant="ghost"
									class="min-w-0 px-1 text-sm font-medium"
									aria-label={lane.label}
									value={laneKey}
									options={lanes.map((item) => ({
										value: JSON.stringify(item.value),
										label: item.label,
										suffix: String(shown.filter((row) => row[by] === item.value).length)
									}))}
									searchable={false}
									readonly={false}
									on_change={(next) => { if (next !== null) pager.choose(next); }}
								/>
							{:else}
								<span class="truncate">{lane.label}</span>
								<span class="text-muted-foreground shrink-0 text-xs tabular-nums" data-lane-count>
									{cards.length}
								</span>
							{/if}
						</span>
						<span class="flex shrink-0 items-center gap-1.5">
							<Button
								size="icon"
								variant="ghost"
								class="size-6 opacity-0 transition-opacity group-hover/lane:opacity-100 group-focus-within/lane:opacity-100 focus-visible:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100"
								hint={boardMsg('board.expand', 'Expand {lane}', { lane: lane.label })}
								aria-label={boardMsg('board.expand', 'Expand {lane}', { lane: lane.label })}
								aria-haspopup="dialog"
								onclick={(e) => {
									opener = e.currentTarget;
									laneSearch = '';
									expanded = laneKey;
								}}
								data-lane-expand={laneKey}
							>
								<Icon name="lucide:maximize-2" class="size-3.5" />
							</Button>
						</span>
					</header>
					<div
						role="list"
						class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto [overflow-anchor:none]"
						data-lane-scroll
					>
						<LocalBoardLane {ctx} {lane} {cards} {card} {interactive} on_open={openCard} />
					</div>
				</section>
			{/each}
		</div>
	{/if}

	<Dialog.Root
		open={expandedLane !== undefined}
		on_open_change={(open) => {
			if (!open) expanded = null;
		}}
	>
		<Dialog.Content
			bind:ref={laneDialog}
			class="flex h-[min(90dvh,56rem)] max-w-[min(72rem,calc(100vw-2rem))] flex-col gap-0 overflow-hidden bg-background p-0 outline-none [--dialog-pad:0px]"
			on_open_auto_focus={(e) => {
				e.preventDefault();
				laneDialog?.focus({ preventScroll: true });
			}}
			on_close_auto_focus={(e) => {
				e.preventDefault();
				opener?.focus();
			}}
			data-lane-dialog={expanded}
		>
			{#if expandedLane !== undefined}
				{@const dot = dotOf(expandedLane)}
				{@const expandedRows = filterLaneRows(shown, expandedLane.value, laneSearch)}
				<div class="flex min-h-0 flex-1 flex-col bg-surface-lane">
					<Dialog.Header class="flex-row items-center gap-3 border-b px-4 py-2 pr-12">
						<Dialog.Title class="flex min-w-0 items-center gap-1.5">
							{#if dot}<span class={['size-2 shrink-0 rounded-full', dot]} aria-hidden="true"
								></span>{/if}
							<span class="truncate">{expandedLane.label}</span>
							<span class="text-muted-foreground text-sm tabular-nums">{expandedRows.length}</span>
						</Dialog.Title>
						<div class="flex shrink-0 items-center gap-1" data-lane-toolbar>
							<ToolbarSearch bind:value={laneSearch} label={boardMsg('table.search', 'Search')} />
						</div>
					</Dialog.Header>
					<div class="min-h-0 flex-1 overflow-y-auto p-4 [overflow-anchor:none]" data-lane-scroll>
						<div
							role="list"
							class="grid grid-cols-[repeat(auto-fill,minmax(min(16rem,100%),1fr))] content-start gap-3"
							data-lane-grid
						>
							<LocalBoardLane
								{ctx}
								lane={expandedLane}
								cards={expandedRows}
								{card}
								grid
								{interactive}
								on_open={openCard}
							/>
						</div>
					</div>
				</div>
			{/if}
		</Dialog.Content>
	</Dialog.Root>
{/snippet}

<!-- mirrors Board.svelte: fills a bounded parent; each lane scrolls inside itself -->
<section class="@container flex h-full min-h-72 min-w-0 flex-1 flex-col gap-2" data-view="board">
	{#if toolbar === false}
		{@render boardBody(of)}
	{:else}
		<CustomView {ctx} {of} {fields} {key} {toolbar} empty={false}>
			{#snippet children(shown)}
				{@render boardBody(shown)}
			{/snippet}
		</CustomView>
	{/if}
</section>
