// Direct-import formal verification of production `commit-plan.kernel.ts`: what it answers of a graph of tables, for
// every small graph. Proves each order lists each of its tables once and no other, and puts two tables the way the edge
// between them asks wherever no cycle asks for both ways; that a large act keeps every write, in an order its edges
// allow, and is not split around a cycle; that a delete reaches the tables its cascades lead to and no other; and that
// the affected tables are those the writes, the cascades, the unlinks and the roll-ups reach, each once, in order. Each
// answer is compared with the paths of the graph, never with another answer of the kernel. Bounds: three tables; two
// edges of any kind, or three cascades (a cycle and an edge beside it); a table may name itself.
import {
	computeAffectedTables,
	orderDeleteTables,
	orderRollupTables,
	planCascadeStages,
	planSplitWriteOrder,
	type WriteOpKind
} from './commit-plan.kernel.ts';

type Table = 'a' | 'b' | 'c';
type Action = 'cascade' | 'set_null' | 'rollup';
type Edge = { readonly child: Table; readonly parent: Table; readonly action: Action };
/** One table stands before another. */
type Before = readonly [Table, Table];

const TABLES: readonly Table[] = ['a', 'b', 'c'];
const HOW: readonly Action[] = ['cascade', 'set_null', 'rollup'];
/** The sets of tables an act writes or deletes: none, one, two (an edge may lead out of them), all. */
const ALONE: readonly (readonly Table[])[] = [[], ['a'], ['b'], ['c']];
const TOGETHER: readonly (readonly Table[])[] = [['a', 'b'], ['a', 'c'], ['b', 'c'], TABLES];

let edges: readonly Edge[] = [];

const placeOf = ({ child, parent, action }: Edge): number =>
	HOW.indexOf(action) * 9 + TABLES.indexOf(child) * 3 + TABLES.indexOf(parent);
/** One more edge; they are taken in one order, so each graph is met once. */
export function relates(child: Table, parent: Table, action: Action) {
	const edge: Edge = { child, parent, action };
	const last = edges.at(-1);
	if (last !== undefined && placeOf(edge) <= placeOf(last)) return;
	const most = action === 'cascade' ? 3 : 2;
	if (edges.length < most) edges = [...edges, edge];
}

/** The tables `pairs` lead to from any of `from`, by one step or more. */
const ledTo = (from: readonly Table[], pairs: readonly Before[]): readonly Table[] => {
	let reached: readonly Table[] = [];
	for (const _ of TABLES)
		reached = TABLES.filter((table) =>
			pairs.some(([a, b]) => b === table && (from.includes(a) || reached.includes(a)))
		);
	return reached;
};
/** Whether `order` is `members`, each once, every pair the way it asks where no cycle asks for both. */
const orders = (
	order: readonly string[],
	members: readonly Table[],
	pairs: readonly Before[]
): boolean => {
	const own = pairs.filter(([a, b]) => a !== b && members.includes(a) && members.includes(b));
	return (
		order.length === members.length &&
		members.every((table) => order.includes(table)) &&
		own.every(([a, b]) => order.indexOf(a) < order.indexOf(b) || ledTo([b], own).includes(a))
	);
};
/** The functions that take an edge whatever its action are asked of each graph once. */
const plain = (): boolean => edges.every(({ action }) => action === 'cascade');
const childFirst = (): readonly Before[] => edges.map(({ child, parent }) => [child, parent]);
const referencing = () => edges.map(({ child, parent }) => ({ from: child, to: parent }));

/** Deleted tables, each once and no other, children before the parents they name. */
export function deletesAreOrderedChildrenFirst() {
	return (
		!plain() ||
		TOGETHER.every((deleted) =>
			orders(orderDeleteTables(new Set(deleted), referencing()), deleted, childFirst())
		)
	);
}

/** Every table once, a roll-up's children before the parent they feed. */
export function rollupsRunAfterTheChildrenTheyAdd() {
	return (
		!plain() ||
		orders(
			orderRollupTables(TABLES, (table) =>
				edges.filter(({ parent }) => parent === table).map(({ child }) => child)
			),
			TABLES,
			childFirst()
		)
	);
}

type Write = { readonly model: Table; readonly op: WriteOpKind; readonly at: number };
/** A delete, an update and a create of each table, the deletes first. */
const writesOf = (tables: readonly Table[]): readonly Write[] =>
	(['delete', 'update', 'create'] as const)
		.flatMap((op) => tables.map((model) => ({ model, op })))
		.map((write, at) => ({ ...write, at }));
