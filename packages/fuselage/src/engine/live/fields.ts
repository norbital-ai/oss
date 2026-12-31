// What each statement of a live view reads, by model and physical column, as the store's compiler proves it
// (`Compiled.dependencies`): a commit that changes none of a statement's columns leaves its answer as it was, and one that
// changes none of those deciding which rows it holds and in what order (`filter`, its `rows`) moves no row in or out
// (`patch.resolve`). And who may share the view's answer: the one compile that proves the columns keeps what it asked
// of its reader (`shareKey`).
import { Effect } from 'effect';
import {
	compile,
	shareKey,
	telling,
	toldRows,
	toldValue,
	type Catalog,
	type Compiled,
	type CompileOptions
} from '@norbital-ai/store';
import { readOptions } from '../query/reader.ts';
import type { Authority, Bindings, Captured } from '../contracts.ts';
import type { ReadIR } from '../../protocol/reads.ts';
import { captureTouchesColumns, diffImageColumns } from './patch.kernel.ts';

/** The physical columns of a model a statement reads, or `'all'`: the compiler names the model and none of its columns. */
export type Columns = ReadonlySet<string> | 'all';
/** One statement's columns by model: everything it reads (`all`), and what decides its rows and their order (`filter`). */
export type Reads = {
	readonly all: ReadonlyMap<string, Columns>;
	readonly filter: ReadonlyMap<string, Columns>;
};

const columnsOf = (
	cat: Catalog,
	models: Compiled['dependencies']['models']
): ReadonlyMap<string, Columns> =>
	new Map(
		[...models].map(([model, names]): [string, Columns] => {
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

/** Each leaf of `read`: a request's roots and the records it folds, recursively. */
const leaves = (read: ReadIR): readonly ReadIR[] =>
	read.kind === 'request'
		? read.roots.flatMap((root) => ('read' in root ? leaves(root.read) : root.as_of))
		: [read];

/**
 * What each statement leaf of a view reads, keyed as its plan is (`ViewPlan.key`), and who shares the view's answer
 * (`share`). A leaf the compiler cannot prove (a similarity or `/semantic` read, which needs a probe first; a read that
 * is no statement of its own, as a record's history or an inbox) is absent: every commit on its models reaches it.
 *
 * Readers share the answer where every leaf, compiling, asked each the same and was told the same: one statement and
 * one list of parameters, so one answer. With a leaf the compiler cannot prove, the answer is its reader's alone.
 */
export const viewReads = Effect.fn('Live.viewReads')(function* (
	cat: Catalog,
	read: ReadIR,
	authority: Authority,
	bindings: Bindings
) {
	const { scope, resolve, ...rest } = readOptions(
		{ as: 'caller', authority, i18n: true },
		bindings
	);
	const told = telling(rest.i18n === true);
	const options: CompileOptions = {
		...rest,
		...(scope === undefined
			? {}
			: { scope: { rows: (path, query) => toldRows(told, path, query, scope.rows(path, query)) } }),
		...(resolve === undefined
			? {}
			: {
					resolve: (o) =>
						Effect.map(resolve(o), (value) =>
							o._tag === 'Var' ? toldValue(told, o, value) : value
						)
				})
	};
	const out = new Map<string, Reads>();
	let proved = true;
	for (const leaf of leaves(read)) {
		if (
			(leaf.kind !== 'read' && leaf.kind !== 'get' && leaf.kind !== 'aggregate') ||
			(leaf.kind === 'read' && leaf.search !== undefined && /^\/semantic(\s|$)/.test(leaf.search))
		) {
			proved = false;
			continue;
		}
		const key = JSON.stringify(leaf);
		if (out.has(key)) continue;
		const reads = yield* compile(cat, leaf, options).pipe(
			Effect.map(({ dependencies }) => {
				const reads = new Map(columnsOf(cat, dependencies.models));
				// the request holding a row (`$approval`) names its requester by name or email, outside the statement
				const users = reads.get('sys_user');
				if (users !== undefined && users !== 'all')
					reads.set('sys_user', new Set([...users, 'name', 'email']));
				// the rows alone: the key, and what selects and orders them (a label a row always carries rides along)
				return {
					all: reads,
					filter: leaf.kind === 'aggregate' ? reads : columnsOf(cat, dependencies.rows)
				};
			}),
			Effect.catch((error) =>
				Effect.logWarning(
					'A live view’s columns could not be proved; every commit on its models reaches it',
					error
				).pipe(Effect.as(undefined))
			)
		);
		if (reads === undefined) proved = false;
		else out.set(key, reads);
	}
	return {
		reads: out,
		share: proved ? `told\u0000${shareKey(told)}` : `reader\u0000${authority.key}\u0000${told.i18n}`
	};
});

const diffed = new WeakMap<Captured, ReadonlySet<string>>();
/** The columns an update's images disagree on (an image lacking a column the other holds included): told once a capture. */
export const changedColumns = (c: Captured): ReadonlySet<string> => {
	let columns = diffed.get(c);
	if (columns === undefined) diffed.set(c, (columns = diffImageColumns(c.old, c.new)));
	return columns;
};

/**
 * Whether `c` may change what `columns` read of its model: a create or a delete always; an update when it changes one of
 * them, or when its images lack one (they were not read whole).
 */
export const touches = (
	c: Captured,
	changed: ReadonlySet<string>,
	columns: Columns | undefined
): boolean => captureTouchesColumns(c.old, c.new, changed, columns);
