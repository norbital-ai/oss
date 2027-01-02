// Direct-import formal verification of production `semantics.kernel.ts` `answer` and its order.
// Proves a read's order is total with PostgreSQL's null placement (ascending last, descending first) and ties broken
// by key; pages taken one after another by cursor are the whole answer, no row lost or repeated; a scope only narrows,
// and a reader's own arm crosses a relationship unscoped; the quantifiers agree with each other and a count is the
// number of related rows the reader reads; and across a hop the database is asked only when a row it could decide is
// there. Bounds: three accounts with a region of null, 1 or 2 each; three orders on two of them, one amount varied;
// four scopes; pages of 1 and 2.
import {
	answer,
	compareKeysetTuple,
	compareOrderedKey,
	judge,
	type JudgeEnv,
	type StoredRow
} from './semantics.kernel.ts';
import type { Cmp, Pred } from '../ir.ts';

type Value = 'null' | 'one' | 'two';
type Dir = 'asc' | 'desc';
/** How the reader reads: everything; nothing; all but the first account and the first order; or the accounts that have an order, through an arm that crosses to orders it does not otherwise read. */
type Scope = 'unscoped' | 'hidden' | 'scoped' | 'by_orders';

let first: Value = 'null';
let second: Value = 'one';
let third: Value = 'one';
let dir: Dir = 'asc';
let scope: Scope = 'unscoped';

export function regions(a: Value, b: Value, c: Value) {
	first = a;
	second = b;
	third = c;
}
export function page(by: Dir, as: Scope) {
	dir = by;
	scope = as;
}

const int = (value: Value): number | null => (value === 'null' ? null : value === 'one' ? 1 : 2);
const field = (name: string, pg: string) => [name, { name, column: name, pg }] as const;
const MODELS: JudgeEnv['models'] = new Map([
	['accounts', { key: ['id'], fields: new Map([field('id', 'text'), field('region', 'int4')]) }],
	[
		'orders',
		{
			key: ['id'],
			fields: new Map([field('id', 'text'), field('account', 'text'), field('n', 'int4')])
		}
	]
]);
const accounts = (): readonly StoredRow[] => [
	{ id: 'a1', region: int(first) },
	{ id: 'a2', region: int(second) },
	{ id: 'a3', region: int(third) }
];
/** The first account has two orders (the second one's amount varies), the second one, the third none. */
const orders = (): readonly StoredRow[] => [
	{ id: 'o1', account: 'a1', n: 1 },
	{ id: 'o2', account: 'a1', n: int(second) },
	{ id: 'o3', account: 'a2', n: 2 }
];
const TRUE: Pred = { t: 'const', value: true };
const DATABASE: Pred = { t: 'search', text: 'x' };
const NOT_FIRST: Pred = { t: 'cmp', field: 'id', op: 'ne', arg: { _tag: 'Lit', value: 'a1' } };
const NOT_FIRST_ORDER: Pred = {
	t: 'cmp',
	field: 'id',
	op: 'ne',
	arg: { _tag: 'Lit', value: 'o1' }
};
const many = (q: 'some' | 'none' | 'every', pred: Pred): Pred => ({
	t: 'many',
	rel: 'orders',
	target: 'orders',
	q,
	pred
});
/** The row test over the tables, read as `as` says. */
const env = (as: Scope): JudgeEnv => ({
	models: MODELS,
	stored: {
		field: (described, row) => row[described.column],
		order: (_, l, r) =>
			(typeof l === 'number' && typeof r === 'number') ||
			(typeof l === 'string' && typeof r === 'string')
				? l < r
					? -1
					: l > r
						? 1
						: 0
				: undefined,
		range: () => undefined,
		instant: () => undefined,
		equal: (l, r) => l === r
	},
	operand: () => null,
	now: '',
	invalid: (message) => new Error(message),
	world: {
		rows: (model) => (model === 'accounts' ? accounts() : orders()),
		hop: (at, rel) => ({
			at: `${at}.${rel}`,
			linked: (row, other) => other['account'] === row['id']
		}),
		scope: (at) =>
			as === 'unscoped'
				? undefined
				: as === 'hidden'
					? []
					: as === 'scoped'
						? [at === 'accounts' ? NOT_FIRST : NOT_FIRST_ORDER]
						: at === 'accounts'
							? [many('some', TRUE)]
							: []
	}
});
/** The orders of `account` the reader reads at the level a hop from accounts reaches. */
const visible = (account: StoredRow): readonly StoredRow[] =>
	orders().filter(
		(order) =>
			order['account'] === account['id'] &&
			(scope === 'unscoped' || (scope === 'scoped' && order['id'] !== 'o1'))
	);
const ORDER = () => [{ field: 'region', dir }];
/** A law about the orders alone is told once for each amount and scope: the accounts' regions and the sort do not enter it. */
const repeats = (): boolean => first !== 'null' || third !== 'null' || dir !== 'asc';
const ids = (rows: readonly StoredRow[] | undefined) => (rows ?? []).map((row) => row['id']);

