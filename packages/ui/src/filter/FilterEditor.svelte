<!--
@component
Edits a saved native filter (`where` and `order_by`) of one model, apart from any table's viewer preferences and URL.
-->
<script module lang="ts">
	import type { Json } from '../client/contract.js';
	import type { FilterVariables } from './operators.js';

	/** A saved native filter, independent of a table's viewer preferences and URL. */
	export type FilterValue = { readonly where?: Json; readonly order_by?: Json };
	type FilterEditorProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The model the filter reads. */
		model: string;
		/** The saved filter; a filter the editor cannot represent is shown as JSON with a Replace button. */
		value?: FilterValue;
		/** Shows the filter without editing it. Default false. */
		readonly?: boolean;
		/** The variables a condition may hold in place of a value, and their validation; default the requestor and clock variables. */
		variables?: FilterVariables;
		/** Each edit: the whole new filter (`where` and `order_by`, either omitted when empty). */
		on_change?(value: FilterValue): void;
	};
</script>

<script lang="ts">
	import type { DescribeStep, UiContext } from '../client/contract.js';
	import { Effect } from 'effect';
	import { watch } from '../behaviors/index.js';
	import { fuselage_of } from '../client/context.js';
	import { msg } from '../text/messages.js';
	import FilterPanel from './FilterPanel.svelte';
	import { fromWhere, rowsWhere } from './where.js';
	import { localFilterFields } from './local.js';
	import { orderKeys, orderOf, orderText, parseOrder, sortable, type SortKey } from './order.js';
	import { savedFilterCatalog, resolve, type Offer } from './catalog.js';
	import { operatorsFor } from './operators.js';
	import type { Node } from './node.js';

	let {
		ctx,
		model,
		value = {},
		readonly = false,
		variables,
		on_change
	}: FilterEditorProps = $props();
	const fuselage = $derived(fuselage_of(ctx));
	const kinds = $derived(ctx.ui.kinds);
	const catalog = $derived(savedFilterCatalog(kinds.catalog ?? {}));
	const sortFields = $derived(sortable(catalog[model], true, catalog));
	type SavedState =
		| { readonly status: 'unsupported'; readonly notice: string }
		| { readonly status: 'editable'; readonly notice: string | null };
	type OfferSpec = {
		readonly model: string;
		readonly fields: ReturnType<typeof localFilterFields>;
	};
	type OffersState =
		| { readonly status: 'idle' }
		| { readonly status: 'loading'; readonly spec: OfferSpec; readonly generation: number }
		| { readonly status: 'loaded'; readonly spec: OfferSpec; readonly offers: readonly Offer[] }
		| { readonly status: 'failed'; readonly spec: OfferSpec };

	let rows = $state<readonly Node[]>([]);
	let order = $state<readonly SortKey[]>([]);
	let saved = $state<SavedState>({ status: 'editable', notice: null });
	let describeSteps = $state<readonly DescribeStep[]>([]);
	const upsertStep = (step: DescribeStep) => {
		const idx = describeSteps.findIndex((s) => s.id === step.id);
		describeSteps =
			idx >= 0 ? describeSteps.map((s, i) => (i === idx ? step : s)) : [...describeSteps, step];
	};
	let source = $state('');
	let sourceVariables: FilterVariables | undefined;
	const offerSpec = $derived<OfferSpec>({
		model,
		fields: localFilterFields(model, catalog[model])
	});
	let offersState = $state.raw<OffersState>({ status: 'idle' });
	let offerGeneration = 0;
	const savedOffers = $derived.by(() => {
		const base =
			offersState.status === 'loaded' && offersState.spec === offerSpec ? offersState.offers : [];
		const extra: Offer[] = [];
		for (const [name, field] of Object.entries(kinds.catalog?.[model]?.fields ?? {})) {
			if (!field.hidden) continue;
			const resolved = resolve(catalog, model, name);
			if (resolved === null) continue;
			for (const operator of operatorsFor([], [], name, resolved))
				if (
					!base.some(
						(offer) =>
							offer.path.length === 1 &&
							offer.path[0]?.k === 'field' &&
							offer.path[0].name === name &&
							offer.op === operator.op
					)
				)
					extra.push({
						label: resolved.label,
						path: [{ k: 'field', name }],
						op: operator.op,
						opLabel: operator.label,
						kind: field.kind
					});
		}
		return [...base, ...extra];
	});

	function parse(next: FilterValue) {
		const parsed = fromWhere(catalog, model, next.where ?? {}, model, '', variables);
		const sorted = parseOrder(orderText(orderKeys(next.order_by)), sortFields);
		return parsed === null || sorted.dropped > 0 ? null : { rows: parsed, order: sorted.keys };
	}
	watch(
		() => [JSON.stringify([model, value, catalog[model]]), variables] as const,
		([key]) => {
			if (key === source && variables === sourceVariables) return;
			const parsed = parse(value);
			rows = parsed?.rows ?? [];
			order = parsed?.order ?? [];
			saved =
				parsed === null
					? { status: 'unsupported', notice: msg(fuselage, 'view.unsupportedSaved') }
					: { status: 'editable', notice: null };
			source = key;
			sourceVariables = variables;
		}
	);
	function changed() {
		const where = rowsWhere(catalog, model, rows, undefined, variables);
		const order_by = orderOf(order);
		const next: FilterValue = {
			...(where === null ? {} : { where }),
			...(order.length === 0 ? {} : { order_by })
		};
		source = JSON.stringify([model, next, catalog[model]]);
		sourceVariables = variables;
		on_change?.(next);
	}
	const loadOffers = () =>
		Effect.suspend(() => {
			const spec = offerSpec;
			if (
				fuselage.options === undefined ||
				((offersState.status === 'loaded' || offersState.status === 'loading') &&
					offersState.spec === spec)
			)
				return Effect.void;
			const generation = ++offerGeneration;
			offersState = { status: 'loading', spec, generation };
			return fuselage.options(spec.model, spec.fields).pipe(
				Effect.tap((result) =>
					Effect.sync(() => {
						if (offersState.status === 'loading' && offersState.generation === generation) {
							offersState = { status: 'loaded', spec, offers: result.fields };
						}
					})
				),
				Effect.tapCause((cause) => Effect.logWarning('Failed to load filter options', cause)),
				Effect.catch(() =>
					Effect.sync(() => {
						if (offersState.status === 'loading' && offersState.generation === generation) {
							offersState = { status: 'failed', spec };
						}
					})
				),
				Effect.onInterrupt(() =>
					Effect.sync(() => {
						if (offersState.status === 'loading' && offersState.generation === generation) {
							offersState = { status: 'idle' };
						}
					})
				)
			);
		});
	const view = {
		get rows() {
			return rows;
		},
		get order() {
			return order;
		},
		get offers() {
			return savedOffers;
		},
		get offersKey() {
			return offerSpec;
		},
		get notice() {
			return saved.notice;
		},
		get describeSteps() {
			return describeSteps;
		},
		loadOffers,
		setRows(next: readonly Node[]) {
			if (readonly) return;
			rows = next;
			saved = { status: 'editable', notice: null };
			changed();
		},
		setOrder(next: readonly SortKey[]) {
			if (readonly) return;
			order = next;
			saved = { status: 'editable', notice: null };
			changed();
		},
		clear() {
			if (readonly) return;
			rows = [];
			order = [];
			describeSteps = [];
			saved = { status: 'editable', notice: null };
			changed();
		},
		describe(text: string) {
			return Effect.suspend(() => {
				if (readonly || fuselage.describe === undefined || text.trim() === '')
					return Effect.succeed(false);
				describeSteps = [];
				return fuselage
					.describe(model, text.trim(), localFilterFields(model, catalog[model]), upsertStep)
					.pipe(
						Effect.map((result) => {
							if (result.steps !== undefined && result.steps.length > 0)
								describeSteps = result.steps;
							const parsed = parse(result);
							if (parsed === null) {
								saved = { status: 'editable', notice: msg(fuselage, 'view.describeFailed') };
								return false;
							}
							rows = parsed.rows;
							if (result.order_by !== undefined) order = parsed.order;
							saved = { status: 'editable', notice: null };
							changed();
							return true;
						}),
						Effect.catch((error) =>
							Effect.sync(() => {
								saved = { status: 'editable', notice: error.message };
								return false;
							})
						)
					);
			});
		}
	};
</script>

{#if saved.status === 'unsupported'}
	<p role="alert" class="text-destructive text-sm">{saved.notice}</p>
	<pre
		class="bg-muted/30 mt-2 max-h-64 overflow-auto rounded-md border p-2 text-xs text-muted-foreground"
		data-saved-filter>{JSON.stringify(
			value.where ?? {},
			null,
			2
		)}{#if value.order_by !== undefined}{`\n${JSON.stringify(value.order_by, null, 2)}`}{/if}</pre>
	{#if !readonly}<button type="button" class="text-sm underline" onclick={() => view.clear()}
			>{msg(fuselage, 'view.replaceSaved')}</button
		>{/if}
{:else}
	<FilterPanel
		{ctx}
		{view}
		{catalog}
		{model}
		sortable={sortFields}
		{variables}
		{readonly}
		expanded
	/>
{/if}
