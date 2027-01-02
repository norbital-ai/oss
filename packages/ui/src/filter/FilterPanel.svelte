<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	import { Effect } from 'effect';
	import { fork } from '../effect/index.js';
	// The view popover of `Table` and `Board`: one filter-and-sort toolbar icon. The main control is
	// "Describe what to show…" (when the host can describe); the author's scope read-only, relations by their
	// label; explicit conditions and sort (≤ 4 keys) stay in a collapsed accordion when a describer is available.
	import type { ModelExposure } from '../kinds/context.js';
	import Icon from '../primitives/icon/iconify.svelte';
	import Combobox from '../primitives/combobox/combobox.svelte';
	import { cn } from '../primitives/utils.js';
	import type { DescribeStep, Json } from '../client/contract.js';
	import { fuselage_of, optional_fuselage_of, words_of } from '../client/context.js';
	import { fromWhere } from './where.js';
	import {
		fieldHumanizer,
		filterText,
		localizedOp,
		nodeParts,
		pathLabel,
		sortText,
		type Part
	} from './text.js';
	import { ORDER_MAX_KEYS, type SortKey } from './order.js';
	import { pathOf } from './catalog.js';
	import { matchFieldByLabel, selectField } from './edit.js';
	import { complete, type Node as FilterRow } from './node.js';
	import FilterNode from './FilterNode.svelte';
	import AddFilter from './AddFilter.svelte';
	import FilterSummary from './FilterSummary.svelte';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { record_labels } from '../record/labels.svelte.js';
	import { humanize, msg } from '../text/messages.js';
	import type { ViewState } from './view-state.svelte.js';
	import type { FilterCapabilities, FilterVariables } from './operators.js';
	import { create_disclosure, disclosure_slide, watch } from '../behaviors/index.js';

	let {
		ctx,
		view,
		catalog,
		model,
		author,
		sortable,
		groupable,
		groupBy = null,
		onGroupBy,
		active = true,
		expanded,
		readonly = false,
		variables,
		capabilities
	}: {
		ctx: UiContext;
		view: Pick<
			ViewState,
			| 'rows'
			| 'order'
			| 'offers'
			| 'offersKey'
			| 'loadOffers'
			| 'notice'
			| 'setRows'
			| 'setOrder'
			| 'clear'
			| 'describe'
		> & {
			readonly describeError?: string | null;
			readonly describeSteps?: readonly DescribeStep[];
		};
		catalog: { readonly [c: string]: ModelExposure };
		model: string;
		/** The author's `where`: shown, never removable. */
		author?: Json;
		sortable: readonly string[];
		/** Columns eligible for section grouping inside the popover. */
		groupable?: readonly { readonly field: string; readonly label: string }[];
		/** Active grouping field, or `null` when ungrouped. */
		groupBy?: string | null;
		/** Called when the viewer changes or clears the grouping field. */
		onGroupBy?: (field: string | null) => void;
		active?: boolean;
		expanded?: boolean;
		readonly?: boolean;
		variables?: FilterVariables;
		capabilities?: FilterCapabilities;
	} = $props();
	const fuselage = $derived(words_of(ctx));
	const kinds = $derived(ctx.ui.kinds);
	const named = record_labels(
		() => fuselage_of(ctx),
		() => kinds.catalog ?? catalog
	);
	let text = $state('');
	let describeState = $state<'idle' | 'applying' | 'applied' | 'failed'>('idle');
	let builderOpen = $state<boolean | null>(null);
	const timeline = create_disclosure();
	const steps = $derived(view.describeSteps ?? []);
	const currentStep = $derived(
		[...steps].reverse().find((step) => step.status === 'running') ?? steps.at(-1)
	);
	watch(
		() => [active, view, view.offersKey],
		() => {
			if (active && !readonly) fork(view.loadOffers());
		}
	);
	const blank: FilterRow = { t: 'cond', path: '', op: 'eq', arg: null };
	// the badge counts what applies: an incomplete row (a field, no value yet) is not sent
	const describes = $derived(
		capabilities?.describe !== false && optional_fuselage_of(ctx)?.describe !== undefined
	);
	const detailsOpen = $derived(builderOpen ?? expanded ?? !describes);
	const fieldWords = $derived(fieldHumanizer(fuselage));
	const filterCopy = $derived(filterText(fuselage));
	/** The catalogue's words for an operator on a path, localized when the viewer's locale overrides English. */
	const opWords = (op: string, path: string, r?: import('./catalog.js').Resolved | null) => {
		const offered = view.offers.find((o) => o.op === op && pathOf(o.path).endsWith(path))?.opLabel;
		const translated = localizedOp(fuselage, op, r ?? null);
		return fuselage.locale.toLowerCase().startsWith('en') ? (offered ?? translated) : translated;
	};
	const authorParts = $derived.by((): Part[] | null => {
		if (author === undefined || author === null) return null;
		const rows = fromWhere(catalog, model, author, model, '', variables);
		return rows === null
			? [{ role: 'value', text: JSON.stringify(author) }]
			: rows.flatMap((n, i) => [
					...(i === 0 ? [] : [{ role: 'join' as const, text: filterCopy.and ?? 'and' }]),
					...nodeParts(catalog, model, n, fieldWords, named, opWords, fuselage.locale, filterCopy)
				]);
	});
	const setRow = (i: number, n: FilterRow) =>
		view.setRows(view.rows.map((x, j) => (j === i ? n : x)));
	const setKey = (i: number, k: SortKey) =>
		view.setOrder(view.order.map((x, j) => (j === i ? k : x)));
	const move = (i: number, d: -1 | 1) => {
		const o = [...view.order];
		const selected = o[i],
			neighbor = o[i + d];
		if (selected === undefined || neighbor === undefined) return;
		[o[i], o[i + d]] = [neighbor, selected];
		view.setOrder(o);
	};
	function addSort(): void {
		const field = sortable.find((f) => !view.order.some((o) => o.field === f));
		if (field !== undefined) view.setOrder([...view.order, { field, dir: 'asc' }]);
	}
	function describe(e?: Event) {
		e?.preventDefault();
		if (describeState === 'applying' || text.trim() === '') return;
		// Typing a bare field or relation name (e.g. "业务员" / "Owner") opens a ready condition row for that field
		// instead of failing natural-language description parsing.
		const matched = matchFieldByLabel(catalog, model, text, fieldWords);
		if (matched !== null) {
			const hasIncomplete = view.rows.some(
				(row) =>
					!complete(row) &&
					((row.t === 'cond' && row.path === matched.path) ||
						(row.t === 'many' && row.rel === matched.path))
			);
			if (!hasIncomplete) {
				const next = selectField(
					catalog,
					model,
					blank,
					matched.path,
					matched.many,
					view.offers,
					[],
					variables,
					capabilities?.strict_operators === true
				);
				view.setRows([...view.rows, next]);
			}
			builderOpen = true;
			text = '';
			describeState = 'idle';
			timeline.hide();
			return;
		}
		describeState = 'applying';
		timeline.hide();
		fork(
			view.describe(text).pipe(
				Effect.tap((value) =>
					Effect.sync(() => {
						describeState = value ? 'applied' : 'failed';
					})
				),
				Effect.onInterrupt(() =>
					Effect.sync(() => {
						if (describeState === 'applying') describeState = 'idle';
					})
				)
			)
		);
	}
