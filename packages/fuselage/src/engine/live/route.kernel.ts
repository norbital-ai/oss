// The live hub's routing index: which open reads a commit may change. A read is kept under each model it reads; where
// its statements name the columns they read of a model, under each of those too, so an update reaches only the reads
// naming a column it changed. Kept as reads open and close, never rebuilt. (`hub.ts`, `route.verify.tla.ts`.)
import type { Json } from '../../decl/values.ts';
import type { Columns } from './fields.ts';

/** Open reads by model: every one reading it, those naming the columns they read of it by column, the rest as `wide`. */
export type Routes<R> = {
	readonly byModel: Map<string, Set<R>>;
	readonly byColumn: Map<string, Map<string, Set<R>>>;
	readonly wide: Map<string, Set<R>>;
};
export const noRoutes = <R>(): Routes<R> => ({
	byModel: new Map(),
	byColumn: new Map(),
	wide: new Map()
});

const add = <K, R>(map: Map<K, Set<R>>, key: K, read: R) => {
	const held = map.get(key);
	if (held === undefined) map.set(key, new Set([read]));
	else held.add(read);
};
const remove = <K, R>(map: Map<K, Set<R>> | undefined, key: K, read: R) => {
	const held = map?.get(key);
	if (held?.delete(read) === true && held.size === 0) map?.delete(key);
};

/** Opens a read of `models`, with the `columns` its statements name of each (`'all'` or absent: every commit reaches it). */
export function routeOpened<R>(
	routes: Routes<R>,
	read: R,
	models: Iterable<string>,
	columns: ReadonlyMap<string, Columns>
): void {
	for (const model of models) {
		add(routes.byModel, model, read);
		const named = columns.get(model);
		if (named === undefined || named === 'all') add(routes.wide, model, read);
		else {
			let at = routes.byColumn.get(model);
			if (at === undefined) routes.byColumn.set(model, (at = new Map()));
			for (const column of named) add(at, column, read);
		}
	}
}

/** Closes a read opened with the same `models` and `columns`. */
export function routeClosed<R>(
	routes: Routes<R>,
	read: R,
	models: Iterable<string>,
	columns: ReadonlyMap<string, Columns>
): void {
	for (const model of models) {
		remove(routes.byModel, model, read);
		const named = columns.get(model);
		if (named === undefined || named === 'all') remove(routes.wide, model, read);
		else {
			const at = routes.byColumn.get(model);
			for (const column of named) remove(at, column, read);
			if (at?.size === 0) routes.byColumn.delete(model);
		}
	}
}

/**
 * The open reads a capture may change: every one of its model for a create or a delete; for an update, those naming no
 * columns, and those naming one it changed or one an image lacks (it was not read whole). Exactly the reads a scan of
 * every open one would find (`captureTouchesColumns`).
 */
export function reaching<R>(
	routes: Routes<R>,
	model: string,
	old: Readonly<Record<string, Json>> | null,
	next: Readonly<Record<string, Json>> | null,
	changed: () => ReadonlySet<string>
): Iterable<R> {
	const all = routes.byModel.get(model);
	if (all === undefined) return [];
	const columns = routes.byColumn.get(model);
	if (old === null || next === null || columns === undefined) return all;
	const out = new Set(routes.wide.get(model));
	const changes = changed();
	for (const [column, reads] of columns)
		if (changes.has(column) || !Object.hasOwn(old, column) || !Object.hasOwn(next, column))
			for (const read of reads) out.add(read);
	return out;
}
