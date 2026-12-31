// Direct-import formal verification of production `route.kernel.ts`.
// Proves that through every sequence of opens and closes the index reaches, for a commit, exactly the open reads a scan
// of every one of them would find (`patch.kernel.ts` `captureTouchesColumns`): none is missed, and none is reached that
// the commit cannot change. Bounds: four reads over two models (one naming no columns, two naming one column each of the
// same model, one naming a column of each model), opened and closed in any order; a create, a delete, updates changing
// a named column, another, or none, updates whose images lack a column, and a commit to a model no read is open on.
import { noRoutes, reaching, routeClosed, routeOpened } from './route.kernel.ts';
import { captureTouchesColumns, diffImageColumns } from './patch.kernel.ts';
import type { Json } from '../../decl/values.ts';

type Name = 'whole' | 'status' | 'note' | 'both';
type Read = {
	readonly models: readonly string[];
	readonly columns: ReadonlyMap<string, ReadonlySet<string> | 'all'>;
};
const READS: { readonly [N in Name]: Read } = {
	whole: { models: ['orders'], columns: new Map([['orders', 'all']]) },
	status: { models: ['orders'], columns: new Map([['orders', new Set(['status'])]]) },
	note: { models: ['orders'], columns: new Map([['orders', new Set(['note'])]]) },
	both: {
		models: ['orders', 'lines'],
		columns: new Map([
			['orders', new Set(['status'])],
			['lines', new Set(['qty'])]
		])
	}
};
const NAMES: readonly Name[] = ['whole', 'status', 'note', 'both'];

const routes = noRoutes<Name>();
let whole = false;
let status = false;
let note = false;
let both = false;

const isOpen = (name: Name): boolean =>
	name === 'whole' ? whole : name === 'status' ? status : name === 'note' ? note : both;

/** A read opens, or the open one closes. */
export function turn(name: Name) {
	const { models, columns } = READS[name];
	if (isOpen(name)) routeClosed(routes, name, models, columns);
	else routeOpened(routes, name, models, columns);
	if (name === 'whole') whole = !whole;
	else if (name === 'status') status = !status;
	else if (name === 'note') note = !note;
	else both = !both;
}

type Image = Readonly<Record<string, Json>>;
const ROW: Image = { id: 'o1', status: 'open', note: 'a', title: 't' };
const COMMITS: readonly {
	readonly model: string;
	readonly old: Image | null;
	readonly next: Image | null;
}[] = [
	{ model: 'orders', old: null, next: ROW },
	{ model: 'orders', old: ROW, next: null },
	{ model: 'orders', old: ROW, next: { ...ROW, status: 'closed' } },
	{ model: 'orders', old: ROW, next: { ...ROW, note: 'b' } },
	{ model: 'orders', old: ROW, next: { ...ROW, title: 'u' } },
	// images not read whole: a column either lacks may have changed unseen
	{ model: 'orders', old: ROW, next: { id: 'o1', status: 'open', title: 'u' } },
	{
		model: 'orders',
		old: { id: 'o1', note: 'a', title: 't' },
		next: { id: 'o1', note: 'a', title: 'u' }
	},
	{ model: 'lines', old: { id: 'l1', qty: 1 }, next: { id: 'l1', qty: 2 } },
	{ model: 'lines', old: { id: 'l1', qty: 1, label: 'a' }, next: { id: 'l1', qty: 1, label: 'b' } },
	{ model: 'accounts', old: null, next: { id: 'a1' } }
];

/** The index reaches exactly the open reads a scan of them all finds. */
export function theIndexReachesWhatAScanReaches() {
	return COMMITS.every(({ model, old, next }) => {
		const changed = diffImageColumns(old, next);
		const scanned = NAMES.filter(
			(name) =>
				isOpen(name) &&
				READS[name].models.includes(model) &&
				captureTouchesColumns(old, next, changed, READS[name].columns.get(model))
		);
		const reached = new Set(reaching(routes, model, old, next, () => changed));
		return reached.size === scanned.length && scanned.every((name) => reached.has(name));
	});
}

/** A closed read leaves nothing behind: with none open the index is empty. */
export function nothingIsKeptOfAClosedRead() {
	return (
		whole ||
		status ||
		note ||
		both ||
		(routes.byModel.size === 0 && routes.byColumn.size === 0 && routes.wide.size === 0)
	);
}
