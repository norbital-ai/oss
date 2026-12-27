// What each statement of a live view reads, by model and physical column, as the store's compiler proves it
// (`Compiled.dependencies`): a commit that changes none of a statement's columns leaves its answer as it was, and one that
// changes none of those deciding which rows it holds and in what order (`filter`) moves no row in or out (`patch.resolve`).
import { Effect } from 'effect';
import { compile, type Catalog, type Compiled, type ReadIR as StoreReadIR } from '@norbital-ai/store';
import { same } from '../query/view.ts';
import { readOptions } from '../query/reader.ts';
import type { Authority, Bindings, Captured } from '../contracts.ts';
import type { ReadIR } from '../../protocol/reads.ts';

/** The physical columns of a model a statement reads, or `'all'`: the compiler names the model and none of its columns. */
export type Columns = ReadonlySet<string> | 'all';
/** One statement's columns by model: everything it reads (`all`), and what decides its rows and their order (`filter`). */
export type Reads = {
	readonly all: ReadonlyMap<string, Columns>;
	readonly filter: ReadonlyMap<string, Columns>;
};

const columnsOf = (cat: Catalog, deps: Compiled['dependencies']): ReadonlyMap<string, Columns> =>
	new Map(
		[...deps.models].map(([model, names]): [string, Columns] => {
			if (names.size === 0) return [model, 'all'];
			const fields = cat.models.get(model)?.fields;
			const out = new Set<string>();
			for (const name of names) {
				const field = fields?.get(name);
				if (field === undefined) out.add(name);
				else if (field.arms === undefined) out.add(field.column);
				else for (const arm of field.arms) out.add(`${field.column}__${arm}`);
			}
			return [model, out];
		})
	);

/** Each statement leaf of `read` (a request's roots, recursively), as the live plan keys it (`ViewPlan.key`). */
const leaves = (read: ReadIR): readonly StoreReadIR[] =>
	read.kind === 'request'
		? read.roots.flatMap((root) => ('read' in root ? leaves(root.read) : []))
		: read.kind === 'read' || read.kind === 'get' || read.kind === 'aggregate'
			? [read]
			: [];

/**
 * What each statement leaf of a view reads, keyed as its plan is. A leaf the compiler cannot prove (a similarity or
 * `/semantic` read, which needs a probe first) is absent: every commit on a model it reads reaches it.
 */
export const viewReads = Effect.fn('Live.viewReads')(function* (
	cat: Catalog,
	read: ReadIR,
	authority: Authority,
	bindings: Bindings
) {
	const options = readOptions({ as: 'caller', authority, i18n: true }, bindings);
	const out = new Map<string, Reads>();
	for (const leaf of leaves(read)) {
		if (leaf.kind === 'read' && leaf.search !== undefined && /^\/semantic(\s|$)/.test(leaf.search)) continue;
		const key = JSON.stringify(leaf);
		if (out.has(key)) continue;
		// the rows alone: the key, and what selects and orders them (a label a row always carries rides along)
		const rows: StoreReadIR | undefined =
			leaf.kind === 'read'
				? { ...leaf, select: { fields: [], relations: {} }, total: undefined }
				: leaf.kind === 'get'
					? { ...leaf, select: { fields: [], relations: {} } }
					: undefined;
		const proved = yield* Effect.all([
			compile(cat, leaf, options),
			rows === undefined ? Effect.succeed(undefined) : compile(cat, rows, options)
		]).pipe(
			Effect.map(([all, filter]) => {
				const reads = new Map(columnsOf(cat, all.dependencies));
				// the request holding a row (`$approval`) names its requester by name or email, outside the statement
				const users = reads.get('sys_user');
				if (users !== undefined && users !== 'all') reads.set('sys_user', new Set([...users, 'name', 'email']));
				return { all: reads, filter: filter === undefined ? reads : columnsOf(cat, filter.dependencies) };
			}),
			Effect.catch((error) =>
				Effect.logWarning('A live view’s columns could not be proved; every commit on its models reaches it', error).pipe(
					Effect.as(undefined)
				)
			)
		);
		if (proved !== undefined) out.set(key, proved);
	}
	return out;
});

/** The columns an update's images disagree on (an image lacking a column the other holds included). */
export const changedColumns = (c: Captured): ReadonlySet<string> => {
	const out = new Set<string>();
	if (c.old === null || c.new === null) return out;
	for (const column of Object.keys(c.new)) if (!same(c.old[column], c.new[column])) out.add(column);
	for (const column of Object.keys(c.old)) if (!Object.hasOwn(c.new, column)) out.add(column);
	return out;
};

/**
 * Whether `c` may change what `columns` read of its model: a create or a delete always; an update when it changes one of
 * them, or when its images lack one (they were not read whole).
 */
export const touches = (c: Captured, changed: ReadonlySet<string>, columns: Columns | undefined): boolean => {
	if (columns === undefined || columns === 'all' || c.old === null || c.new === null) return true;
	for (const column of columns)
		if (changed.has(column) || !Object.hasOwn(c.new, column) || !Object.hasOwn(c.old, column)) return true;
	return false;
};
