// A flush's one statement for what JavaScript cannot judge: whether a commit's images match a view's filter and scope
// (`ReadView.matches` answers `undefined` across a relation, a text test or an inline path). The images are read as rows
// of their model's table and held to the predicate the reader's read compiles to (`where_sql`): every reader and
// statement that asks, in one round trip.
// sql-inline: wraps or builds reads from what a workspace declares; no statement check describes them yet
import { Effect, Schema } from 'effect';
import { q, where_sql, type Catalog, type Pred } from '@norbital-ai/store';
import type { Json } from '../../decl/values.ts';
import { readPredicates } from '../access/authority.ts';
import { readOptions } from '../query/reader.ts';
import {
	rereads,
	withSync,
	type CountView,
	type GetView,
	type ReadView,
	type SyncState
} from '../query/view.ts';
import type { Authority, Bindings, RowData } from '../contracts.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { Columns } from './fields.ts';

/**
 * One image a leaf of a reader's view needs judged, and the columns its filter and scope read (`Reads.filter`); for a
 * filter testing `$sync`, the record's state it is judged under (its tests decided by it, `withSync`).
 */
export type Ask = {
	readonly plan: GetView | ReadView | CountView;
	readonly authority: Authority;
	readonly image: RowData;
	readonly sync: SyncState | undefined;
	readonly columns: Columns | undefined;
};
/** The judgments, by leaf and state; an image the probe could not judge is absent. */
export type Probed = (plan: Ask['plan'], image: RowData, sync?: SyncState) => boolean | undefined;

/** Where the compiled predicate reads its model's rows: each layer of images in turn. */
const IMAGES = q('$images');
const Judged = Schema.Struct({ g: Schema.Number, k: Schema.Number, id: Schema.String });
const TRUE: Pred = { t: 'const', value: true };

export const probe = Effect.fn('Live.probe')(function* (
	db: Pick<TenantDbShape, 'rows'>,
	cat: Catalog,
	bindings: Bindings,
	asks: readonly Ask[]
): Effect.fn.Return<Probed> {
	const stateOf = (sync: SyncState | undefined) =>
		sync === undefined ? '' : JSON.stringify(Object.entries(sync).sort());
	// each leaf compiles once for each state it is judged under; leaves whose statements compile alike share a group
	const groups = new Map<
		string,
		{ readonly model: string; readonly text: string; readonly params: readonly Json[] }
	>();
	const groupOf = new Map<Ask['plan'], Map<string, string | undefined>>();
	// each model's images in layers holding an id at most once: a layer is one relation the predicate reads as its table
	const layers = new Map<string, Map<string, RowData>[]>();
	const placed = new Map<RowData, number>();
	// only the columns some predicate reads cross to the database (every one, where one is not known)
	const read = new Map<string, Set<string> | 'all'>();
	for (const { plan, authority, image, sync, columns } of asks) {
		if (columns === undefined || columns === 'all') read.set(plan.model, 'all');
		else {
			const held = read.get(plan.model) ?? new Set(['id']);
			read.set(plan.model, held);
			if (held !== 'all') for (const column of columns) held.add(column);
		}
		const state = stateOf(sync),
			asked = groupOf.get(plan) ?? new Map<string, string | undefined>();
		groupOf.set(plan, asked);
		if (!asked.has(state)) {
			const { source } = plan;
			const query =
				source.kind === 'read' || source.kind === 'get' || source.kind === 'aggregate'
					? (source.query ?? 'default')
					: 'default';
			const filter =
				source.kind === 'read' || source.kind === 'aggregate' ? (source.where ?? TRUE) : TRUE;
			const where = sync === undefined ? filter : withSync(filter, sync);
			const scope = readPredicates(authority, plan.model, query) ?? [];
			// the images would stand in for the table a relation back to it reads
			const compiled = [where, ...scope].some((p) => rereads(p, plan.model))
				? undefined
				: yield* where_sql(
						cat,
						plan.model,
						where,
						{
							...readOptions({ as: 'caller', authority }, bindings),
							sources: new Map([[plan.model, '$images']])
						},
						query
					).pipe(
						Effect.catch((error) =>
							Effect.logWarning(
								'A live view’s filter could not be compiled for its probe; the view is read again',
								error
							).pipe(Effect.as(undefined))
						)
					);
			const group =
				compiled === undefined
					? undefined
					: `${plan.model}\u0000${compiled.text}\u0000${JSON.stringify(compiled.params)}`;
			if (compiled !== undefined && group !== undefined && !groups.has(group))
				groups.set(group, { model: plan.model, text: compiled.text, params: compiled.params });
			asked.set(state, group);
		}
		const id = image['id'];
		if (placed.has(image) || typeof id !== 'string') continue;
		const own = layers.get(plan.model) ?? [];
		layers.set(plan.model, own);
		let k = own.findIndex((layer) => !layer.has(id));
		if (k < 0) k = own.push(new Map()) - 1;
		own[k]?.set(id, image);
		placed.set(image, k);
	}
	const answers = new Set<string>();
	const listed = [...groups.values()];
	if (listed.length > 0) {
		const params: Json[] = [];
		const ctes: string[] = [];
		const names = new Map<string, readonly string[]>();
		for (const [model, own] of layers) {
			const columns = read.get(model) ?? 'all';
			const cut = (image: RowData): RowData =>
				columns === 'all'
					? image
					: Object.fromEntries(
							[...columns].flatMap((column) => {
								const value = image[column];
								return value === undefined ? [] : [[column, value] as const];
							})
						);
			names.set(
				model,
				own.map((layer) => {
					const name = q(`$images${ctes.length}`);
					ctes.push(
						`${name} AS (SELECT * FROM jsonb_populate_recordset(NULL::${q(model)}, $${params.push(JSON.stringify([...layer.values()].map(cut)))}::jsonb))`
					);
					return name;
				})
			);
		}
		const parts = listed.flatMap(({ model, text, params: own }, g) => {
			const offset = params.length;
			params.push(...own);
			const renumbered = text.replace(/\$(\d+)/g, (_, n: string) => `$${Number(n) + offset}`);
			return (names.get(model) ?? []).map(
				(name, k) =>
					`SELECT ${g} AS g, ${k} AS k, x.id::text AS id FROM (${renumbered.replaceAll(IMAGES, name)}) x`
			);
		});
		const matched = yield* db
			.rows(Judged, { text: `WITH ${ctes.join(',\n')}\n${parts.join('\nUNION ALL\n')}`, params })
			.pipe(
				Effect.catch((error) =>
					Effect.logWarning(
						'The live probe failed; the views it judged are read again',
						error
					).pipe(Effect.as(undefined))
				)
			);
		if (matched === undefined) return () => undefined;
		for (const { g, k, id } of matched) answers.add(`${g}\u0000${k}\u0000${id}`);
	}
	const index = new Map(listed.map((group, g) => [group, g]));
	return (plan, image, sync) => {
		const group = groupOf.get(plan)?.get(stateOf(sync));
		const at = group === undefined ? undefined : groups.get(group);
		const g = at === undefined ? undefined : index.get(at),
			k = placed.get(image);
		return g === undefined || k === undefined
			? undefined
			: answers.has(`${g}\u0000${k}\u0000${String(image['id'])}`);
	};
});
