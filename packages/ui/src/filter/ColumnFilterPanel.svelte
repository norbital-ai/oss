<!--
@component
Lazy-loaded per-column quick filter & sort panel opened from a Table column header (`ColumnFilter.svelte`).
Reuses `FilterNode` and `viewState` directly so column filters stay in sync with the toolbar's filter popover and URL.
-->
<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	import type { ModelExposure } from '../kinds/context.js';
	import { fork } from '../effect/index.js';
	import { watch } from '../behaviors/index.js';
	import { words_of } from '../client/context.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { msg } from '../text/messages.js';
	import { defaultColumnFilterPath, nodeTargetsColumn, selectField } from './edit.js';
	import { operatorsFor } from './operators.js';
	import { resolve } from './catalog.js';
	import { complete, isManyScope, type Node as FilterRow } from './node.js';
	import type { ViewState } from './view-state.svelte.js';
	import FilterNode from './FilterNode.svelte';

	let {
		ctx,
		view,
		catalog,
		model,
		field,
		label,
		sortable = false,
		sort_dir = null,
		active = true,
		on_sort
	}: {
		ctx: UiContext;
		view: Pick<ViewState, 'rows' | 'order' | 'offers' | 'offersKey' | 'loadOffers' | 'setRows'>;
		catalog: { readonly [c: string]: ModelExposure };
		model: string;
		field: string;
		label: string;
		sortable?: boolean;
		sort_dir?: 'asc' | 'desc' | null;
		active?: boolean;
		on_sort?: (dir: 'asc' | 'desc' | null) => void;
	} = $props();

	const fuselage = $derived(words_of(ctx));
	const blank: FilterRow = { t: 'cond', path: '', op: 'eq', arg: null };

	watch(
		() => [active, view, view.offersKey],
		() => {
			if (active) fork(view.loadOffers());
		}
	);

	const initialTarget = $derived(defaultColumnFilterPath(catalog, model, field));
	const makeFreshNode = (): FilterRow => {
		if (initialTarget === null) return blank;
		const next = selectField(
			catalog,
			model,
			blank,
			initialTarget.path,
			initialTarget.many,
			view.offers
		);
		// On text/sequence columns, default quick column filtering to "contains" (`like`) so partial codes/names match immediately.
		if (next.t === 'cond') {
			const resolved = resolve(catalog, model, next.path);
			if (
				resolved?.leaf === 'field' &&
				(resolved.kind.kind === 'text' ||
					(resolved.kind.kind === 'seq' && resolved.kind.pattern !== undefined)) &&
				operatorsFor(view.offers, [], next.path, resolved).some((o) => o.op === 'like')
			) {
				return { ...next, op: 'like' };
			}
		}
		return next;
	};

	const matchingIndices = $derived(
		view.rows.flatMap((row, index) => (nodeTargetsColumn(row, field) ? [index] : []))
	);

	let draftNode = $state<FilterRow>(makeFreshNode());
	let draftTouched = $state(false);
	watch(
		() => [field, model, view.offers.length, matchingIndices.length],
		() => {
			if (matchingIndices.length === 0 && !draftTouched) {
				draftNode = makeFreshNode();
			}
		}
	);

	const primaryIndex = $derived(matchingIndices[0] ?? null);
	const primaryNode = $derived(
		primaryIndex !== null ? (view.rows[primaryIndex] ?? draftNode) : draftNode
	);
	const extraIndices = $derived(matchingIndices.slice(1));
	const hasActiveFilter = $derived(
		matchingIndices.some((i) => {
			const row = view.rows[i];
			return row !== undefined && complete(row);
		})
	);

	function updatePrimary(next: FilterRow) {
		if (primaryIndex !== null) {
			view.setRows(view.rows.map((row, idx) => (idx === primaryIndex ? next : row)));
			return;
		}
		draftNode = next;
		draftTouched = true;
		if (complete(next) || (next.t === 'many' && isManyScope(next) && next.of.length > 0)) {
			view.setRows([...view.rows, next]);
			draftTouched = false;
		}
	}

	function removeAt(index: number | null) {
		if (index !== null) {
			view.setRows(view.rows.filter((_, idx) => idx !== index));
		}
		draftTouched = false;
		draftNode = makeFreshNode();
	}

	function clearColumn() {
		if (matchingIndices.length > 0) {
			const drop = new Set(matchingIndices);
			view.setRows(view.rows.filter((_, idx) => !drop.has(idx)));
		}
		draftTouched = false;
		draftNode = makeFreshNode();
	}

	function addCondition() {
		const next = makeFreshNode();
		view.setRows([...view.rows, next]);
	}
</script>