</script>

<div class="flex min-w-0 flex-col gap-2.5" data-filter-panel>
	<header class="flex items-center gap-2" data-view-header>
		{#if describes && !readonly}
			<div
				class="flex min-w-0 flex-1 items-center gap-1 rounded-lg border border-input bg-surface-card p-1 transition-colors focus-within:border-ring/60"
				data-describe
			>
				<input
					class="min-w-0 flex-1 bg-transparent px-2 py-1 text-xs text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50"
					type="text"
					inputmode="search"
					enterkeyhint="search"
					maxlength={500}
					bind:value={text}
					oninput={() => {
						if (describeState !== 'idle') describeState = 'idle';
					}}
					onkeydown={(event) => {
						if (event.key === 'Enter') describe(event);
					}}
					disabled={describeState === 'applying'}
					placeholder={msg(fuselage, 'view.describe')}
					aria-label={msg(fuselage, 'view.describe')}
				/>
				<button
					type="button"
					onclick={() => describe()}
					disabled={describeState === 'applying' || text.trim() === ''}
					class="bg-primary text-primary-foreground grid size-6 shrink-0 place-items-center rounded-md transition-opacity disabled:opacity-35"
					aria-label={msg(fuselage, 'view.apply')}
				>
					<Icon
						icon={describeState === 'applying' ? 'lucide:loader-circle' : 'lucide:arrow-right'}
						class={cn('size-3.5', describeState === 'applying' && 'animate-spin')}
					/>
				</button>
			</div>
		{:else}<p class="flex-1 text-sm font-medium">
				{msg(fuselage, 'view.title')}
			</p>{/if}
		{#if !readonly && (view.rows.length + view.order.length > 0 || (groupBy !== null && groupBy !== undefined))}
			<button
				type="button"
				class="text-muted-foreground hover:text-foreground shrink-0 rounded-md px-1.5 py-1 text-xs transition-colors hover:bg-muted/60"
				data-clear
				onclick={() => {
					describeState = 'idle';
					timeline.hide();
					view.clear();
					onGroupBy?.(null);
				}}>{msg(fuselage, 'view.clearAll')}</button
			>
		{/if}
	</header>
	{#if describeState === 'applying'}
		<div role="status" class="flex flex-col gap-1.5" data-view-loading>
			{#if steps.length > 0}
				<button
					{...timeline.trigger_attrs()}
					class="text-muted-foreground hover:text-foreground inline-flex w-fit cursor-pointer items-center gap-1.5 rounded-md px-1 -ml-1 py-0.5 text-left text-xs transition-colors"
					data-view-progress
				>
					<Icon icon="lucide:loader-circle" class="size-3 shrink-0 animate-spin" />
					<span>{currentStep?.label ?? msg(fuselage, 'view.applying')}</span>
					<Icon
						icon="lucide:chevron-right"
						class={cn(
							'size-3 shrink-0 transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none',
							timeline.open && 'rotate-90'
						)}
					/>
				</button>
			{:else}
				<p class="text-muted-foreground inline-flex items-center gap-1.5 text-xs">
					<Icon icon="lucide:loader-circle" class="size-3 shrink-0 animate-spin" />
					<span>{msg(fuselage, 'view.applying')}</span>
				</p>
			{/if}
		</div>
	{:else if describeState === 'applied'}
		{#if steps.length > 0}
			<div role="status" class="flex flex-col gap-1">
				<button
					{...timeline.trigger_attrs()}
					class="text-brand-text hover:text-foreground inline-flex w-fit cursor-pointer items-center gap-1 rounded-md px-1 -ml-1 py-0.5 text-left text-xs font-medium transition-colors"
					data-view-applied
					data-view-progress
				>
					<span>{msg(fuselage, 'view.applied')}</span>
					<Icon
						icon="lucide:chevron-right"
						class={cn(
							'size-3 shrink-0 transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none',
							timeline.open && 'rotate-90'
						)}
					/>
				</button>
			</div>
		{:else}
			<p role="status" class="text-xs font-medium text-brand-text" data-view-applied>
				{msg(fuselage, 'view.applied')}
			</p>
		{/if}
	{/if}
	<!-- a description that built nothing is an error the person must act on, never a quiet note beside "applied" -->
	{#if describeState === 'failed' && (view.describeError ?? view.notice)}
		<div class="flex flex-col gap-1">
			<p role="alert" class="text-destructive flex items-start gap-1 text-xs" data-view-error>
				<Icon icon="lucide:circle-alert" class="mt-0.5 size-3.5 shrink-0" /><span
					>{view.describeError ?? view.notice}</span
				>
			</p>
			{#if steps.length > 0}
				<button
					{...timeline.trigger_attrs()}
					class="text-muted-foreground hover:text-foreground inline-flex w-fit cursor-pointer items-center gap-1 rounded-md px-1 -ml-1 py-0.5 text-left text-xs transition-colors"
					data-view-progress
				>
					<span>{msg(fuselage, 'view.steps')} ({steps.length})</span>
					<Icon
						icon="lucide:chevron-right"
						class={cn(
							'size-3 shrink-0 transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none',
							timeline.open && 'rotate-90'
						)}
					/>
				</button>
			{/if}
		</div>
	{:else if view.notice}<p role="status" class="text-muted-foreground text-xs" data-view-notice>
			{view.notice}
		</p>{/if}
	{#if timeline.open && steps.length > 0}
		<ol
			id={timeline.content_attrs().id}
			transition:disclosure_slide
			class="border-border/70 ml-1 flex flex-col gap-1 border-l pl-2.5 text-xs"
			data-view-timeline
		>
			{#each steps as step (step.id)}
				<li class="flex items-start gap-1.5" data-step-status={step.status}>
					{#if step.status === 'running'}
						<Icon
							icon="lucide:loader-circle"
							class="text-muted-foreground mt-0.5 size-3 shrink-0 animate-spin"
						/>
					{:else if step.status === 'error'}
						<Icon icon="lucide:circle-alert" class="text-destructive mt-0.5 size-3 shrink-0" />
					{:else}
						<Icon icon="lucide:check" class="text-primary mt-0.5 size-3 shrink-0" />
					{/if}
					<div class="min-w-0 flex-1">
						<span class={step.status === 'error' ? 'text-destructive' : 'text-foreground/90'}
							>{step.label}</span
						>
						{#if step.detail}
							<p class="text-muted-foreground mt-0.5 break-words text-micro">{step.detail}</p>
						{/if}
					</div>
				</li>
			{/each}
		</ol>
	{/if}
	{#if authorParts !== null}
		<p class="text-muted-foreground flex flex-wrap items-center gap-1.5 text-xs" data-author-where>
			<Glyph name="lock" class="size-3 shrink-0" /><span class="shrink-0"
				>{msg(fuselage, 'view.always')}:<span class="sr-only"
					>{msg(fuselage, 'view.prefilter')}</span
				></span
			>
			<FilterSummary
				parts={authorParts}
				class="whitespace-normal break-words overflow-visible [&_[data-part=field]]:font-normal"
			/>
		</p>
	{/if}

	<details
		open={detailsOpen}
		ontoggle={(e) => {
			builderOpen = e.currentTarget.open;
		}}
		class="group"
		data-view-details
	>
		<summary
			class="text-muted-foreground hover:text-foreground flex cursor-pointer list-none items-center gap-1 text-xs"
			data-show-builder
		>
			<Icon
				icon="lucide:chevron-right"
				class="size-3.5 transition-transform duration-[var(--motion-base)] ease-spring-snappy group-open:rotate-90 motion-reduce:transition-none"
			/>
			{msg(fuselage, 'view.matchAll')}
		</summary>
		<div class="compact-controls mt-2 flex flex-col gap-2" data-view-builder>
			<section class="flex flex-col gap-1.5" data-filter-rows>
				{#each view.rows as n, i (i)}
					{#if readonly}
						<FilterSummary
							parts={nodeParts(
								catalog,
								model,
								n,
								fieldWords,
								named,
								opWords,
								fuselage.locale,
								filterCopy
							)}
							class="whitespace-normal break-words overflow-visible text-xs text-muted-foreground [&_[data-part=field]]:font-normal [&_[data-part=value]]:text-muted-foreground"
						/>
					{:else}
						<FilterNode
							{ctx}
							node={n}
							{catalog}
							{model}
							offers={view.offers}
							{variables}
							{capabilities}
							top
							on_change={(x) => setRow(i, x)}
							on_remove={() => view.setRows(view.rows.filter((_, j) => j !== i))}
						/>
					{/if}
				{/each}
				{#if !readonly}
					<AddFilter
						{ctx}
						groups={capabilities?.groups !== false}
						on_condition={() => view.setRows([...view.rows, blank])}
						on_group={() => view.setRows([...view.rows, { t: 'group', join: 'or', of: [blank] }])}
					/>
				{/if}
			</section>

			{#if sortable.length > 0 || view.order.length > 0}
				<details class="border-t pt-2" data-sort-rows>
					<summary class="text-muted-foreground cursor-pointer text-xs"
						>{msg(fuselage, 'view.sort')} ({view.order.length})</summary
					>
					<div class="mt-2 flex flex-col gap-1.5">
						{#each view.order as k, i (k.field)}
							<div class="flex flex-wrap items-center gap-1.5" data-sort={k.field}>
								{#if readonly || k.near !== undefined}
									<!-- nearest first from a described place: shown, not re-pointed here -->
									<span class="text-sm" data-sort-near
										>{sortText(catalog, model, k, fieldWords)}</span
									>
								{:else}
									<Combobox
										class="w-auto"
										aria-label={msg(fuselage, 'view.sortField')}
										value={k.field}
										on_change={(f) => {
											if (f !== null) setKey(i, { ...k, field: f });
										}}
										options={sortable
											.filter((f) => f === k.field || !view.order.some((o) => o.field === f))
											.map((f) => ({
												value: f,
												label: pathLabel(catalog, model, f, fieldWords)
											}))}
									/>
									<Combobox
										class="w-auto"
										aria-label={msg(fuselage, 'view.direction')}
										value={k.dir}
										on_change={(d) => {
											if (d !== null) setKey(i, { ...k, dir: d });
										}}
										options={[
											{ value: 'asc' as const, label: msg(fuselage, 'view.asc') },
											{ value: 'desc' as const, label: msg(fuselage, 'view.desc') }
										]}
									/>
								{/if}
								{#if !readonly}
									<button
										type="button"
										class="text-muted-foreground hover:bg-muted grid size-8 place-items-center rounded-sm disabled:opacity-40"
										disabled={i === 0}
										aria-label={msg(fuselage, 'view.up')}
										onclick={() => move(i, -1)}>↑</button
									>
									<button
										type="button"
										class="text-muted-foreground hover:bg-muted grid size-8 place-items-center rounded-sm disabled:opacity-40"
										disabled={i === view.order.length - 1}
										aria-label={msg(fuselage, 'view.down')}
										onclick={() => move(i, 1)}>↓</button
									>
									<span class="flex-1"></span>
									<button
										type="button"
										class="text-muted-foreground hover:bg-muted grid size-8 place-items-center rounded-sm"
										aria-label={msg(fuselage, 'view.removeRow')}
										data-remove
										onclick={() => view.setOrder(view.order.filter((_, j) => j !== i))}>×</button
									>
								{/if}
							</div>
						{/each}
						{#if !readonly && view.order.length < ORDER_MAX_KEYS && sortable.some((f) => !view.order.some((o) => o.field === f))}
							<button
								type="button"
								class="text-muted-foreground hover:text-foreground self-start text-xs"
								data-add-sort
								onclick={addSort}>+ {msg(fuselage, 'view.addSort')}</button
							>
						{/if}
					</div>
				</details>
			{/if}
			{#if !readonly && groupable !== undefined && groupable.length > 0}
				<div class="flex items-center gap-2 border-t pt-2" data-group-by>
					<span class="text-muted-foreground shrink-0 text-xs">{msg(fuselage, 'view.groupBy')}</span
					>
					<Combobox
						class="w-auto"
						aria-label={msg(fuselage, 'view.groupBy')}
						value={groupBy ?? null}
						clearable
						searchable={false}
						placeholder={msg(fuselage, 'view.groupNone')}
						on_change={(field) => {
							onGroupBy?.(field);
						}}
						options={groupable.map((g) => ({ value: g.field, label: g.label }))}
					/>
				</div>
			{/if}
		</div>
	</details>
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
