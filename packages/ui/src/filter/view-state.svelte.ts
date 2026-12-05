// The view popover's state for a `Table` or `Board`: filter rows and sort keys, read strictly from the URL
// (or `initial_filter`) once, kept in the URL, and lowered to the `where`/`order_by` a read sends. A relative condition
// ("this month") stays relative in the rows and the URL; the read gets its literal at the page's day clock, so it rolls
// over at midnight in the workspace zone. The condition catalogue (`filter.options`) is the same one a description is
// offered; the builder renders it, never an operator table of its own.
import { Effect, Schema } from 'effect';
import { untrack } from 'svelte';
import { watch } from '../behaviors/index.js';
import type { DescribeStep, Json, UiContext, ViewFuselage } from '../client/contract.js';
import { optional_fuselage_of } from '../client/context.js';
import { clauses, fromWhere, rowsWhere, toWhere } from './where.js';
import { complete, type FilterClock, type Node } from './node.js';
import { localFilterFields } from './local.js';
import { orderKeys, orderOf, orderText, parseOrder, sortable, type SortKey } from './order.js';
import type { Catalog, Offer } from './catalog.js';
import type { Where } from '@norbital-ai/store/kind';
import {
	catalog_of,
	type Catalog as StoreCatalog,
	type CatalogExposure,
	type CatalogTable
} from '@norbital-ai/store/catalog';
import { decode_view } from '@norbital-ai/store/decode';
import { msg } from '../text/messages.js';
import { currentSearchParams, replaceSearchParams } from '../utilities/url.js';

const viewCatalogCache = new WeakMap<Catalog, StoreCatalog>();
function viewCatalog(cat: Catalog): StoreCatalog {
	const cached = viewCatalogCache.get(cat);
	if (cached !== undefined) return cached;
	const exposed = Object.entries(cat);
	const known = new Set(exposed.map(([c]) => c));
	const stubs: [string, CatalogTable][] = [];
	for (const [, x] of exposed) {
		for (const r of Object.values(x.relations ?? {})) {
			const targets = Array.isArray(r.targets) ? r.targets : [r.targets];
			for (const target of targets) {
				if (!known.has(target)) {
					known.add(target);
					stubs.push([target, { fields: {}, audit: true }]);
				}
			}
		}
	}
	const built = catalog_of(
		{
			tables: Object.fromEntries([
				...stubs,
				...exposed.map(([c, x]): [string, CatalogTable] => [
					c,
					{
						fields: {
							...x.fields,
							...Object.fromEntries(
								Object.entries(x.relations ?? {}).map(([fk, r]) => [
									fk,
									{
										kind: 'ref',
										to: r.targets,
										...(r.inverse === undefined ? {} : { inverse: r.inverse })
									}
								])
							)
						},
						...(x.record_label === undefined ? {} : { record_label: x.record_label }),
						audit: true,
						search:
							x.search === undefined
								? undefined
								: {
										text: x.search.filter((field) => field !== '$label'),
										semantic: x.semantic === true ? { fields: [], model: '', dim: 0 } : undefined
									}
					}
				])
			])
		},
		Object.fromEntries(
			[...known].map((c): [string, CatalogExposure] => [
				c,
				{ outputs: { default: { [c]: { fields: 'all' } } } }
			])
		)
	);
	viewCatalogCache.set(cat, built);
	return built;
}

// ── URL state (`?<key>.where=`, `?<key>.order=`, `?<key>.group=`) ──
type ViewUrl = {
	where: Json | undefined;
	order: string | undefined;
	group: string | null;
	badJson: boolean;
};

export function readViewUrl(params: URLSearchParams, key: string): ViewUrl {
	const raw = params.get(`${key}.where`),
		order = params.get(`${key}.order`) ?? undefined,
		rawGroup = params.get(`${key}.group`),
		group = rawGroup !== null && rawGroup.trim() !== '' ? rawGroup.trim() : null;
	if (raw === null) return { where: undefined, order, group, badJson: false };
	const result = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Json))(raw);
	return result._tag === 'Success'
		? { where: result.success, order, group, badJson: false }
		: { where: undefined, order, group, badJson: true };
}

/** `where` is written once the viewer has touched the rows (an empty `{}` records a cleared `initial_filter`). */
function writeViewUrl(
	params: URLSearchParams,
	key: string,
	s: { where: Where | null; touched: boolean; order: readonly SortKey[]; group: string | null }
): URLSearchParams {
	const out = new URLSearchParams(params);
	if (s.touched) out.set(`${key}.where`, JSON.stringify(s.where ?? {}));
	else out.delete(`${key}.where`);
	if (s.order.length > 0) out.set(`${key}.order`, orderText(s.order));
	else out.delete(`${key}.order`);
	if (s.group !== null && s.group !== '') out.set(`${key}.group`, s.group);
	else out.delete(`${key}.group`);
	return out;
}

