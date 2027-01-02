<!--
@component
Flush indented nested table for `<Table>` `row_detail` bands: zero outer padding, radius or card border,
quiet recessed header, sibling column width alignment and single-leader horizontal scroll sync.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';

	/** One column inside `<NestedTable>`. */
	export type NestedTableColumn<R = Record<string, unknown>> = {
		/** Stable column key used to align widths across sibling nested tables. */
		readonly key: string;
		/** Column heading text. */
		readonly label: string;
		/** `'end'` right-aligns in monospace tabular figures. */
		readonly align?: 'start' | 'end';
		/** Optional fixed column width in pixels. */
		readonly width?: number;
		/** Maximum auto-measured width in pixels (default `280`). */
		readonly max_width?: number;
		/** Minimum auto-measured width in pixels (default `48`). */
		readonly min_width?: number;
		/** Use monospace tabular figures even when left-aligned. */
		readonly mono?: boolean;
		/** Cell renderer snippet. */
		readonly cell: Snippet<[{ readonly row: R; readonly index: number }]>;
	};

	/** Props for `<NestedTable>`. */
	export type NestedTableProps<R = Record<string, unknown>> = {
		/** Ordered column definitions. */
		readonly columns: readonly NestedTableColumn<R>[];
		/** Child rows to display. */
		readonly rows: readonly R[];
		/** Stable key per row (defaults to `row.id` when a string/number, else row index). */
		readonly row_key?: (row: R, index: number) => string | number;
		/** Called when a child row is clicked outside interactive controls. */
		readonly on_row_click?: (row: R, event: MouseEvent) => void;
		/** Rows shown before enabling vertical scrolling (default `6`). */
		readonly max_rows?: number;
		/** Left rail indent in pixels (default `16`). */
		readonly indent?: number;
	};
</script>

