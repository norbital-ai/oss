<!--
@component
Compact Vercel-style log viewer in light and dark mode (Layer 2 semantic tokens only):
single-row toolbar with standard `ViewPopover` filter, debounced monospace search, optional Live toggle with
non-shifting buffered-row pill, optional Refresh, `⋮` display/export options, optional 28px client-side density
strip, sticky column header, flat 28px monospace rows (virtualized above 100 rows), and `@container`-adaptive
split/inline `<LogInspector>`.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { Json, UiContext } from '../client/contract.js';
	import type { Catalog } from '../filter/catalog.js';
	import type { FilterCapabilities } from '../filter/operators.js';
	import type { ViewState } from '../filter/view-state.svelte.js';
	import type {
		LogPivot,
		LogSortOrder,
		LogTimeFormat,
		LogViewerColumn,
		LogViewerEntry
	} from './logs.js';

	/** Standard `ViewPopover` filter wiring passed into `<LogViewer>`. */
	export type LogViewerFilterConfig = {
		readonly view: ViewState;
		readonly catalog: Catalog;
		readonly model: string;
		readonly author?: Json;
		readonly sortable?: readonly string[];
		readonly capabilities?: FilterCapabilities;
		/** Apply `view.rows` locally against loaded entries (defaults to `model.startsWith('$')`). */
		readonly local?: boolean;
	};

	/** Props of `<LogViewer>`. */
	export type LogViewerProps = {
		/** Page or host UI context (`ctx`). */
		ctx: UiContext;
		/** Log rows to display. */
		rows: readonly LogViewerEntry[];
		/** Custom columns rendered between Level and Message; defaults to Source and Event when present. */
		columns?: readonly LogViewerColumn[];
		/** Standard `ViewPopover` filter configuration. */
		filter?: LogViewerFilterConfig;
		/** Search text (bindable). */
		query?: string;
		/** Debounced (300ms) server search callback; when omitted, `<LogViewer>` filters loaded rows locally. */
		on_search?: (query: string) => void;
		/** Custom search input placeholder (defaults to `"<N> logs · Search…"`). */
		search_placeholder?: string;
		/** Live tailing state (bindable). Omit (`undefined`) to hide the Live toggle. */
		live?: boolean;
		/** Called when the viewer toggles Live tailing. */
		on_live_change?: (live: boolean) => void;
		/** Optional Refresh button callback. */
		on_refresh?: () => void;
		/** Shows subtle busy indicator while loading rows. */
		loading?: boolean;
		/** Shows `Load older` button at the bottom of the log stream. */
		has_more?: boolean;
		/** Marks `Load older` as loading. */
		loading_more?: boolean;
		/** Called when the viewer clicks `Load older`. */
		on_load_more?: () => void;
		/** Show the 28px client-side loaded-page time-density strip (default `true`; auto-hidden for `< 2` rows). */
		histogram?: boolean;
		/** Initial client-side sort order (default `'newest'`). */
		default_sort?: LogSortOrder;
		/** Initial timestamp display format (default `'compact'`). */
		default_time_format?: LogTimeFormat;
		/** Called when the viewer clicks a Pivot-filter button in `<LogInspector>`. */
		on_pivot?: (pivot: LogPivot) => void;
		/** Base filename used for JSONL/CSV downloads (default `'logs'`). */
		export_name?: string;
		/** Extra controls rendered before the search input in the toolbar. */
		controls?: Snippet;
		/** Extra controls rendered at the trailing edge of the toolbar. */
		trailing?: Snippet;
		/** Custom empty state rendered when there are no matching rows. */
		empty?: Snippet;
		/** Optional error banner text. */
		error?: string | null;
		/** Extra CSS classes for the outer card container. */
		class?: string;
	};
</script>