export type ViewState = ReturnType<typeof viewState>;

export function viewState(
	ctx: () => UiContext,
	o: {
		key: () => string;
		model: () => string;
		catalog: () => Catalog;
		initial_filter: () => Json | undefined;
		/** Controlled row views own their URL state and never apply this viewer's transforms. */
		enabled?: () => boolean;
	}
) {
	const fuselage = optional_fuselage_of(ctx());
	const words: Pick<ViewFuselage, 't'> = fuselage ?? { t: (key) => key };
	const DROPPED = () =>
		msg(words, 'view.dropped');
	const day = $derived(o.enabled?.() === false ? undefined : fuselage?.clock('day'));
	const zone = ctx().ui.kinds.zone ?? 'UTC';
	const clock = (): FilterClock => {
		if (day === undefined) throw new Error('A filtered view needs the shell clock.');
		return { today: day.today, now: day.now, zone };
	};

	/** `decode_view` (or a host-supplied `fuselage.decode`) per top-level clause (it keeps or drops each top-level key;
	 * an `and` list is one key), or null when there is no client/catalog (a local array, a test host): the typed rows
	 * then are the check. A decoder that fails drops the clause instead of letting an unchecked predicate reach the read. */
	function decode(
		c: string,
		q: { where?: Json; order_by?: Json }
	): {
		readonly order_by?: Json;
		readonly dropped: readonly { path: string; message: string }[];
	} | null {
		if (fuselage === undefined || c.startsWith('$')) return null;
		if ('decode' in fuselage && fuselage.decode === undefined) return null;
		if (fuselage.decode !== undefined) {
			try {
				return fuselage.decode(c, q) ?? null;
			} catch (cause) {
				return {
					dropped: [
						{
							path: '',
							message: cause instanceof Error ? cause.message : 'The filter could not be decoded.'
						}
					]
				};
			}
		}
		const cat = o.catalog();
		if (Object.keys(cat).length === 0) return null;
		return Effect.runSync(
			Effect.suspend(() => decode_view(viewCatalog(cat), c, q)).pipe(
				Effect.catch((error) =>
					Effect.succeed({ dropped: [{ path: '', message: error.message }] })
				)
			)
		);
	}
	/** URL → rows and keys: each top-level clause and key decoded alone; the bad ones dropped with one notice. */
	function load() {
		if (o.enabled?.() === false)
			return { rows: [], order: [], group: null, touched: false, notice: null };
		const c = o.model(),
			cat = o.catalog(),
			url = readViewUrl(currentSearchParams(), o.key());
		const fromUrl = url.where !== undefined;
		let dropped = url.badJson ? 1 : 0;
		const rows: Node[] = [];
		for (const clause of clauses(url.where ?? o.initial_filter() ?? null)) {
			const n = fromWhere(cat, c, clause);
			const w = n === null ? null : rowsWhere(cat, c, n, clock());
			const d = w === null ? null : decode(c, { where: w });
			if (n !== null && (d === null || d.dropped.length === 0)) rows.push(...n);
			else if (fromUrl) dropped++;
		}
		let text = url.order ?? '';
		const d = text === '' ? null : decode(c, { order_by: orderOf(parseOrder(text, null).keys) });
		if (d !== null) {
			dropped += d.dropped.length;
			text = orderText(orderKeys(d.order_by));
		}
		const order = parseOrder(
			text,
			cat[c] === undefined ? null : sortable(cat[c], !c.startsWith('$'), cat)
		);
		return {
			rows,
			order: order.keys,
			group: url.group,
			touched: fromUrl,
			notice: dropped + order.dropped > 0 ? DROPPED() : null
		};
	}
	const first = untrack(load);
	let rows = $state<readonly Node[]>(first.rows);
	let order = $state<readonly SortKey[]>(first.order);
	let groupBy = $state<string | null>(first.group);
	let touched = $state(first.touched);
	let notice = $state<string | null>(first.notice);
	let describeError = $state<string | null>(null);
	let describeSteps = $state<readonly DescribeStep[]>([]);
	const upsertStep = (step: DescribeStep) => {
		const idx = describeSteps.findIndex((s) => s.id === step.id);
		describeSteps =
			idx >= 0 ? describeSteps.map((s, i) => (i === idx ? step : s)) : [...describeSteps, step];
	};

	// the engine's catalogue, once per model: the builder's fields, operators and values
	type OfferSpec = {
		readonly model: string;
		readonly fields: ReturnType<typeof localFilterFields>;
	};
	type OffersState =
		| { readonly status: 'idle' }
		| { readonly status: 'loading'; readonly spec: OfferSpec; readonly generation: number }
		| { readonly status: 'loaded'; readonly spec: OfferSpec; readonly offers: readonly Offer[] }
		| { readonly status: 'failed'; readonly spec: OfferSpec };
	const offerSpec = $derived<OfferSpec>({
		model: o.model(),
		fields: localFilterFields(o.model(), o.catalog()[o.model()])
	});
	let offersState = $state.raw<OffersState>({ status: 'idle' });
	let offerGeneration = 0;
	const offerKey = () => offerSpec;
	function loadOffers(): Effect.Effect<void> {
		return Effect.suspend(() => {
			const spec = offerSpec;
			if (
				fuselage?.options === undefined ||
				((offersState.status === 'loaded' || offersState.status === 'loading') &&
					offersState.spec === spec)
			)
				return Effect.void;
			const generation = ++offerGeneration;
			offersState = { status: 'loading', spec, generation };
			return fuselage.options(spec.model, spec.fields).pipe(
				Effect.tap((result) =>
					Effect.sync(() => {
						if (
							offersState.status === 'loading' &&
							offersState.generation === generation &&
							spec === offerSpec
						) {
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
	}

	// what the read sends: the viewer's rows at the page's clock, each re-checked by `fuselage.decode` when the client has it
	//
	const lowered = $derived.by(() => {
		// no filter reads no clock
		if (o.enabled?.() === false || rows.length === 0) return { where: undefined, dropped: 0 };
		const c = o.model(),
			at = clock(),
			parts: Where[] = [];
		let dropped = 0;
		for (const n of rows) {
			const w = toWhere(o.catalog(), c, n, at);
			if (w === null) {
				if (complete(n)) dropped++;
				continue;
			}
			const d = decode(c, { where: w });
			if (d !== null && d.dropped.length > 0) dropped++;
			else parts.push(w);
		}
		const first = parts[0];
		return {
			where: first === undefined ? undefined : parts.length === 1 ? first : { and: parts },
			dropped
		};
	});
	watch(() => {
		if (o.enabled?.() === false) return null;
		return writeViewUrl(currentSearchParams(), o.key(), {
			where: rowsWhere(o.catalog(), o.model(), rows),
			touched,
			order,
			group: groupBy
		});
	}, (next) => {
		if (next !== null) replaceSearchParams(next);
	});

	return {
		get clock() {
			return clock();
		},
		get rows() {
			return rows;
		},
		get order() {
			return order;
		},
		get groupBy() {
			return groupBy;
		},
		get offers() {
			return offersState.status === 'loaded' && offersState.spec === offerKey()
				? offersState.offers
				: [];
		},
		get offersKey() {
			return offerKey();
		},
		loadOffers,
		get where(): Where | undefined {
			return lowered.where;
		},
		get notice() {
			return notice ?? (lowered.dropped > 0 ? DROPPED() : null);
		},
		get describeError() {
			return describeError;
		},
		get describeSteps() {
			return describeSteps;
		},
		setRows(next: readonly Node[]) {
			rows = next;
			touched = true;
			notice = null;
			describeError = null;
		},
		setOrder(next: readonly SortKey[]) {
			order = next;
		},
		setGroupBy(field: string | null) {
			groupBy = field !== null && field.trim() !== '' ? field.trim() : null;
		},
		clear() {
			rows = [];
			order = [];
			groupBy = null;
			touched = true;
			notice = null;
			describeError = null;
			describeSteps = [];
		},
		/** The description's `Where` and `OrderBy` replace the rows (and the sort, when it asks for one). */
		describe(text: string): Effect.Effect<boolean> {
			return Effect.suspend(() => {
				const fail = (why?: Error) => {
					describeError =
						why !== undefined && why.message !== ''
							? why.message
							: msg(words, 'view.describeFailed');
					return false;
				};
				if (fuselage?.describe === undefined || text.trim() === '') return Effect.succeed(false);
				const model = o.model();
				describeError = null;
				describeSteps = [];
				return fuselage
					.describe(model, text.trim(), localFilterFields(model, o.catalog()[model]), upsertStep)
					.pipe(
						Effect.map((result) => {
							if (result.steps !== undefined && result.steps.length > 0)
								describeSteps = result.steps;
							const parts = clauses(result.where ?? {}).map((clause) =>
								fromWhere(o.catalog(), o.model(), clause)
							);
							const keys =
								result.order_by === undefined
									? null
									: parseOrder(
											orderText(orderKeys(result.order_by)),
											sortable(o.catalog()[o.model()], !o.model().startsWith('$'), o.catalog())
										);
							if (parts.some((part) => part === null) || (keys !== null && keys.dropped > 0))
								return fail();
							rows = parts.flatMap((part) => part ?? []);
							touched = true;
							notice = null;
							describeError = null;
							if (keys !== null) order = keys.keys;
							return true;
						}),
						Effect.catch((error) => Effect.succeed(fail(error)))
					);
			});
		}
	};
}
