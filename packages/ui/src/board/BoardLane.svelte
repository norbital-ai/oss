<script lang="ts" module>
	import type { Json, ReadError, UiContext } from '../client/contract.js';
	import type { ModelKey, RowOf, Values } from '../model/types.js';
	import type { BoardProps } from './Board.svelte';
	import type { LocalDraft } from '../form/local-drafts.kernel.js';

	/** Props of one kanban lane: its query scope, card shape, selection callbacks and optional expanded grid layout. */
	export type BoardLaneProps<C extends ModelKey> = Pick<BoardProps<C>, 'ctx' | 'of' | 'card'> & {
		/** The lane's label, naming its cards to assistive technology. */
		lane: string;
		/** The lane's condition: the board's filter and this lane's value. */
		where: Json | undefined;
		/** The cards' order within the lane. */
		order_by: Json | undefined;
		/** The board's search text. */
		search?: string;
		/** Cards loaded per page step. */
		page_size: number;
		/** Each card carries a selection checkbox. */
		selectable?: boolean;
		/** The selected cards' ids. */
		selected?: ReadonlySet<RowOf<C>['id']>;
		/** A card's checkbox changed. */
		on_select?: (id: RowOf<C>['id'], selected: boolean) => void;
		/** The lane's loaded cards, keyed by the lane; the answer forgets them when the lane goes. */
		on_rows?: (page: symbol, rows: readonly (RowOf<C> & Values)[]) => () => void;
		/** The lane's live rows changed. */
		on_change?: () => void;
		/** Expanded lane dialog: renders cards in a responsive multi-column grid (non-draggable). */
		grid?: boolean;
		/** Opening a card; default the record sheet. */
		on_open?: (id: string) => void;
		/** The other lanes a card may move to, where a finger cannot drag it. */
		moves?: readonly { label: string; move: (id: string) => void }[];
		/** Local create drafts flushed to the top of this lane. */
		drafts?: readonly LocalDraft[];
	};
</script>