<div class="flex min-w-0 flex-col gap-2" data-column-filter-panel={field}>
	<header class="flex items-center justify-between gap-2">
		<span class="truncate text-xs font-medium text-foreground">{label}</span>
		{#if matchingIndices.length > 0}
			<button
				type="button"
				class="text-muted-foreground hover:text-foreground shrink-0 rounded-sm px-1.5 py-0.5 text-xs transition-colors hover:bg-muted/60"
				data-column-filter-clear
				onclick={clearColumn}
			>
				{msg(fuselage, 'table.clearColumnFilter')}
			</button>
		{/if}
	</header>

	{#if sortable && on_sort !== undefined}
		<div class="flex items-center gap-1 border-b border-border/70 pb-2" data-column-filter-sort>
			<button
				type="button"
				class={[
					'inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-sm border px-2 text-xs transition-colors',
					sort_dir === 'asc'
						? 'border-brand/50 bg-brand/10 font-medium text-brand-text'
						: 'border-border bg-surface-card text-muted-foreground hover:bg-muted hover:text-foreground'
				]}
				onclick={() => on_sort(sort_dir === 'asc' ? null : 'asc')}
			>
				<Glyph name="up" class="size-3" />
				{msg(fuselage, 'view.asc')}
			</button>
			<button
				type="button"
				class={[
					'inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-sm border px-2 text-xs transition-colors',
					sort_dir === 'desc'
						? 'border-brand/50 bg-brand/10 font-medium text-brand-text'
						: 'border-border bg-surface-card text-muted-foreground hover:bg-muted hover:text-foreground'
				]}
				onclick={() => on_sort(sort_dir === 'desc' ? null : 'desc')}
			>
				<Glyph name="down" class="size-3" />
				{msg(fuselage, 'view.desc')}
			</button>
		</div>
	{/if}

	<div class="compact-controls flex flex-col gap-1.5" data-column-filter-rows>
		<FilterNode
			{ctx}
			node={primaryNode}
			{catalog}
			{model}
			offers={view.offers}
			top
			on_change={updatePrimary}
			on_remove={() => removeAt(primaryIndex)}
		/>
		{#each extraIndices as idx (idx)}
			{@const extra = view.rows[idx]}
			{#if extra !== undefined}
				<FilterNode
					{ctx}
					node={extra}
					{catalog}
					{model}
					offers={view.offers}
					top
					on_change={(next) =>
						view.setRows(view.rows.map((row, rowIdx) => (rowIdx === idx ? next : row)))}
					on_remove={() => removeAt(idx)}
				/>
			{/if}
		{/each}
		{#if hasActiveFilter}
			<button
				type="button"
				class="text-muted-foreground hover:text-foreground self-start text-xs"
				data-column-filter-add
				onclick={addCondition}
			>
				+ {msg(fuselage, 'view.addCondition')}
			</button>
		{/if}
	</div>
</div>

<style>
	.compact-controls :global([role='combobox']),
	.compact-controls :global([data-field-picker]),
	.compact-controls :global(input:not([type='checkbox'])) {
		height: 1.5rem;
		min-height: 1.5rem;
		padding: 0.125rem 0.25rem;
		border: 0;
		border-bottom: 1px dashed var(--color-border);
		border-radius: 0;
		background: transparent;
		box-shadow: none;
	}
	.compact-controls :global([role='combobox']) {
		width: auto;
		max-width: 100%;
	}
	.compact-controls :global([data-field-picker]) {
		width: auto;
		max-width: 14rem;
		height: auto;
	}
	@media (hover: hover) {
		.compact-controls :global([role='combobox']:hover),
		.compact-controls :global([data-field-picker]:hover),
		.compact-controls :global(input:hover) {
			border-bottom-color: var(--color-muted-foreground);
		}
	}
	.compact-controls :global([role='combobox']:focus-visible),
	.compact-controls :global([data-field-picker]:focus-visible),
	.compact-controls :global(input:focus-visible) {
		border-bottom-color: var(--color-primary);
		outline: 2px solid var(--color-ring);
		outline-offset: 1px;
	}
	.compact-controls :global([role='combobox'] svg),
	.compact-controls :global([data-field-picker] > svg) {
		width: 0.625rem;
		height: 0.625rem;
	}
	@media (pointer: coarse) {
		.compact-controls :global([role='combobox']),
		.compact-controls :global([data-field-picker]),
		.compact-controls :global(input:not([type='checkbox'])) {
			min-height: var(--hit-target);
			padding-inline: 0.5rem;
			border: 1px solid var(--color-border-control);
			border-radius: var(--radius-overlay);
			background: var(--color-surface-input);
		}
		.compact-controls :global([role='combobox'] svg),
		.compact-controls :global([data-field-picker] > svg) {
			width: 0.875rem;
			height: 0.875rem;
		}
	}
</style>