<script lang="ts" generics="R extends Record<string, unknown>">
	import { onDestroy } from 'svelte';
	import { scrollAffordance } from '../layout/scroll-affordance.svelte.js';
	import {
		create_nested_table_coordinator,
		optional_nested_table_coordinator
	} from './nested-context.svelte.js';

	let {
		columns,
		rows,
		row_key,
		on_row_click,
		max_rows = 6,
		indent = 16
	}: NestedTableProps<R> = $props();

	const parentCoordinator = optional_nested_table_coordinator();
	const coordinator = parentCoordinator ?? create_nested_table_coordinator();
	if (parentCoordinator === undefined) {
		onDestroy(() => coordinator.destroy());
	}

	const keyOf = (row: R, index: number): string | number => {
		if (row_key !== undefined) return row_key(row, index);
		const id = row['id'];
		return typeof id === 'string' || typeof id === 'number' ? id : index;
	};

	const signature = $derived(columns.map((c) => c.key).join('\0'));
	const verticalScroll = $derived(rows.length > max_rows);

	const resolvedWidth = (col: NestedTableColumn<R>): number | undefined => {
		if (col.width !== undefined) return col.width;
		const shared = coordinator.widths[col.key];
		if (shared === undefined) return undefined;
		const minW = col.min_width ?? 48;
		const maxW = col.max_width ?? 280;
		return Math.max(minW, Math.min(maxW, shared));
	};

	const locked = $derived(
		columns.length > 0 && columns.every((col) => resolvedWidth(col) !== undefined)
	);
	const totalWidth = $derived(columns.reduce((sum, col) => sum + (resolvedWidth(col) ?? 0), 0));

	let scrollEl = $state.raw<HTMLDivElement | null>(null);
	let tableEl = $state.raw<HTMLTableElement | null>(null);
	let canScrollX = $state(false);
	let thumbWidth = $state(0);
	let thumbOffset = $state(0);
	let scrub = $state<'idle' | 'scrolling' | 'dragging'>('idle');
	let scrollHideTimer: ReturnType<typeof setTimeout> | null = null;

	// The thumb shows only while the pointer is here or the table scrolls, so it is measured then. Measured on
	// mount, a page of open rows would be laid out again for every one of them.
	const syncThumb = () => {
		const el = scrollEl;
		if (el === null) return;
		const maxX = Math.max(0, el.scrollWidth - el.clientWidth);
		const overflow = maxX > 1;
		canScrollX = overflow;
		if (!overflow) {
			thumbWidth = 0;
			thumbOffset = 0;
			return;
		}
		const trackW = Math.max(0, el.clientWidth - 16);
		const w = Math.max(36, Math.round(trackW * (el.clientWidth / el.scrollWidth)));
		const maxOffset = Math.max(0, trackW - w);
		thumbWidth = w;
		thumbOffset = maxX > 0 ? Math.round((el.scrollLeft / maxX) * maxOffset) : 0;
	};

	const bumpScrolling = () => {
		if (scrub !== 'dragging') scrub = 'scrolling';
		if (scrollHideTimer !== null) clearTimeout(scrollHideTimer);
		scrollHideTimer = setTimeout(() => {
			if (scrub === 'scrolling') scrub = 'idle';
			scrollHideTimer = null;
		}, 500);
	};

	onDestroy(() => {
		if (scrollHideTimer !== null) clearTimeout(scrollHideTimer);
	});

	// Measure natural column widths while this table is still rendered unlocked (`w-max`) in the DOM, where the
	// browser has just laid it out (the coordinator's observer), never during the mount. Checking the DOM attribute
	// rather than reactive `locked` ensures every sibling laid out in the same frame contributes its natural widths
	// before the coordinator locks all of them at once.
	let measuredToken = '';
	const measureToken = $derived(
		`${coordinator.epoch}|${signature}|${rows.map((r, i) => String(keyOf(r, i))).join(',')}`
	);

	$effect(() => {
		const tbl = tableEl;
		const token = measureToken;
		const cols = columns;
		if (tbl === null || cols.length === 0 || rows.length === 0) return;
		if (token === measuredToken) return;
		return coordinator.measure(tbl, () =>
			token === measuredToken ? null : naturalWidths(tbl, token, cols)
		);
	});

	function naturalWidths(
		tbl: HTMLTableElement,
		token: string,
		cols: readonly NestedTableColumn<R>[]
	): Record<string, number> | null {
		measuredToken = token;
		if (tbl.hasAttribute('data-nested-locked')) return null;
		const measured: Record<string, number> = {};
		const ths = tbl.querySelectorAll<HTMLElement>(':scope > thead > tr > th[data-nested-col]');
		const trs = tbl.querySelectorAll<HTMLTableRowElement>(':scope > tbody > tr');
		cols.forEach((col, ci) => {
			if (col.width !== undefined) {
				measured[col.key] = col.width;
				return;
			}
			const minW = col.min_width ?? 48;
			const maxW = col.max_width ?? 280;
			let best = 0;
			const th = ths[ci];
			if (th !== undefined) {
				best = Math.max(best, Math.ceil(th.getBoundingClientRect().width));
			}
			for (const tr of trs) {
				const td = tr.children[ci];
				if (td instanceof HTMLElement) {
					best = Math.max(best, Math.ceil(td.getBoundingClientRect().width));
				}
			}
			if (best > 0) {
				measured[col.key] = Math.max(minW, Math.min(maxW, best));
			}
		});
		return measured;
	}

	// Register this scrollport with the parent coordinator for single-leader horizontal sync.
	$effect(() => {
		const el = scrollEl;
		const sig = signature;
		if (el === null) return;
		const unregister = coordinator.register_scroller(sig, el);
		const onWheel = (e: WheelEvent) => {
			if (Math.abs(e.deltaX) > 0 || e.shiftKey) coordinator.claim_leader(sig, el);
		};
		const onInteract = () => coordinator.claim_leader(sig, el);
		el.addEventListener('wheel', onWheel, { passive: true });
		el.addEventListener('pointerdown', onInteract, { passive: true });
		el.addEventListener('touchstart', onInteract, { passive: true });
		return () => {
			el.removeEventListener('wheel', onWheel);
			el.removeEventListener('pointerdown', onInteract);
			el.removeEventListener('touchstart', onInteract);
			unregister();
		};
	});

	function handleRowClick(row: R, event: MouseEvent) {
		if (on_row_click === undefined) return;
		if (
			event.target instanceof Element &&
			event.target.closest('a, button, input, select, textarea, label, [role=button]')
		) {
			return;
		}
		const sel =
			event.currentTarget instanceof Element
				? event.currentTarget.ownerDocument.getSelection()
				: null;
		if (sel && !sel.isCollapsed && sel.toString() !== '') return;
		on_row_click(row, event);
	}

	function handleThumbPointerDown(event: PointerEvent) {
		const el = scrollEl;
		const target = event.currentTarget;
		if (el === null || !(target instanceof HTMLElement) || event.button !== 0) return;
		event.preventDefault();
		event.stopPropagation();
		const sig = signature;
		coordinator.claim_leader(sig, el);
		scrub = 'dragging';
		target.setPointerCapture(event.pointerId);
		const startX = event.clientX;
		const startScroll = el.scrollLeft;
		const maxX = Math.max(1, el.scrollWidth - el.clientWidth);
		const trackW = Math.max(1, el.clientWidth - 16);
		const currentThumbW = Math.max(36, Math.round(trackW * (el.clientWidth / el.scrollWidth)));
		const maxOffset = Math.max(1, trackW - currentThumbW);

		const onMove = (ev: PointerEvent) => {
			const delta = ev.clientX - startX;
			const nextScroll = Math.max(0, Math.min(maxX, startScroll + (delta / maxOffset) * maxX));
			coordinator.scrub_to(sig, el, nextScroll);
		};
		const onUp = () => {
			scrub = 'idle';
			target.removeEventListener('pointermove', onMove);
			target.removeEventListener('pointerup', onUp);
			target.removeEventListener('pointercancel', onUp);
		};
		target.addEventListener('pointermove', onMove);
		target.addEventListener('pointerup', onUp);
		target.addEventListener('pointercancel', onUp);
	}