<script lang="ts" generics="C extends ModelKey">
	// One lane: a single growing live head (up to LIVE_PAGE_ROWS) plus live cursor pages beyond it,
	// windowed by a single virtual_list per lane (or chunked virtual rows in expanded grid mode).
	// Existing cards stay mounted while additional pages load, eliminating inter-page flicker and
	// quadratic overlapping subscriptions.
	import { Equal } from 'effect';
	import { untrack } from 'svelte';
	import ApprovalAccent from '../approval/ApprovalAccent.svelte';
	import { approvalOf, approvalText, frozen, lockText } from '../approval/row.js';
	import { draftAsTableRow } from '../form/local-drafts.kernel.js';
	import { deleteLocalDraft, localEditDraftOf } from '../form/local-drafts.svelte.js';
	import { toast } from '../toast/toast.svelte.js';
	import { label, msg } from '../text/messages.js';
	import { watch as watchSource } from '../behaviors/index.js';
	import Translated from '../cell/Translated.svelte';
	import Value from '../cell/Value.svelte';
	import { fuselage_of } from '../client/context.js';
	import { recordText } from '../kinds/record-text.js';
	import { in_language } from '../i18n.js';
	import { Button } from '../primitives/button/index.js';
	import Alert from '../primitives/alert/alert.svelte';
	import Checkbox from '../primitives/checkbox/checkbox.svelte';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import * as Popover from '../primitives/popover/index.js';
	import { coarsePointer as touch, noHover, ui_text } from '../primitives/utils.js';
	import { virtual_list } from '../primitives/virtual/virtual.svelte.js';
	import ReadGate from '../read/ReadGate.svelte';
	import { page_of, request_json } from '../read/request.js';
	import { mapped, queryState, type ReadState } from '../read/state.js';
	import { open_record } from '../record/navigation.js';
	import { label_wave, labelled, listRequest, refOf, unref } from '../relations/select.js';
	import BoardEmptyLane from './BoardEmptyLane.svelte';

	type CardRow = RowOf<C> & Values;

	let {
		ctx,
		of,
		card,
		where,
		order_by,
		search,
		page_size,
		selectable = false,
		selected,
		on_select,
		on_rows,
		on_change,
		grid = false,
		on_open,
		moves,
		drafts = []
	}: BoardLaneProps<C> = $props();

	const fuselage = $derived(fuselage_of(ctx));
	const kinds = $derived(ctx.ui.kinds);
	const uiText = ui_text();
	let moveQuery = $state('');
	/** A finger scrolls the lane: a card moves from its menu, not by a drag. */
	const showMoves = $derived(
		(touch.current || noHover.current) && moves !== undefined && moves.length > 0
	);
	const open = (id: string) => (on_open ? on_open(id) : open_record(of, id));
	const openDraft = (draft: LocalDraft) =>
		open_record(of, 'new', {
			draft: draft.id,
			...(Object.keys(draft.prefill).length > 0 ? { values: draft.prefill } : {})
		});
	const discardDraft = (draft: LocalDraft) => {
		deleteLocalDraft(fuselage.actor, of, 'create', draft.id);
		toast.success(msg(fuselage, 'draft.discarded'));
	};
	const draftEntries = $derived(drafts.map((draft) => ({ draft, row: draftAsTableRow(draft) })));
	const approvalTip = (row: unknown) => {
		const held = approvalOf(row);
		return held === null ? undefined : approvalText(fuselage, held);
	};

	const fields = $derived(typeof card === 'function' ? [] : card);
	const readFields = $derived([
		...new Set([
			...fields,
			...(kinds.catalog?.[of]?.record_label === undefined ? [] : (kinds.catalog?.[of]?.label ?? []))
		])
	]);
	const queryScope = $derived(JSON.stringify({ of, where, order_by, search, fields, page_size }));

	/** The rows the live head reads; past them the lane reads on page by page by cursor. */
	const LIVE_PAGE_ROWS = 1_000;
	type TailStatus =
		| { readonly kind: 'idle' }
		| { readonly kind: 'loading' }
		| { readonly kind: 'error'; readonly error: ReadError };

	let pageCount = $state(1);
	let settledHead = $state.raw<{
		readonly scope: string;
		readonly rows: readonly CardRow[];
		readonly next: string | null;
	} | null>(null);
	/** How many pages the lane has read past its live head. */
	let tailPages = $state(0);
	let tailAttempt = $state(0);
	let gridWidth = $state(0);

	// A new filter, sort, search or model starts the lane cleanly from page 1.
	watchSource(
		() => queryScope,
		() => {
			pageCount = 1;
			settledHead = null;
			tailPages = 0;
			tailReads.clear();
			laneWin.reset();
			gridWin.reset();
		},
		{ lazy: true }
	);

	// One live query covers rows 0..min(pageCount * page_size, LIVE_PAGE_ROWS).
	const liveLimit = $derived(Math.min(pageCount * page_size, LIVE_PAGE_ROWS));
	const headQuery = $derived.by(() => {
		void queryScope;
		const limit = liveLimit;
		return untrack(() =>
			mapped(
				fuselage.model_query(
					of,
					request_json(
						listRequest(
							kinds.catalog,
							of,
							{ where, order_by, search: search || undefined, limit },
							readFields
						)
					),
					'list'
				),
				(answer) => page_of(answer, of)
			)
		);
	});
	const headState = $derived(queryState(headQuery));

	watchSource(
		() => ({ scope: queryScope, state: headState }),
		({ scope, state }) => {
			if (state.kind === 'ready') {
				settledHead = {
					scope,
					rows: state.value.rows,
					next: state.value.next
				};
			} else if (state.kind === 'error' || state.kind === 'noAccess') {
				settledHead = null;
			}
		}
	);

	// Notify the board to recount lane totals when live data changes within the same scope & limit.
	watchSource(
		() => ({ scope: queryScope, limit: liveLimit, value: headQuery.current }),
		(current, previous) => {
			if (
				previous?.scope === current.scope &&
				previous.limit === current.limit &&
				previous.value !== undefined &&
				current.value !== undefined &&
				!Equal.equals(previous.value, current.value)
			) {
				on_change?.();
			}
		}
	);

	const activeHead = $derived(
		headState.kind === 'ready'
			? headState.value
			: settledHead !== null && settledHead.scope === queryScope
				? settledHead
				: null
	);
	// Beyond LIVE_PAGE_ROWS each page is a live read after the page before it as that page now ends (the head's `next`,
	// then each tail page's): a page that grows or shrinks re-reads the pages after it, so no row falls between two.
	const tailReads = new Map<string, typeof headQuery>();
	const tailRead = (cursor: string) => {
		const key = `${queryScope}\u0000${cursor}`;
		const held = tailReads.get(key);
		if (held !== undefined) return held;
		const read = untrack(() =>
			mapped(
				fuselage.model_query(
					of,
					request_json(
						listRequest(
							kinds.catalog,
							of,
							{ where, order_by, search: search || undefined, limit: page_size, after: cursor },
							readFields
						)
					),
					'list'
				),
				(answer) => page_of(answer, of)
			)
		);
		tailReads.set(key, read);
		return read;
	};
	const tail = $derived.by(
		(): {
			readonly pages: readonly (readonly CardRow[])[];
			readonly next: string | null;
			readonly status: TailStatus;
		} => {
			void tailAttempt;
			const pages: (readonly CardRow[])[] = [];
			let next = activeHead?.next ?? null;
			for (let i = 0; i < tailPages && next !== null; i++) {
				const read = tailRead(next);
				if (read.error !== undefined)
					return { pages, next, status: { kind: 'error', error: read.error } };
				const page = read.current;
				if (page === undefined)
					return {
						pages,
						next: read.loading ? next : null,
						status: { kind: read.loading ? 'loading' : 'idle' }
					};
				pages.push(page.rows);
				next = page.next;
			}
			return { pages, next, status: { kind: 'idle' } };
		}
	);
	const loadingMore = $derived(
		(headState.kind === 'loading' && settledHead !== null && settledHead.scope === queryScope) ||
			tail.status.kind === 'loading'
	);
	const displayState: ReadState<readonly CardRow[]> = $derived(
		activeHead !== null
			? { kind: 'ready', value: activeHead.rows }
			: headState.kind === 'ready'
				? { kind: 'ready', value: headState.value.rows }
				: headState
	);
	const more = $derived(tail.status.kind === 'error' ? null : tail.next);

	const cards = $derived.by(() => {
		const seen = new Set<string>();
		const out: CardRow[] = [];
		const push = (rows: readonly CardRow[]) => {
			for (const row of rows) {
				if (typeof row.id !== 'string' || row.id.trim() === '' || seen.has(row.id)) continue;
				seen.add(row.id);
				out.push(row);
			}
		};
		if (activeHead !== null) push(activeHead.rows);
		for (const page of tail.pages) push(page);
		return out;
	});

	// One label wave for unexpanded relation fields across the lane.
	const labelRequest = $derived(label_wave(kinds.catalog, of, fields, cards));
	const labels = $derived(labelRequest === null ? null : fuselage.query(labelRequest));
	const presented = $derived(
		fields.length === 0
			? null
			: new Map<string, Values>(
					cards.map<[string, Values]>((row) => [
						row.id,
						labelled(
							kinds.catalog,
							of,
							fields,
							unref(kinds.catalog, of, fields, [row]),
							labels?.current
						)[0] ?? row
					])
				)
	);

	const lanePageKey = Symbol();
	const reportRows = () => on_rows?.(lanePageKey, cards);

	const load = () => {
		if (more === null || loadingMore) return;
		if (pageCount * page_size < LIVE_PAGE_ROWS) pageCount += 1;
		else tailPages += 1;
	};
	/** A failed tail page is read again by a fresh consumer, and so are the pages after it. */
	const retryTail = () => {
		tailReads.clear();
		tailAttempt += 1;
	};

	const prefetchThreshold = $derived(Math.max(8, Math.ceil(page_size * 0.6)));
	const laneWin = virtual_list({
		count: () => (grid ? 0 : cards.length),
		key: (i) => cards[i]?.id ?? String(i),
		estimate: 76,
		gap: 8,
		threshold: 25,
		overscan: 6,
		on_range: (range) => {
			if (
				!grid &&
				range.scrolled &&
				more !== null &&
				!loadingMore &&
				range.remaining <= prefetchThreshold
			) {
				load();
			}
		}
	});

	// Expanded dialog grid: virtualize into horizontal rows when card count exceeds threshold and container width is measured.
	const GRID_VIRTUAL_THRESHOLD = 36;
	const GRID_MIN_CARD_PX = 256;
	const GRID_GAP_PX = 12;
	const virtualGridOn = $derived(grid && cards.length > GRID_VIRTUAL_THRESHOLD && gridWidth > 0);
	const gridCols = $derived(
		virtualGridOn
			? Math.max(1, Math.floor((gridWidth + GRID_GAP_PX) / (GRID_MIN_CARD_PX + GRID_GAP_PX)))
			: 1
	);
	const gridRows = $derived.by<readonly (readonly CardRow[])[]>(() => {
		if (!virtualGridOn) return [];
		const out: CardRow[][] = [];
		for (let i = 0; i < cards.length; i += gridCols) {
			out.push(cards.slice(i, i + gridCols));
		}
		return out;
	});
	const gridWin = virtual_list({
		count: () => gridRows.length,
		key: (r) => gridRows[r]?.[0]?.id ?? String(r),
		estimate: 108,
		gap: GRID_GAP_PX,
		threshold: 0,
		overscan: 5,
		on_range: (range) => {
			if (
				virtualGridOn &&
				range.scrolled &&
				more !== null &&
				!loadingMore &&
				range.remaining <= 4
			) {
				load();
			}
		}
	});

	const measureGridParent = (el: HTMLElement) => {
		if (!grid || typeof ResizeObserver === 'undefined') return;
		const parent = el.parentElement;
		if (parent === null) return;
		const syncWidth = () => {
			const w = parent.clientWidth;
			if (w > 0 && w !== gridWidth) gridWidth = w;
		};
		syncWidth();
		const ro = new ResizeObserver(syncWidth);
		ro.observe(parent);
		return () => ro.disconnect();
	};

	// Generous 600px prefetch margin so fast scrolling triggers the next page well before hitting the bottom.
	const nearEnd = (el: HTMLElement) => {
		if (typeof IntersectionObserver === 'undefined') return;
		const io = new IntersectionObserver(
			(entries) => {
				if (entries.some((e) => e.isIntersecting)) load();
			},
			{ root: el.closest('[data-lane-scroll]'), rootMargin: '0px 0px 600px 0px' }
		);
		io.observe(el);
		return () => io.disconnect();
	};