<script lang="ts">
	import { Effect, Stream } from 'effect';
	import { untrack } from 'svelte';
	import { use_debounce, watch } from '../behaviors/index.js';
	import { observe } from '../effect/index.js';
	import { words_of } from '../client/context.js';
	import { resolve } from '../filter/catalog.js';
	import FilterSummary from '../filter/FilterSummary.svelte';
	import { matches } from '../filter/local.js';
	import { complete, type Node } from '../filter/node.js';
	import { fieldHumanizer, filterText, localizedOp, nodeParts } from '../filter/text.js';
	import ViewPopover from '../filter/ViewPopover.svelte';
	import EmptyState from '../primitives/empty-state/EmptyState.svelte';
	import Icon from '../primitives/icon/iconify.svelte';
	import * as Popover from '../primitives/popover/index.js';
	import { cn, ui_text } from '../primitives/utils.js';
	import { virtual_list } from '../primitives/virtual/virtual.svelte.js';
	import { toast } from '../toast/toast.svelte.js';
	import { download_blob } from '../utilities/download.js';
	import { msg } from '../text/messages.js';
	import LogInspector from './LogInspector.svelte';
	import {
		ROW_HEIGHT,
		VIRTUAL_THRESHOLD,
		densityBuckets,
		densityTick,
		entriesToCsv,
		entriesToJsonl,
		entryFilterFields,
		formatLogTime,
		logPreview,
		tagOf,
		timestampMs,
		toneOf,
		type LogTone
	} from './logs.js';

	let {
		ctx,
		rows,
		columns,
		filter,
		query = $bindable(''),
		on_search,
		search_placeholder,
		live = $bindable(),
		on_live_change,
		on_refresh,
		loading = false,
		has_more = false,
		loading_more = false,
		on_load_more,
		histogram = true,
		default_sort = 'newest',
		default_time_format = 'compact',
		on_pivot,
		export_name = 'logs',
		controls,
		trailing,
		empty,
		error = null,
		class: className
	}: LogViewerProps = $props();

	const t = ui_text();
	const words = $derived(words_of(ctx));
	const locale = $derived(ctx.ui.kinds.locale ?? words.locale ?? 'en');
	const fieldWords = $derived(fieldHumanizer(words));
	const filterCopy = $derived(filterText(words));

	let timeFormat = $state<LogTimeFormat>(untrack(() => default_time_format));
	let wrapLines = $state(false);
	let sortOrder = $state<LogSortOrder>(untrack(() => default_sort));
	let optionsOpen = $state(false);
	let selectedId = $state<string | null>(null);
	let debouncedQuery = $state(untrack(() => query));
	let searchEl = $state<HTMLInputElement | null>(null);
	let viewportEl = $state<HTMLElement | null>(null);
	let rootWidth = $state(1024);
	let scrolledAway = $state(false);
	let frozenRows = $state<readonly LogViewerEntry[] | null>(null);

	const wide = $derived(rootWidth >= 896);
	const stacked = $derived(rootWidth > 0 && rootWidth < 540);

	// 300ms canceling debounce (auto-cleared on each keystroke or unmount).
	const runSearch = use_debounce((next: string) => {
		debouncedQuery = next;
		on_search?.(next.trim());
	}, 300);

	watch(
		() => query,
		(next) => {
			if (next === debouncedQuery) return;
			runSearch(next);
		}
	);

	// Update relative timestamp reference every 30s via Effect Stream only while Relative format is active.
	const relativeClock = observe(() =>
		timeFormat === 'relative'
			? Stream.fromEffect(Effect.sync(() => Date.now())).pipe(
					Stream.concat(Stream.tick('30 seconds').pipe(Stream.map(() => Date.now())))
				)
			: null
	);
	const nowMs = $derived(relativeClock.current ?? Date.now());

	// Freeze live rows while the user has paused Live or scrolled away from the active edge.
	const liveEnabled = $derived(live !== undefined);
	const shouldBuffer = $derived(liveEnabled && (live === false || scrolledAway));

	watch(
		() => [shouldBuffer, rows] as const,
		([buffer, current]) => {
			if (!buffer) {
				frozenRows = null;
			} else if (frozenRows === null && current.length > 0) {
				frozenRows = current;
			}
		}
	);

	// Reset any live buffer when search or filter rows change so new queries apply immediately.
	watch(
		() => [debouncedQuery, filter?.view.where] as const,
		() => {
			frozenRows = null;
		}
	);

	const bufferedCount = $derived.by(() => {
		if (frozenRows === null) return 0;
		const seen = new Set(frozenRows.map((r) => r.id));
		let added = 0;
		for (const row of rows) {
			if (!seen.has(row.id)) added++;
		}
		return added;
	});

	const baseRows = $derived(frozenRows ?? rows);

	// Apply local ViewPopover filter and local text search when the viewer owns filtering.
	const useLocalFilter = $derived(
		filter !== undefined && (filter.local ?? filter.model.startsWith('$'))
	);

	const filteredRows = $derived.by(() => {
		let list = baseRows;
		if (useLocalFilter && filter !== undefined) {
			const activeNodes = filter.view.rows.filter(complete);
			if (activeNodes.length > 0) {
				const clock = filter.view.clock;
				list = list.filter((entry) => {
					const rowFields = entryFilterFields(entry);
					return activeNodes.every((node) => matches(rowFields, node, clock));
				});
			}
		}
		if (on_search === undefined) {
			const q = debouncedQuery.trim().toLowerCase();
			if (q !== '') {
				list = list.filter((entry) => {
					if (entry.message.toLowerCase().includes(q)) return true;
					if (entry.source?.toLowerCase().includes(q)) return true;
					if (entry.event?.toLowerCase().includes(q)) return true;
					if (tagOf(entry).toLowerCase().includes(q)) return true;
					if (entry.columns !== undefined) {
						for (const val of Object.values(entry.columns)) {
							if (val?.toLowerCase().includes(q)) return true;
						}
					}
					return false;
				});
			}
		}
		return list;
	});

	// Client-side sort of loaded rows (never mutates server cursor order).
	const displayRows = $derived.by(() => {
		if (filteredRows.length < 2) return filteredRows;
		const firstMs = timestampMs(filteredRows[0]?.at ?? 0);
		const lastMs = timestampMs(filteredRows[filteredRows.length - 1]?.at ?? 0);
		if (!Number.isFinite(firstMs) || !Number.isFinite(lastMs)) return filteredRows;
		return [...filteredRows].sort((a, b) => {
			const da = timestampMs(a.at);
			const db = timestampMs(b.at);
			if (da === db) return 0;
			return sortOrder === 'newest' ? db - da : da - db;
		});
	});

	const resolvedColumns = $derived.by((): readonly LogViewerColumn[] => {
		if (columns !== undefined) return columns;
		const hasSource = rows.some(
			(r) => r.source !== null && r.source !== undefined && r.source !== ''
		);
		const hasEvent = rows.some((r) => r.event !== null && r.event !== undefined && r.event !== '');
		const cols: LogViewerColumn[] = [];
		if (hasSource)
			cols.push({ key: 'source', label: t('logColSource'), width: '9.5rem', hide_narrow: true });
		if (hasEvent)
			cols.push({ key: 'event', label: t('logColEvent'), width: '11rem', hide_narrow: true });
		return cols;
	});

	const visibleColumns = $derived(
		wide ? resolvedColumns : resolvedColumns.filter((c) => !c.hide_narrow)
	);

	const gridTemplate = $derived.by(() => {
		const timeWidth =
			timeFormat === 'utc' ? '12.5rem' : timeFormat === 'relative' ? '5.5rem' : '10.75rem';
		const mid = visibleColumns.map((c) => c.width ?? '9rem').join(' ');
		return mid === ''
			? `${timeWidth} 3.75rem minmax(0, 1fr)`
			: `${timeWidth} 3.75rem ${mid} minmax(0, 1fr)`;
	});

	const selectedIndex = $derived(
		selectedId === null ? -1 : displayRows.findIndex((r) => r.id === selectedId)
	);
	const selectedEntry = $derived(selectedIndex >= 0 ? (displayRows[selectedIndex] ?? null) : null);

	const buckets = $derived(histogram ? densityBuckets(displayRows) : []);
	const maxBucket = $derived(buckets.reduce((m, b) => (b.total > m ? b.total : m), 1));

	const activeFilterRows = $derived(filter === undefined ? [] : filter.view.rows.filter(complete));

	const win = virtual_list({
		count: () => displayRows.length,
		key: (i) => displayRows[i]?.id ?? String(i),
		estimate: ROW_HEIGHT,
		threshold: VIRTUAL_THRESHOLD,
		overscan: 10
	});

	const ROW_TONE: Record<LogTone, string> = {
		info: 'hover:bg-surface-hover',
		good: 'hover:bg-surface-hover',
		warn: 'bg-tone-warning-bg/35 hover:bg-tone-warning-bg/55',
		error: 'bg-tone-destructive-bg/35 hover:bg-tone-destructive-bg/55'
	};

	const TAG_TONE: Record<LogTone, string> = {
		info: 'text-muted-foreground',
		good: 'text-tone-success-text',
		warn: 'text-tone-warning-text',
		error: 'text-tone-destructive-text'
	};

	function columnValue(entry: LogViewerEntry, key: string): string {
		const explicit = entry.columns?.[key];
		if (explicit !== undefined && explicit !== null) return explicit;
		if (key === 'source') return entry.source ?? '';
		if (key === 'event') return entry.event ?? '';
		return '';
	}

	function flushBuffered(): void {
		frozenRows = null;
		scrolledAway = false;
		if (viewportEl !== null) {
			viewportEl.scrollTop = sortOrder === 'newest' ? 0 : viewportEl.scrollHeight;
		}
		if (live === false) {
			live = true;
			on_live_change?.(true);
		}
	}

	function toggleLive(): void {
		if (live === undefined) return;
		const next = !live;
		live = next;
		on_live_change?.(next);
		if (next) flushBuffered();
	}

	function handleViewportScroll(): void {
		if (!liveEnabled || viewportEl === null) return;
		const away =
			sortOrder === 'newest'
				? viewportEl.scrollTop > ROW_HEIGHT * 2
				: viewportEl.scrollHeight - viewportEl.scrollTop - viewportEl.clientHeight > ROW_HEIGHT * 2;
		if (away !== scrolledAway) scrolledAway = away;
	}

	function stepSelection(delta: -1 | 1): void {
		if (displayRows.length === 0) return;
		const nextIndex =
			selectedIndex < 0 ? 0 : Math.max(0, Math.min(displayRows.length - 1, selectedIndex + delta));
		const next = displayRows[nextIndex];
		if (next !== undefined) {
			selectedId = next.id;
			win.reveal(nextIndex);
		}
	}

	function handleKeydown(event: KeyboardEvent): void {
		const target = event.target;
		const inInput =
			target instanceof HTMLInputElement ||
			target instanceof HTMLTextAreaElement ||
			(target instanceof HTMLElement && target.isContentEditable);
		if (event.key === '/' && !inInput && !event.metaKey && !event.ctrlKey && !event.altKey) {
			event.preventDefault();
			searchEl?.focus();
			return;
		}
		if (selectedEntry === null || inInput) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			selectedId = null;
		} else if (event.key === 'ArrowDown') {
			event.preventDefault();
			stepSelection(1);
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			stepSelection(-1);
		}
	}

	function handlePivot(pivot: LogPivot): void {
		if (on_pivot !== undefined) {
			on_pivot(pivot);
			return;
		}
		if (filter === undefined) return;
		if (resolve(filter.catalog, filter.model, pivot.field) === null) return;
		const op = pivot.op ?? 'eq';
		const nextNode: Node = {
			t: 'cond',
			path: pivot.field,
			op,
			arg: op === 'in' ? { _tag: 'list', list: [pivot.value] } : { _tag: 'lit', lit: pivot.value }
		};
		const existing = filter.view.rows.filter(
			(row) => !(row.t === 'cond' && row.path === pivot.field)
		);
		filter.view.setRows([...existing, nextNode]);
	}

	const opWords = (
		op: string,
		path: string,
		r?: import('../filter/catalog.js').Resolved | null
	) => {
		const offered = filter?.view.offers.find(
			(o) =>
				o.op === op &&
				o.path
					.map((s) => (s.k === 'field' ? s.name : s.rel))
					.join('.')
					.endsWith(path)
		)?.opLabel;
		const translated = localizedOp(words, op, r ?? null);
		return words.locale.toLowerCase().startsWith('en') ? (offered ?? translated) : translated;
	};

	function copyJsonl(): void {
		optionsOpen = false;
		const text = entriesToJsonl(displayRows);
		const write = typeof navigator !== 'undefined' ? navigator.clipboard?.writeText : undefined;
		if (write === undefined) return;
		void write.call(navigator.clipboard, text).then(
			() => toast.success(t('copied')),
			() => toast.error(msg(words, 'table.copyFailed'))
		);
	}

	function downloadJsonl(): void {
		optionsOpen = false;
		download_blob(entriesToJsonl(displayRows), {
			name: `${export_name}.jsonl`,
			mime: 'application/x-ndjson;charset=utf-8'
		});
	}

	function downloadCsv(): void {
		optionsOpen = false;
		download_blob(entriesToCsv(displayRows, resolvedColumns), {
			name: `${export_name}.csv`,
			mime: 'text/csv;charset=utf-8'
		});
	}
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	bind:clientWidth={rootWidth}
	onkeydown={handleKeydown}
	class={cn(
		'@container flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-control border border-border bg-card text-foreground',
		className
	)}
	data-log-viewer
