// The rows memory holds, as a reader's levels lie over them: the `World` the meaning of a read crosses relationships
// in (`semantics.kernel.ts` `answer`), resolved by the compiler's own rules (`reached`, `relationship_of`, `Scope.rows`),
// so the meaning and the statement cannot disagree on which level a hop reads or how its rows link.
import { DEFAULT_QUERY, type Catalog, type ExposureInfo } from '../catalog.ts';
import type { StoredRow, World } from './semantics.kernel.ts';
import { reached, relationship_of, type Scope } from './sql.ts';

/**
 * The world of one read: `cat` is the catalog its root's query reads (`catalog_for`), `rows` every stored row of a
 * model (a join table's too), `scope` the reader's, absent for an unscoped read.
 */
export const world_of = (
	cat: Catalog,
	o: {
		readonly root: string;
		readonly query?: string | undefined;
		readonly scope?: Scope | undefined;
		readonly rows: (model: string) => readonly StoredRow[];
	}
): World => {
	const level = (path: string): ExposureInfo | undefined => {
		const model = cat.models.get(path);
		return (
			cat.layers.get(path) ??
			cat.exposures.get(path) ??
			(model === undefined
				? undefined
				: { name: path, path, model, fields: 'all', relations: 'all' })
		);
	};
	const key = (c: ExposureInfo) => c.model.key[0] ?? 'id';
	return {
		rows: o.rows,
		hop: (at, rel, target) => {
			const c = level(at),
				t = c === undefined ? undefined : reached(cat, c, rel, target),
				how = c === undefined ? undefined : relationship_of(c, rel, target);
			if (c === undefined || t === undefined || how === undefined)
				return { at: target, linked: () => false };
			const from = key(c),
				to = key(t);
			return {
				at: t.path,
				linked:
					how.kind === 'one'
						? (row, other) => (row[how.fk] ?? null) !== null && other[to] === row[how.fk]
						: how.kind === 'many'
							? (row, other) => (row[from] ?? null) !== null && other[how.column] === row[from]
							: (row, other) =>
									o
										.rows(how.table)
										.some((pair) => pair[how.from] === row[from] && pair[how.to] === other[to])
			};
		},
		// the statement's own query for its root's levels, `default` for any other root's (`Build.queryOf`)
		scope: (at) =>
			o.scope?.rows(at, at.split('.', 1)[0] === o.root ? (o.query ?? DEFAULT_QUERY) : DEFAULT_QUERY)
	};
};