</script>

{#snippet draftCard(draft: LocalDraft, draftRow: Values)}
	<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
	<div
		role="listitem"
		tabindex="0"
		class={[
			'group text-card-foreground relative flex w-full cursor-pointer flex-col gap-1 rounded-control max-md:rounded-overlay border border-tone-info-border/60 bg-[color-mix(in_oklab,var(--color-info)_6%,var(--color-surface-raised))] p-[12px] pr-10 text-left text-sm transition-colors hover:bg-[color-mix(in_oklab,var(--color-info)_11%,var(--color-surface-raised))] focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none',
			grid ? 'min-h-24' : 'mb-2'
		]}
		data-local-draft={draft.id}
		onclick={(e) => {
			const own =
				e.target instanceof Element
					? e.target.closest('a, button, input, select, textarea, label, [role=dialog]')
					: null;
			if (own === null || !e.currentTarget.contains(own)) openDraft(draft);
		}}
		onkeydown={(e) => {
			if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
				e.preventDefault();
				openDraft(draft);
			}
		}}
	>
		<ApprovalAccent
			{ctx}
			row={draftRow}
			on_open={() => openDraft(draft)}
			on_discard={() => discardDraft(draft)}
		/>
		{#if fields[0] !== undefined && draftRow[fields[0]] != null && draftRow[fields[0]] !== ''}
			<span class="line-clamp-2 min-w-0 text-[13px] leading-snug font-medium">
				<Value
					{ctx}
					value={draftRow[fields[0]] ?? null}
					kind={kinds.catalog?.[of]?.fields[fields[0]]}
					row={draftRow}
					ref={refOf(draftRow, fields[0])}
					name={fields[0]}
					dense
					link={false}
				/>
			</span>
		{/if}
		{#each fields.slice(1) as f (f)}
			{#if draftRow[f] != null && draftRow[f] !== ''}
				<span class="text-muted-foreground truncate text-xs">
					<Value
						{ctx}
						value={draftRow[f] ?? null}
						kind={kinds.catalog?.[of]?.fields[f]}
						row={draftRow}
						ref={refOf(draftRow, f)}
						name={f}
						dense
						link={false}
					/>
				</span>
			{/if}
		{/each}
	</div>
{/snippet}

{#snippet cardItem(row: CardRow, attachMeasure: boolean)}
	{@const displayed = in_language(presented?.get(row.id) ?? row, fuselage.locale)}
	{@const isSelected = selected?.has(row.id) ?? false}
	{@const showCheck = selectable && (!showMoves || Boolean(selected?.size))}
	{@const cardEditDraft = localEditDraftOf(fuselage.actor, of, row.id)}
	{@const fixed = frozen(row)}
	<!-- not a <button>: a card snippet's own buttons and links must receive their clicks; the card opens on the rest -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
	<div
		role="listitem"
		tabindex="0"
		draggable={grid || showMoves || touch.current || fixed ? undefined : 'true'}
		{@attach attachMeasure ? laneWin.measure(row.id) : () => {}}
		class={[
			'group text-card-foreground data-[dragging]:opacity-40 relative flex w-full flex-col gap-1 overflow-clip rounded-control max-md:rounded-overlay border p-[12px] text-left text-sm transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none',
			grid
				? 'min-h-24 cursor-pointer'
				: showMoves || touch.current || fixed
					? 'mb-2 cursor-pointer'
					: 'mb-2 cursor-grab active:cursor-grabbing',
			// Reserve one rail for controls, including on custom card snippets.
			showMoves && showCheck
				? 'min-h-24 pr-12'
				: showMoves
					? 'min-h-12 pr-12'
					: selectable && 'pr-9',
			isSelected
				? 'border-brand/60 bg-[color-mix(in_oklab,var(--color-brand)_9%,var(--color-surface-raised))] shadow-[inset_2.5px_0_0_var(--color-brand)]'
				: 'bg-surface-raised hover:border-border-control'
		]}
		data-board-card={row.id}
		title={approvalTip(row)}
		data-selected={isSelected || undefined}
		ondragstart={(e) => {
			if (
				e.target instanceof Element &&
				e.target !== e.currentTarget &&
				e.target.closest('button, input, select, textarea, [contenteditable], [role=checkbox]')
			) {
				e.preventDefault();
				return;
			}
			e.dataTransfer?.setData('text/x-fuselage-id', row.id);
		}}
		onclick={(e) => {
			// only a control inside the card counts: the sheet or the expanded lane it sits in is a dialog too
			const own =
				e.target instanceof Element
					? e.target.closest(
							'a, button, input, select, textarea, label, summary, [contenteditable], [role=button], [role=checkbox], [role=dialog]'
						)
					: null;
			if (
				(own === null || !e.currentTarget.contains(own)) &&
				!window.getSelection()?.toString() &&
				typeof row['id'] === 'string'
			)
				open(row['id']);
		}}
		onkeydown={(e) => {
			if (
				e.target === e.currentTarget &&
				(e.key === 'Enter' || e.key === ' ') &&
				typeof row['id'] === 'string'
			) {
				e.preventDefault();
				open(row['id']);
			}
		}}
	>
		<ApprovalAccent
			{ctx}
			{row}
			draft={cardEditDraft}
			on_discard={cardEditDraft !== null
				? () => {
						deleteLocalDraft(fuselage.actor, of, 'update', row.id);
						toast.success(msg(fuselage, 'draft.discarded'));
					}
				: undefined}
		/>
		{#if showMoves && moves !== undefined}
			{@const cardMoves = fixed ? [] : moves}
			{@const moveNeedSearch = cardMoves.length > 8}
			{@const filteredMoves =
				moveNeedSearch && moveQuery.trim() !== ''
					? cardMoves.filter((target) =>
							target.label.toLowerCase().includes(moveQuery.trim().toLowerCase())
						)
					: cardMoves}
			<Popover.Root
				on_open_change={() => {
					moveQuery = '';
				}}
			>
				<Popover.Trigger
					class={[
						'text-muted-foreground absolute right-0 grid size-11 place-items-center rounded-sm active:bg-accent',
						showCheck ? 'top-11' : 'top-0'
					]}
					aria-label={msg(fuselage, showCheck || !selectable ? 'board.moveTo' : 'view.actions')}
					data-card-move={row.id}><Glyph name="more" class="size-5" /></Popover.Trigger
				>
				<Popover.Content
					align="end"
					class="flex max-h-[min(65dvh,22rem)] w-auto min-w-44 max-w-[min(20rem,calc(100vw-1rem))] flex-col gap-0.5 overflow-hidden p-1.5"
				>
					{#if selectable && !showCheck}
						<Popover.Close
							class="hover:bg-accent flex justify-start rounded-control px-3 text-left text-sm"
							onclick={() => on_select?.(row.id, true)}
						>
							{msg(fuselage, 'table.select')}
						</Popover.Close>
					{/if}
					<span class="text-label px-3 pt-1">{msg(fuselage, 'board.moveTo')}</span>
					{#if moveNeedSearch}
						<div class="px-1.5 py-1">
							<div
								class="border-border-control bg-surface-input flex items-center gap-1.5 rounded-control border px-2 py-1"
							>
								<Glyph name="search" class="text-muted-foreground size-3.5 shrink-0" />
								<input
									type="search"
									inputmode="search"
									enterkeyhint="search"
									autocomplete="off"
									value={moveQuery}
									placeholder={uiText('search')}
									aria-label={uiText('search')}
									data-card-move-search
									oninput={(e) => (moveQuery = e.currentTarget.value)}
									class="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-xs outline-none"
								/>
							</div>
						</div>
					{/if}
					<div
						class="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto [&>button]:justify-start"
					>
						{#each filteredMoves as target (target.label)}
							<Popover.Close
								class="hover:bg-accent rounded-control px-3 text-left text-sm wrap-anywhere"
								onclick={() => target.move(row.id)}
							>
								{target.label}
							</Popover.Close>
						{:else}
							<p class="text-muted-foreground px-3 py-2 text-xs">
								{fixed ? lockText(fuselage, approvalOf(row)) : uiText('noResults')}
							</p>
						{/each}
					</div>
				</Popover.Content>
			</Popover.Root>
		{/if}
		{#if showCheck}
			<Checkbox
				class="absolute top-[13px] right-[13px] m-0 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 in-data-[selecting=true]:opacity-65 data-[state=checked]:opacity-100 motion-reduce:transition-none"
				aria-label={msg(fuselage, 'table.select')}
				checked={isSelected}
				on_checked_change={(on) => on_select?.(row.id, on)}
				data-select-row={row.id}
			/>
		{/if}
		{#if typeof card === 'function'}{@render card({ row })}
		{:else}
			{#each fields as f, i (f)}
				{@const title =
					i === 0 &&
					(kinds.catalog?.[of]?.record_label !== undefined ||
						typeof row['$label'] === 'string' ||
						kinds.catalog?.[of]?.label.length === 0)
						? recordText(kinds.catalog?.[of], row)
						: ''}
				{@const written = title === '' ? row[f] : title}
				{@const shown = title !== '' ? recordText(kinds.catalog?.[of], displayed) : displayed[f]}
				{#snippet text()}{#if title !== ''}<span data-record-label>{shown}</span>{:else}<Value
							{ctx}
							value={displayed[f]}
							kind={kinds.catalog?.[of]?.fields[f]}
							row={displayed}
							ref={refOf(displayed, f)}
							name={f}
							dense
							link={false}
						/>{/if}{/snippet}
				<span
					class={i === 0
						? 'line-clamp-2 text-[13px] leading-snug font-medium'
						: 'text-muted-foreground truncate text-xs'}
					>{#if row['$i18n'] !== undefined && typeof written === 'string' && written !== shown}<Translated
							original={written}
							class={i === 0 ? 'line-clamp-2' : 'truncate'}>{@render text()}</Translated
						>{:else}{@render text()}{/if}</span
				>{/each}
		{/if}
	</div>
{/snippet}

<span hidden {@attach reportRows} {@attach measureGridParent}></span>
<ReadGate {ctx} state={displayState} what={label(fuselage, of)}>
	{#snippet skeleton()}
		<div
			class={grid
				? 'col-span-full grid grid-cols-[repeat(auto-fill,minmax(min(16rem,100%),1fr))] gap-3'
				: 'flex flex-col gap-2'}
		>
			{#each [0, 1, 2] as i (i)}
				<div class="bg-card flex h-20 flex-col gap-2 rounded-sm border p-2.5">
					<div class="bg-muted h-3.5 w-3/4 animate-pulse rounded motion-reduce:animate-none"></div>
					<div class="bg-muted h-3 w-1/2 animate-pulse rounded motion-reduce:animate-none"></div>
				</div>
			{/each}
		</div>
	{/snippet}
	{#snippet children()}
		{#if cards.length === 0 && draftEntries.length === 0}
			<BoardEmptyLane {ctx} {grid} />
		{:else if virtualGridOn}
			<div class="col-span-full -mb-3 flex flex-col">
				{#if draftEntries.length > 0}
					<div
						class="mb-3 grid gap-3"
						style:grid-template-columns="repeat({gridCols}, minmax(0, 1fr))"
					>
						{#each draftEntries as entry (entry.draft.id)}
							{@render draftCard(entry.draft, entry.row)}
						{/each}
					</div>
				{/if}
				<div aria-hidden="true" style:height="{gridWin.before}px" {@attach gridWin.anchor}></div>
				{#each gridWin.slice(gridRows) as rowGroup (rowGroup[0]?.id ?? '')}
					<div
						class="mb-3 grid gap-3"
						style:grid-template-columns="repeat({gridCols}, minmax(0, 1fr))"
						{@attach gridWin.measure(rowGroup[0]?.id ?? '')}
					>
						{#each rowGroup as row (row.id)}
							{@render cardItem(row, false)}
						{/each}
					</div>
				{/each}
				{#if gridWin.after > 0}
					<div aria-hidden="true" style:height="{gridWin.after}px"></div>
				{/if}
			</div>
		{:else if grid}
			<div class="contents">
				{#each draftEntries as entry (entry.draft.id)}
					{@render draftCard(entry.draft, entry.row)}
				{/each}
				{#each cards as row (row.id)}
					{@render cardItem(row, false)}
				{/each}
			</div>
		{:else}
			<div class={['flex flex-col', (cards.length > 0 || draftEntries.length > 0) && '-mb-2']}>
				{#each draftEntries as entry (entry.draft.id)}
					{@render draftCard(entry.draft, entry.row)}
				{/each}
				{#if laneWin.on}<div
						aria-hidden="true"
						style:height="{laneWin.before}px"
						{@attach laneWin.anchor}
					></div>{/if}
				{#each laneWin.slice(cards) as row (row.id)}
					{@render cardItem(row, laneWin.on)}
				{/each}
				{#if laneWin.on && laneWin.after > 0}<div
						aria-hidden="true"
						style:height="{laneWin.after}px"
					></div>{/if}
			</div>
		{/if}
		{#if tail.status.kind === 'error'}
			{@const error = tail.status.error}
			{@const errorCode = error._tag === 'ReadFailed' ? error.code : String(error.status)}
			<Alert variant="destructive" class={grid ? 'col-span-full' : undefined} data-lane-tail-error>
				<Glyph name="alert" class="size-4" />
				<div class="flex flex-1 flex-col gap-1.5 text-xs">
					<p class="break-words">
						{msg(fuselage, 'view.error', {
							what: label(fuselage, of),
							code: errorCode,
							message: error.message
						})}
					</p>
					<div>
						<Button variant="outline" onclick={retryTail} data-lane-retry>
							{uiText('retry')}
						</Button>
					</div>
				</div>
			</Alert>
		{:else if more !== null}
			<Button
				variant="ghost"
				class={grid ? 'col-span-full' : undefined}
				disabled={loadingMore}
				aria-busy={loadingMore || undefined}
				onclick={load}
				data-lane-more
				{@attach nearEnd}>{msg(fuselage, 'board.more')}</Button
			>
		{/if}
	{/snippet}
</ReadGate>