/** Whether `first` must be written before `second`. */
const precedes = (first: Write, second: Write): boolean => {
	const gone = second.op === 'delete';
	if ((first.op === 'delete') !== gone) return gone;
	if (first.model === second.model) return first.at < second.at;
	return edges.some(({ child, parent }) =>
		gone
			? child === first.model && parent === second.model
			: parent === first.model && child === second.model
	);
};
/**
 * An act too large for one statement keeps every write once: creates and updates first, parents before children, then
 * deletes, children before parents, a table's own in the order given. One whose tables name themselves or each other
 * around stays whole.
 */
export function aLargeActSplitsInTheOrderItsEdgesAsk() {
	return (
		!plain() ||
		TOGETHER.every((written) => {
			const writes = writesOf(written);
			const ordered = planSplitWriteOrder({
				writes,
				modeKind: 'ordinary',
				hasNotices: false,
				totalBytes: 1,
				maxRows: 1,
				maxBytes: 1,
				edges: referencing(),
				deleteCrossConflict: false
			});
			const own = childFirst().filter(([a, b]) => written.includes(a) && written.includes(b));
			if (written.some((table) => ledTo([table], own).includes(table)))
				return ordered === undefined;
			return (
				ordered !== undefined &&
				ordered.length === writes.length &&
				writes.every((write) => ordered.includes(write)) &&
				ordered.every((second, at) =>
					ordered.slice(at + 1).every((first) => !precedes(first, second))
				)
			);
		})
	);
}

const cascading = (): readonly Before[] =>
	edges.flatMap(({ child, parent, action }) =>
		action === 'cascade' ? [[parent, child] as const] : []
	);
const unlinking = (): readonly Before[] =>
	edges.flatMap(({ child, parent, action }) =>
		action === 'set_null' ? [[parent, child] as const] : []
	);
const referential = () =>
	edges.flatMap(({ child, parent, action }) =>
		action === 'rollup' ? [] : [{ child, parent, action }]
	);
const among = (tables: readonly Table[]): readonly Table[] =>
	TABLES.filter((table) => tables.includes(table));

/**
 * A delete takes the tables its cascades lead to, each once and no other, parents first, and names each table with an
 * unlink once; one that cascades around through several tables is refused at a table of that cycle.
 */
export function aDeleteTakesWhatItsCascadesReach() {
	if (edges.some(({ action }) => action === 'rollup')) return true;
	const pairs = cascading(),
		between = pairs.filter(([a, b]) => a !== b);
	return [...ALONE, TABLES].every((deleted) => {
		const plan = planCascadeStages(new Set(deleted), referential());
		const reached = among([...deleted, ...ledTo(deleted, pairs)]);
		const around = reached.filter((table) => ledTo([table], between).includes(table));
		if (!plan.ok) return around.some((table) => table === plan.cycleAt);
		const unlinked = TABLES.filter((table) => unlinking().some(([, child]) => child === table));
		return (
			around.length === 0 &&
			orders(plan.deleteOrder, reached, pairs) &&
			plan.setNullTables.length === unlinked.length &&
			unlinked.every((table) => plan.setNullTables.includes(table))
		);
	});
}

/** The acts asked of each graph: the table deleted, and the one updated. */
const ACTS: readonly (readonly [Table | 'none', Table | 'none'])[] = [
	['none', 'a'],
	['none', 'b'],
	['none', 'c'],
	['a', 'none'],
	['b', 'none'],
	['c', 'none'],
	['a', 'b'],
	['b', 'a']
];
/**
 * The affected tables are those written, those a delete cascades to or unlinks, and those that roll any of them up,
 * each once and in order; a write that deletes nothing cascades nowhere.
 */
export function theAffectedTablesAreThoseReached() {
	if (edges.length > 2) return true;
	const adds: readonly Before[] = edges.flatMap(({ child, parent, action }) =>
		action === 'rollup' ? [[child, parent] as const] : []
	);
	return ACTS.every(([deleted, updated]) => {
		const gone = deleted === 'none' ? [] : [deleted, ...ledTo([deleted], cascading())];
		const touched = [
			...gone,
			...unlinking().flatMap(([parent, child]) => (gone.includes(parent) ? [child] : [])),
			...(updated === 'none' ? [] : [updated])
		];
		const expected = among([...touched, ...ledTo(touched, adds)]);
		const affected = computeAffectedTables(
			[
				...(updated === 'none' ? [] : [{ model: updated, op: 'update' as const }]),
				...(deleted === 'none' ? [] : [{ model: deleted, op: 'delete' as const }])
			],
			TABLES,
			referential(),
			(model) => adds.flatMap(([child, parent]) => (parent === model ? [child] : []))
		);
		return affected.join() === expected.join();
	});
}