</script>

{#if rows.length > 0}
	<div
		class={['relative min-w-0', indent > 0 && 'pl-[var(--nested-indent)] max-sm:pl-2']}
		style={indent > 0 ? `--nested-indent:${indent}px` : undefined}
		data-nested-table-wrap
	>
		<div
			class={[
				'group/nested border-border relative min-w-0 bg-[color-mix(in_oklab,var(--color-background)_48%,var(--color-card))] transition-colors [[data-parent-selected]_&]:bg-[color-mix(in_oklab,var(--color-brand)_9%,var(--color-card))] [[data-parent-selected]_&]:border-l-[color-mix(in_oklab,var(--color-brand)_42%,var(--color-border))]',
				indent > 0 && 'border-l'
			]}
			data-nested-rail
			role="presentation"
			onpointerenter={syncThumb}
			data-can-scroll-x={canScrollX || undefined}
			data-scrolling={scrub !== 'idle' || undefined}
		>
			<div
				bind:this={scrollEl}
				data-layout="scroll"
				data-scroll-size="content"
				data-nested-scroll
				{@attach scrollAffordance()}
				class={[
					'min-w-0 overflow-x-auto overscroll-y-auto',
					verticalScroll ? 'overflow-y-auto' : 'overflow-y-hidden'
				]}
				style={verticalScroll ? `max-height:${24 + max_rows * 30 + 10}px` : undefined}
				onscroll={() => {
					syncThumb();
					if (scrollEl !== null && coordinator.on_scroll(signature, scrollEl)) {
						bumpScrolling();
					}
				}}
			>
				<table
					bind:this={tableEl}
					data-nested-table
					data-nested-locked={locked || undefined}
					class={[
						'border-separate border-spacing-0 text-xs [overflow-wrap:normal]',
						locked ? 'min-w-full table-fixed' : 'w-max'
					]}
					style={locked ? `width:${totalWidth}px` : undefined}
				>
					{#if locked}
						<colgroup>
							{#each columns as col (col.key)}
								<col style={`width:${resolvedWidth(col)}px`} />
							{/each}
							<col data-nested-filler />
						</colgroup>
					{/if}
					<thead class={verticalScroll ? 'sticky top-0 z-10' : undefined}>
						<tr>
							{#each columns as col (col.key)}
								<th
									data-nested-col={col.key}
									class={[
										'border-border/50 text-muted-foreground/80 h-6 border-b bg-[color-mix(in_oklab,var(--color-background)_48%,var(--color-card))] px-3 py-0 align-middle text-micro font-medium whitespace-nowrap transition-colors select-none [[data-parent-selected]_&]:border-b-[color-mix(in_oklab,var(--color-brand)_18%,var(--color-border))] [[data-parent-selected]_&]:bg-[color-mix(in_oklab,var(--color-brand)_9%,var(--color-card))]',
										col.align === 'end' ? 'text-right' : 'text-left'
									]}
								>
									<span class="block truncate">{col.label}</span>
								</th>
							{/each}
							{#if locked}
								<th
									aria-hidden="true"
									data-nested-filler
									class="border-border/50 h-6 border-b bg-[color-mix(in_oklab,var(--color-background)_48%,var(--color-card))] p-0 transition-colors [[data-parent-selected]_&]:border-b-[color-mix(in_oklab,var(--color-brand)_18%,var(--color-border))] [[data-parent-selected]_&]:bg-[color-mix(in_oklab,var(--color-brand)_9%,var(--color-card))]"
								></th>
							{/if}
						</tr>
					</thead>
					<tbody>
						{#each rows as row, index (keyOf(row, index))}
							<tr
								class={[
									'group/nested-row transition-colors',
									on_row_click !== undefined && 'cursor-pointer'
								]}
								onclick={(event) => handleRowClick(row, event)}
							>
								{#each columns as col, ci (col.key)}
									{@const maxW = col.width ?? col.max_width ?? 280}
									<td
										data-nested-cell={col.key}
										class={[
											'border-border/35 text-foreground h-7.5 min-h-7.5 border-b px-3 py-0 align-middle whitespace-nowrap transition-colors pointer-coarse:h-10 pointer-coarse:min-h-10 group-last/nested-row:border-b-0 group-hover/nested-row:bg-[color-mix(in_oklab,var(--color-muted)_55%,var(--color-background))] [[data-parent-selected]_&]:border-b-[color-mix(in_oklab,var(--color-brand)_14%,var(--color-border))] [[data-parent-selected]_&]:bg-[color-mix(in_oklab,var(--color-brand)_9%,var(--color-card))] [[data-parent-selected]_&]:group-hover/nested-row:bg-[color-mix(in_oklab,var(--color-brand)_14%,var(--color-card))]',
											(col.align === 'end' || col.mono === true) && 'font-mono tabular-nums',
											col.align === 'end' && 'text-right',
											ci === 0 &&
												'group-hover/nested-row:shadow-[inset_2px_0_0_0_var(--color-muted-foreground)] [[data-parent-selected]_&]:group-hover/nested-row:shadow-[inset_2px_0_0_0_var(--color-brand)]'
										]}
										style={!locked ? `max-width:${maxW}px` : undefined}
									>
										<div class="truncate">
											{@render col.cell({ row, index })}
										</div>
									</td>
								{/each}
								{#if locked}
									<td
										aria-hidden="true"
										data-nested-filler
										class="border-border/35 h-7.5 min-h-7.5 border-b p-0 transition-colors pointer-coarse:h-10 pointer-coarse:min-h-10 group-last/nested-row:border-b-0 group-hover/nested-row:bg-[color-mix(in_oklab,var(--color-muted)_55%,var(--color-background))] [[data-parent-selected]_&]:border-b-[color-mix(in_oklab,var(--color-brand)_14%,var(--color-border))] [[data-parent-selected]_&]:bg-[color-mix(in_oklab,var(--color-brand)_9%,var(--color-card))] [[data-parent-selected]_&]:group-hover/nested-row:bg-[color-mix(in_oklab,var(--color-brand)_14%,var(--color-card))]"
									></td>
								{/if}
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			{#if canScrollX}
				<div
					data-nested-hscroll-track
					data-dragging={scrub === 'dragging' || undefined}
					aria-hidden="true"
					class={[
						'pointer-events-none absolute inset-x-0 bottom-0 z-10 h-2 transition-opacity duration-150 motion-reduce:transition-none',
						scrub !== 'idle'
							? 'pointer-events-auto opacity-100'
							: 'opacity-0 group-hover/nested:pointer-events-auto group-hover/nested:opacity-100'
					]}
				>
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<div
						data-nested-hscroll-thumb
						onpointerdown={handleThumbPointerDown}
						class={[
							'bg-border hover:bg-muted-foreground/65 absolute bottom-0.5 h-1 rounded-full transition-colors duration-150 motion-reduce:transition-none',
							scrub === 'dragging' ? 'bg-muted-foreground/75 cursor-grabbing' : 'cursor-grab'
						]}
						style={`width:${thumbWidth}px;transform:translate3d(${8 + thumbOffset}px,0,0)`}
					></div>
				</div>
			{/if}
		</div>
	</div>
{/if}
