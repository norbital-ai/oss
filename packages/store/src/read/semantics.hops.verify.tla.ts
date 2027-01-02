// Direct-import formal verification of production `semantics.kernel.ts` `answer` across a relationship.
// Proves a read's filter reaches only the related rows its reader reads at that level; that a scope only the database
// decides leaves the whole read to it, and only where a row it could decide is there; that a layer's read keeps to the
// rows its parent links to and to its own level's scope; and that a read memory cannot answer is refused or left to the
// database, never guessed.
// Bounds: three accounts, of which the first has two orders, the second one and the third none; four scopes.
import { answer, judge, type Asked, type JudgeEnv, type StoredRow } from './semantics.kernel.ts';
import type { Pred } from '../ir.ts';

/** What the reader reads of an account's orders: each; none; all but the first; or those the database finds. */
type Scope = 'each' | 'none' | 'all_but_the_first' | 'searched';

let scope: Scope = 'each';

export function readAs(next: Scope) {
	scope = next;
}

const column = (name: string, pg: string) => [name, { name, column: name, pg }] as const;
const MODELS: JudgeEnv['models'] = new Map([
	['accounts', { key: ['id'], fields: new Map([column('id', 'text'), column('token', 'uuid')]) }],
	['orders', { key: ['id'], fields: new Map([column('id', 'text'), column('n', 'int4')]) }]
]);
const [A1, A2, A3]: readonly StoredRow[] = [
	{ id: 'a1', token: 't1' },
	{ id: 'a2', token: 't2' },
	{ id: 'a3', token: 't3' }
];
const [O1, O2, O3]: readonly StoredRow[] = [
	{ id: 'o1', account: 'a1', n: 1 },
	{ id: 'o2', account: 'a1', n: 2 },
	{ id: 'o3', account: 'a2', n: 1 }
];
const rowsOf = (...rows: readonly (StoredRow | undefined)[]): readonly StoredRow[] =>
	rows.flatMap((row) => (row === undefined ? [] : [row]));
const SEARCH: Pred = { t: 'search', text: 'x' };
const NOT_FIRST: Pred = { t: 'cmp', field: 'id', op: 'ne', arg: { _tag: 'Lit', value: 'o1' } };
const ONE: Pred = { t: 'cmp', field: 'n', op: 'eq', arg: { _tag: 'Lit', value: 1 } };
const has = (pred: Pred): Pred => ({
	t: 'many',
	rel: 'orders',
	target: 'orders',
	q: 'some',
	pred
});
const count = (n: number): Pred => ({ t: 'count', rel: 'orders', target: 'orders', op: 'eq', n });
/** Every account is read, every order read on its own is; only an account's orders are scoped. */
const env = (): JudgeEnv => ({
	models: MODELS,
	stored: {
		field: (described, row) => row[described.column],
		order: ({ pg }, left, right) =>
			pg === 'uuid' || left === null || right === null
				? undefined
				: left < right
					? -1
					: left > right
						? 1
						: 0,
		range: () => undefined,
		instant: () => undefined,
		equal: (left, right) => left === right
	},
	operand: () => null,
	now: '',
	invalid: (message) => new Error(message),
	world: {
		rows: (model) => (model === 'accounts' ? rowsOf(A3, A1, A2) : rowsOf(O3, O2, O1)),
		hop: (at, rel) => ({
			at: `${at}.${rel}`,
			linked: (row, other) => other['account'] === row['id']
		}),
		scope: (at) =>
			at !== 'accounts.orders' || scope === 'each'
				? undefined
				: scope === 'none'
					? []
					: scope === 'searched'
						? [SEARCH]
						: [NOT_FIRST]
	}
});
const ids = (asked: Partial<Asked>, model = 'accounts'): string => {
	const rows = answer(env(), { model, order: [], ...asked });
	return rows === undefined ? 'the database' : rows.map((row) => row['id']).join(' ');
};
const by = <A>(answers: { readonly [S in Scope]: A }): A => answers[scope];

/** An account is found by an order its reader reads there, and by no other. */
export function aFilterReachesOnlyTheRowsReadThere() {
	return (
		ids({ where: has(ONE) }) ===
			by({
				each: 'a1 a2',
				none: '',
				all_but_the_first: 'a2',
				searched: 'the database'
			}) &&
		ids({ where: { t: 'not', of: has(ONE) } }) ===
			by({
				each: 'a3',
				none: 'a1 a2 a3',
				all_but_the_first: 'a1 a3',
				searched: 'the database'
			}) &&
		ids({ where: count(1) }) ===
			by({
				each: 'a2',
				none: '',
				all_but_the_first: 'a1 a2',
				searched: 'the database'
			})
	);
}

/** Where no order is there to be searched, nothing is left to the database; one is enough to leave it the answer. */
export function theDatabaseIsAskedOnlyAboutARowThatIsThere() {
	const alone = (row: StoredRow | undefined, where: Pred) => ids({ among: rowsOf(row), where });
	return (
		alone(A3, has(ONE)) === '' &&
		alone(A3, count(0)) === 'a3' &&
		alone(A2, count(0)) ===
			by({ each: '', none: 'a2', all_but_the_first: '', searched: 'the database' }) &&
		// a part that is false whatever the search finds settles it
		ids({ where: { t: 'and', of: [has(SEARCH), { t: 'const', value: false }] } }) === '' &&
		ids({ where: SEARCH }) === 'the database'
	);
}

/** A layer's rows are its parent's, as its own level scopes them, in their order and to their limit. */
export function aLayerKeepsToItsParentsRowsAndItsOwnScope() {
	const layer = { at: 'accounts.orders', among: rowsOf(O2, O1) };
	return (
		ids(layer, 'orders') ===
			by({
				each: 'o1 o2',
				none: '',
				all_but_the_first: 'o2',
				searched: 'the database'
			}) &&
		ids({ among: layer.among }, 'orders') === 'o1 o2' &&
		ids({}, 'orders') === 'o1 o2 o3' &&
		ids({ limit: 0 }, 'orders') === '' &&
		ids({ limit: 2 }, 'orders') === 'o1 o2' &&
		ids({ limit: 9 }, 'orders') === 'o1 o2 o3' &&
		ids({ order: [{ field: 'n', dir: 'desc' }] }, 'orders') === 'o2 o1 o3'
	);
}

const refusal = (asked: Partial<Asked>): string => {
	try {
		return ids(asked);
	} catch (error) {
		return error instanceof Error ? error.message : 'threw no error';
	}
};
/** Without rows in memory nothing is answered, and an order memory does not have is refused by its type. */
export function whatMemoryCannotAnswerIsNotGuessed() {
	const { world: _, ...without } = env();
	return (
		answer(without, { model: 'accounts', order: [] }) === undefined &&
		judge(without, 'accounts', has(ONE), { id: 'a3' }) === undefined &&
		refusal({ order: [{ field: 'token', dir: 'asc' }] }) ===
			'cannot order a uuid value in memory' &&
		refusal({ order: [{ field: 'size', dir: 'asc' }] }) ===
			"unknown field 'size' on 'accounts' (fields: id, token)" &&
		scope.length > 0
	);
}