>
	<!-- Single-row compact toolbar -->
	<div
		class="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-card px-2 py-1.5"
		data-log-toolbar
	>
		{#if filter !== undefined}
			<ViewPopover
				{ctx}
				view={filter.view}
				catalog={filter.catalog}
				model={filter.model}
				author={filter.author}
				sortable={filter.sortable ?? []}
				capabilities={filter.capabilities}
			/>
		{/if}
		{#if controls !== undefined}
			<div class="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">{@render controls()}</div>
		{/if}
		<div
			class="flex h-8 min-w-36 flex-1 items-center gap-1.5 rounded-sm border border-border-control bg-surface-input px-2 focus-within:border-ring/70 pointer-coarse:min-h-9"
		>
			<Icon icon="lucide:search" class="size-3.5 shrink-0 text-muted-foreground" />
			<input
				bind:this={searchEl}
				bind:value={query}
				type="search"
				inputmode="search"
				enterkeyhint="search"
				autocomplete="off"
				placeholder={search_placeholder ??
					t('logSearchPlaceholder').replace('{n}', String(displayRows.length))}
				aria-label={t('search')}
				class="h-full min-w-0 flex-1 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground [@media(pointer:coarse)]:text-base"
				data-log-search
			/>
			{#if query !== ''}
				<button
					type="button"
					class="hit-expand [--hit-target:0px] grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground active:bg-accent"
					aria-label={t('clear')}
					onclick={() => {
						query = '';
						debouncedQuery = '';
						on_search?.('');
					}}
				>
					<Icon icon="lucide:x" class="size-3" />
				</button>
			{/if}
		</div>

		{#if live !== undefined}
			<button
				type="button"
				aria-pressed={live}
				data-log-live
				onclick={toggleLive}
				class={cn(
					'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-sm border px-2 text-xs font-medium transition-colors active:scale-[0.98] pointer-coarse:min-h-9',
					live
						? 'border-tone-success-border bg-tone-success-bg text-tone-success-text'
						: 'border-border bg-card text-muted-foreground hover:bg-surface-hover hover:text-foreground'
				)}
			>
				<span
					class={cn(
						'size-2 rounded-full',
						live ? 'animate-pulse bg-success motion-reduce:animate-none' : 'bg-muted-foreground/50'
					)}
				></span>
				<span>{live ? t('logLive') : t('logPaused')}</span>
			</button>
		{/if}

		{#if on_refresh !== undefined}
			<button
				type="button"
				class="grid size-8 shrink-0 place-items-center rounded-sm border border-border bg-card text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground active:scale-[0.98] disabled:opacity-45 pointer-coarse:min-h-9 pointer-coarse:min-w-9"
				aria-label={t('logRefresh')}
				title={t('logRefresh')}
				disabled={loading}
				data-log-refresh
				onclick={on_refresh}
			>
				<Icon icon="lucide:refresh-cw" class={cn('size-3.5', loading && 'animate-spin')} />
			</button>
		{/if}

		{#if trailing !== undefined}
			<div class="flex shrink-0 items-center gap-1.5">{@render trailing()}</div>
		{/if}

		<Popover.Root bind:open={optionsOpen}>
			<Popover.Trigger>
				{#snippet child({ props })}
					<button
						{...props}
						type="button"
						class="grid size-8 shrink-0 place-items-center rounded-sm border border-border bg-card text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground active:scale-[0.98] pointer-coarse:min-h-9 pointer-coarse:min-w-9"
						aria-label={t('logOptions')}
						title={t('logOptions')}
						data-log-options
					>
						<Icon icon="lucide:ellipsis-vertical" class="size-3.5" />
					</button>
				{/snippet}
			</Popover.Trigger>
			<Popover.Content
				align="end"
				class="flex w-56 max-w-[calc(100vw-1rem)] flex-col gap-2.5 p-2.5 text-xs"
			>
				<div class="flex flex-col gap-1">
					<span class="text-micro font-medium text-muted-foreground">{t('logTimeFormat')}</span>
					<div class="grid grid-cols-1 gap-0.5">
						{#each [['compact', t('logTimeCompact')], ['relative', t('logTimeRelative')], ['utc', t('logTimeUtc')]] as const as [val, label] (val)}
							<button
								type="button"
								class={cn(
									'flex items-center justify-between rounded-sm px-2 py-1 text-left transition-colors hover:bg-surface-hover pointer-coarse:min-h-9',
									timeFormat === val && 'bg-surface-active font-medium text-foreground'
								)}
								onclick={() => (timeFormat = val)}
							>
								<span>{label}</span>
								{#if timeFormat === val}<Icon
										icon="lucide:check"
										class="size-3 text-foreground"
									/>{/if}
							</button>
						{/each}
					</div>
				</div>

				<div class="flex flex-col gap-1 border-t border-border pt-2">
					<span class="text-micro font-medium text-muted-foreground">{t('logLineWrap')}</span>
					<div class="grid grid-cols-2 gap-1">
						<button
							type="button"
							class={cn(
								'rounded-sm border border-border px-2 py-1 text-center transition-colors hover:bg-surface-hover pointer-coarse:min-h-9',
								!wrapLines && 'bg-surface-active font-medium text-foreground'
							)}
							onclick={() => (wrapLines = false)}>{t('logWrapSingle')}</button
						>
						<button
							type="button"
							class={cn(
								'rounded-sm border border-border px-2 py-1 text-center transition-colors hover:bg-surface-hover pointer-coarse:min-h-9',
								wrapLines && 'bg-surface-active font-medium text-foreground'
							)}
							onclick={() => (wrapLines = true)}>{t('logWrapMulti')}</button
						>
					</div>
				</div>

				<div class="flex flex-col gap-1 border-t border-border pt-2">
					<span class="text-micro font-medium text-muted-foreground">{t('logSortOrder')}</span>
					<div class="grid grid-cols-2 gap-1">
						<button
							type="button"
							class={cn(
								'rounded-sm border border-border px-2 py-1 text-center transition-colors hover:bg-surface-hover pointer-coarse:min-h-9',
								sortOrder === 'newest' && 'bg-surface-active font-medium text-foreground'
							)}
							onclick={() => (sortOrder = 'newest')}>{t('logSortNewest')}</button
						>
						<button
							type="button"
							class={cn(
								'rounded-sm border border-border px-2 py-1 text-center transition-colors hover:bg-surface-hover pointer-coarse:min-h-9',
								sortOrder === 'oldest' && 'bg-surface-active font-medium text-foreground'
							)}
							onclick={() => (sortOrder = 'oldest')}>{t('logSortOldest')}</button
						>
					</div>
				</div>

				<div class="flex flex-col gap-0.5 border-t border-border pt-2">
					<span class="mb-0.5 text-micro font-medium text-muted-foreground">{t('logExport')}</span>
					<button
						type="button"
						class="flex items-center gap-2 rounded-sm px-2 py-1 text-left transition-colors hover:bg-surface-hover pointer-coarse:min-h-9"
						onclick={copyJsonl}
					>
						<Icon icon="lucide:copy" class="size-3.5 text-muted-foreground" />
						<span>{t('logCopyJsonl')}</span>
					</button>
					<button
						type="button"
						class="flex items-center gap-2 rounded-sm px-2 py-1 text-left transition-colors hover:bg-surface-hover pointer-coarse:min-h-9"
						onclick={downloadJsonl}
					>
						<Icon icon="lucide:download" class="size-3.5 text-muted-foreground" />
						<span>{t('logDownloadJsonl')}</span>
					</button>
					<button
						type="button"
						class="flex items-center gap-2 rounded-sm px-2 py-1 text-left transition-colors hover:bg-surface-hover pointer-coarse:min-h-9"
						onclick={downloadCsv}
					>
						<Icon icon="lucide:file-spreadsheet" class="size-3.5 text-muted-foreground" />
						<span>{t('logDownloadCsv')}</span>
					</button>
				</div>
			</Popover.Content>
		</Popover.Root>
	</div>

	<!-- Active filter chips strip (rendered only when filters are active) -->
	{#if filter !== undefined && activeFilterRows.length > 0}
		<div
			class="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-muted/20 px-2.5 py-1.5 text-xs"
			data-log-filter-chips
		>
			{#each filter.view.rows as node, i (i)}
				{#if complete(node)}
					<span
						class="inline-flex max-w-full items-center gap-1 rounded-sm border border-border bg-card px-2 py-0.5 text-xs"
						data-filter-chip
					>
						<FilterSummary
							parts={nodeParts(
								filter.catalog,
								filter.model,
								node,
								fieldWords,
								undefined,
								opWords,
								locale,
								filterCopy
							)}
						/>
						<button
							type="button"
							class="hit-expand [--hit-target:0px] text-muted-foreground transition-colors hover:text-foreground active:text-foreground"
							aria-label={msg(words, 'view.removeFilter')}
							onclick={() => filter.view.setRows(filter.view.rows.filter((_, idx) => idx !== i))}
						>
							×
						</button>
					</span>
				{/if}
			{/each}
			<button
				type="button"
				class="hit-expand [--hit-target:0px] text-xs text-muted-foreground transition-colors hover:text-foreground active:text-foreground"
				onclick={() => filter.view.clear()}
			>
				{msg(words, 'view.clearAll')}
			</button>
		</div>
	{/if}

	{#if error !== null && error !== ''}
		<p
			role="alert"
			class="shrink-0 border-b border-tone-destructive-border bg-tone-destructive-bg px-3 py-1.5 text-xs text-tone-destructive-text"
		>
			{error}
		</p>
	{/if}

	<!-- Optional 28px client-side loaded-page time-density strip -->
	{#if histogram && buckets.length > 0}
		{@const firstBucket = buckets[0]}
		{@const lastBucket = buckets[buckets.length - 1]}
		{@const densityLabel = t('logDensityLabel').replace('{n}', String(displayRows.length))}
		<div
			class="flex h-7 shrink-0 items-end gap-2 border-b border-border bg-muted/15 px-2.5 py-1"
			title={densityLabel}
			aria-label={densityLabel}
			data-log-density
		>
			{#if firstBucket !== undefined}
				<span class="shrink-0 font-mono text-micro tabular-nums text-muted-foreground">
					{densityTick(firstBucket.start)}
				</span>
			{/if}
			<div class="flex h-full min-w-0 flex-1 items-end gap-px">
				{#each buckets as bucket, i (i)}
					{@const pct =
						bucket.total === 0 ? 0 : Math.max(16, Math.round((bucket.total / maxBucket) * 100))}
					{@const barClass =
						bucket.error > 0
							? 'bg-destructive/75'
							: bucket.warn > 0
								? 'bg-warning/80'
								: 'bg-muted-foreground/35'}
					<div class="flex h-full flex-1 items-end">
						{#if bucket.total > 0}
							<div
								class={cn('w-full rounded-t-[1px]', barClass)}
								style:height="{pct}%"
								title="{densityTick(bucket.start)}–{densityTick(bucket.end)}: {bucket.total}"
							></div>
						{/if}
					</div>
				{/each}
			</div>
			{#if lastBucket !== undefined}
				<span class="shrink-0 font-mono text-micro tabular-nums text-muted-foreground">
					{densityTick(lastBucket.end)}
				</span>
			{/if}
		</div>
	{/if}

	<!-- Main body: scrollable log stream + wide right-docked inspector -->
	<div class="relative flex min-h-0 flex-1 overflow-hidden">
		<div class="relative flex min-h-0 min-w-0 flex-1 flex-col">
			{#if bufferedCount > 0}
				<button
					type="button"
					onclick={flushBuffered}
					data-log-buffered
					class="absolute top-9 left-1/2 z-20 inline-flex h-7 -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-popover px-3 font-mono text-xs font-medium text-foreground shadow-deep transition-colors hover:bg-surface-hover active:scale-[0.98] pointer-coarse:min-h-9"
				>
					<span>{t('logNewCount').replace('{n}', String(bufferedCount))}</span>
					<span aria-hidden="true">{sortOrder === 'newest' ? '↑' : '↓'}</span>
				</button>
			{/if}

			<div
				bind:this={viewportEl}
				onscroll={handleViewportScroll}
				role="log"
				aria-live="off"
				class="min-h-0 flex-1 overflow-auto [overflow-anchor:none]"
				data-log-viewport
			>
				{#if !stacked}
					<!-- Sticky compact column header -->
					<div
						class="sticky top-0 z-10 grid h-7 items-center gap-x-2.5 border-b border-border bg-muted/40 px-2.5 text-micro font-medium text-muted-foreground backdrop-blur-xs"
						style:grid-template-columns={gridTemplate}
						data-log-header
					>
						<span>{t('logColTime')}</span>
						<span>{t('logColLevel')}</span>
						{#each visibleColumns as col (col.key)}
							<span class="truncate">{col.label}</span>
						{/each}
						<span>{t('logColMessage')}</span>
					</div>
				{/if}

				{#if displayRows.length === 0}
					<div class="p-4">
						{#if empty !== undefined}
							{@render empty()}
						{:else}
							<EmptyState variant="inset" icon="history" title={t('logEmpty')} />
						{/if}
					</div>
				{:else}
					<div {@attach win.anchor} data-log-rows>
						{#if win.before > 0}
							<div aria-hidden="true" style:height="{win.before}px"></div>
						{/if}
						{#each win.slice(displayRows) as row (row.id)}
							{@const tone = toneOf(row)}
							{@const tag = tagOf(row)}
							{@const ts = formatLogTime(row.at, timeFormat, locale, nowMs)}
							{@const isSelected = selectedId === row.id}
							<div {@attach win.measure(row.id)}>
								{#if stacked}
									<button
										type="button"
										data-log-level={row.level}
										data-log-tone={tone}
										data-log-selected={isSelected ? 'true' : undefined}
										data-log-stacked="true"
										aria-expanded={isSelected}
										onclick={() => (selectedId = isSelected ? null : row.id)}
										class={cn(
											'flex w-full flex-col gap-0.5 border-b border-border/50 px-2.5 py-2 text-left font-mono text-xs leading-5 tabular-nums transition-colors active:bg-surface-active/70 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11',
											ROW_TONE[tone],
											isSelected && 'bg-surface-active'
										)}
									>
										<span class="flex w-full min-w-0 items-center gap-2 text-micro">
											<time
												datetime={ts.iso}
												title={ts.title}
												class="shrink-0 whitespace-nowrap text-muted-foreground"
											>
												{ts.time}
											</time>
											<span class={cn('shrink-0 font-semibold uppercase', TAG_TONE[tone])}
												>{tag}</span
											>
											{#if row.source || row.event}
												<span class="min-w-0 flex-1 truncate text-muted-foreground">
													{row.event ?? row.source}
												</span>
											{/if}
											{#if row.count !== undefined && row.count > 1}
												<span
													class="ml-auto shrink-0 rounded-sm bg-muted px-1 text-micro text-muted-foreground"
												>
													({row.count})
												</span>
											{/if}
										</span>
										<span
											class={cn(
												'w-full min-w-0 text-foreground',
												wrapLines ? 'break-words whitespace-pre-wrap' : 'line-clamp-2 break-words'
											)}
										>
											{#each logPreview(row.message) as token, idx (idx)}<span
													class={token.cls || undefined}>{token.text}</span
												>{/each}
										</span>
									</button>
								{:else}
									<button
										type="button"
										data-log-level={row.level}
										data-log-tone={tone}
										data-log-selected={isSelected ? 'true' : undefined}
										aria-expanded={isSelected}
										onclick={() => (selectedId = isSelected ? null : row.id)}
										style:grid-template-columns={gridTemplate}
										class={cn(
											'grid w-full items-start gap-x-2.5 border-b border-border/50 px-2.5 py-1 text-left font-mono text-xs leading-5 tabular-nums transition-colors active:bg-surface-active/70 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-9 pointer-coarse:items-center',
											ROW_TONE[tone],
											isSelected && 'bg-surface-active'
										)}
									>
										<time datetime={ts.iso} title={ts.title} class="whitespace-nowrap">
											{#if ts.date !== ''}<span class="mr-1.5 text-muted-foreground">{ts.date}</span
												>{/if}<span class="text-foreground">{ts.time}</span>
										</time>
										<span class={cn('font-medium uppercase', TAG_TONE[tone])}>{tag}</span>
										{#each visibleColumns as col (col.key)}
											<span
												class="truncate text-muted-foreground"
												title={columnValue(row, col.key)}
											>
												{columnValue(row, col.key)}
											</span>
										{/each}
										<span class="flex min-w-0 items-start gap-1.5">
											<span
												class={cn(
													'min-w-0 flex-1 text-foreground',
													wrapLines ? 'break-words whitespace-pre-wrap' : 'truncate'
												)}
											>
												{#each logPreview(row.message) as token, idx (idx)}<span
														class={token.cls || undefined}>{token.text}</span
													>{/each}
											</span>
											{#if row.count !== undefined && row.count > 1}
												<span
													class="shrink-0 rounded-sm bg-muted px-1 text-micro text-muted-foreground"
												>
													({row.count})
												</span>
											{/if}
										</span>
									</button>
								{/if}

								{#if !wide && isSelected}
									<LogInspector
										{ctx}
										entry={row}
										inline
										can_prev={selectedIndex > 0}
										can_next={selectedIndex < displayRows.length - 1}
										on_step={stepSelection}
										on_pivot={on_pivot !== undefined || filter !== undefined
											? handlePivot
											: undefined}
										on_close={() => (selectedId = null)}
									/>
								{/if}
							</div>
						{/each}
						{#if win.after > 0}
							<div aria-hidden="true" style:height="{win.after}px"></div>
						{/if}
					</div>

					{#if has_more && on_load_more !== undefined}
						<div class="flex justify-center border-t border-border/60 p-2">
							<button
								type="button"
								disabled={loading_more}
								data-log-load-more
								onclick={on_load_more}
								class="inline-flex h-7 items-center gap-1.5 rounded-sm border border-border bg-card px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground active:scale-[0.98] disabled:opacity-45 pointer-coarse:min-h-9"
							>
								{#if loading_more}
									<Icon icon="lucide:loader-circle" class="size-3 animate-spin" />
								{/if}
								<span>{t('logLoadOlder')}</span>
							</button>
						</div>
					{/if}
				{/if}
			</div>
		</div>

		{#if wide && selectedEntry !== null}
			<LogInspector
				{ctx}
				entry={selectedEntry}
				can_prev={selectedIndex > 0}
				can_next={selectedIndex < displayRows.length - 1}
				on_step={stepSelection}
				on_pivot={on_pivot !== undefined || filter !== undefined ? handlePivot : undefined}
				on_close={() => (selectedId = null)}
			/>
		{/if}
	</div>
</div>