/** The order is total: nulls last ascending and first descending, equal regions by key, descending the reverse. */
export function theOrderIsTotalWithNullsWhereTheDatabasePutsThem() {
	// (the order is the same whatever the reader reads: told once)
	if (scope !== 'unscoped') return true;
	const rows = answer(env(scope), { model: 'accounts', order: ORDER() });
	if (rows === undefined || rows.length !== 3) return false;
	return rows.every((row, i) => {
		const next = rows[i + 1];
		if (next === undefined) return true;
		const a = row['region'] ?? null,
			b = next['region'] ?? null;
		const value = typeof a === 'number' && typeof b === 'number' ? (a < b ? -1 : a > b ? 1 : 0) : 0;
		const by = compareOrderedKey(dir, a === null, b === null, value);
		const flipped = compareOrderedKey(
			dir === 'asc' ? 'desc' : 'asc',
			a === null,
			b === null,
			value
		);
		const whole = compareKeysetTuple(
			[dir, 'asc'],
			[
				{ aNull: a === null, bNull: b === null, cmp: value },
				{ aNull: false, bNull: false, cmp: String(row['id']) < String(next['id']) ? -1 : 1 }
			]
		);
		return (
			(by < 0 || (by === 0 && String(row['id']) < String(next['id']))) &&
			whole === -1 &&
			by + flipped === 0 &&
			(a !== null || b === null || dir === 'desc') &&
			(b !== null || a === null || dir === 'asc')
		);
	});
}

/** Pages of at most their size, each taken from the last row of the one before, are the whole answer: no row lost or repeated. */
export function pagesByCursorAreTheWholeAnswer() {
	const test = env(scope),
		whole = ids(answer(test, { model: 'accounts', order: ORDER() }));
	return [1, 2].every((size) => {
		const paged: unknown[] = [];
		let after: StoredRow | undefined;
		for (let turn = 0; turn < 4; turn++) {
			const rows = answer(test, {
				model: 'accounts',
				order: ORDER(),
				limit: size,
				...(after === undefined ? {} : { after: [after['region'] ?? null, after['id'] ?? null] })
			});
			if (rows === undefined || rows.length > size) return false;
			if (rows.length === 0) break;
			paged.push(...ids(rows));
			after = rows.at(-1);
		}
		return paged.length === whole.length && paged.every((id, i) => id === whole[i]);
	});
}

/**
 * A scope only narrows: its rows are the unscoped answer's, less those it hides, in the same order. A reader's own arm
 * crosses a relationship unscoped: an account is read by the orders it has, though the reader reads no order.
 */
export function aScopeOnlyNarrows() {
	if (scope === 'unscoped') return true;
	const all = ids(answer(env('unscoped'), { model: 'accounts', order: ORDER() })),
		seen = ids(answer(env(scope), { model: 'accounts', order: ORDER() }));
	const expected =
		scope === 'hidden' ? [] : all.filter((id) => id !== (scope === 'scoped' ? 'a1' : 'a3'));
	return seen.length === expected.length && seen.every((id, i) => id === expected[i]);
}

/** `none` is not `some`; `every` is `none` of those failing; a count is the number of its orders the reader reads. */
export function theQuantifiersAgree() {
	if (repeats()) return true;
	const test = env(scope);
	const holds: Pred = { t: 'cmp', field: 'n', op: 'eq', arg: { _tag: 'Lit', value: int(second) } };
	const OPS: readonly Cmp[] = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte'];
	return accounts().every((row) => {
		const is = (p: Pred) => judge(test, 'accounts', p, row);
		const read = visible(row);
		const passing = read.filter((order) => int(second) !== null && order['n'] === int(second));
		return (
			is(many('some', holds)) === passing.length > 0 &&
			is(many('none', holds)) === !is(many('some', holds)) &&
			is(many('every', holds)) === is(many('none', { t: 'not', of: holds })) &&
			is(many('every', holds)) === (passing.length === read.length) &&
			[0, 1, 2].every((n) =>
				OPS.every((op) => {
					const counted = is({ t: 'count', rel: 'orders', target: 'orders', op, n });
					const by = read.length < n ? -1 : read.length > n ? 1 : 0;
					return (
						counted ===
						(op === 'eq'
							? by === 0
							: op === 'ne'
								? by !== 0
								: op === 'lt'
									? by < 0
									: op === 'lte'
										? by <= 0
										: op === 'gt'
											? by > 0
											: by >= 0)
					);
				})
			)
		);
	});
}

/** Across a hop the database is asked only when an order the reader reads is there for it to decide. */
export function acrossAHopTheDatabaseIsAskedOnlyForARowThatIsThere() {
	if (repeats()) return true;
	const test = env(scope);
	return accounts().every((row) => {
		const there = visible(row).length > 0;
		const is = (p: Pred) => judge(test, 'accounts', p, row);
		return (
			is(many('some', DATABASE)) === (there ? undefined : false) &&
			is(many('none', DATABASE)) === (there ? undefined : true) &&
			is(many('every', DATABASE)) === (there ? undefined : true) &&
			// a part that settles it needs no asking
			is({ t: 'and', of: [many('some', DATABASE), { t: 'const', value: false }] }) === false
		);
	});
}
