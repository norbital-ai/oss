// Direct-import formal verification of production `plan.kernel.ts` against the meaning of a read (`semantics.kernel.ts`).
// Proves the way of a page that reads keeps exactly the rows the read means, whatever the set's count against its
// bounds: from the related side or by key while the set is whole, through the relationship once it is cut short; and
// that a row tested as the statement runs (`either`), or through the relationship alone, is kept the same. For an
// `is`, and for `some`, `none` and `every` of a row's children; the related rows scoped, unscoped or all hidden.
// The set, its count and each test are modelled as the SQL the compiler prints for them (`sql.ts` `hop`, `pred`),
// comments quoting it; which way reads, how far the set is counted and what its count is tested against are the
// kernel's own values. A hop's own set found through a second hop is not modelled.
// Bounds: two accounts and three orders, one order linked to either account or to none; every region of each account
// (null, 1, 2) or every amount of the orders; four pairs of bounds from "hold nothing" to "hold everything".
import {
	COUNTED,
	PAGE_RUNS,
	choosePage,
	chooseTest,
	holds,
	valueOf,
	within,
	type Bounds,
	type Narrow,
	type Way
} from './plan.kernel.ts';
import { answer, judge, type JudgeEnv, type StoredRow } from './semantics.kernel.ts';
import type { Pred } from '../ir.ts';
import type { Json } from '../values-pure.ts';

type Read = 'orders_is' | 'accounts_some' | 'accounts_none' | 'accounts_every';
type Scope = 'unscoped' | 'hidden' | 'scoped';
type Link = 'a1' | 'a2' | 'none';
type Held = 'nothing' | 'one' | 'one_by_key' | 'everything';
const HELD: readonly Held[] = ['nothing', 'one', 'one_by_key', 'everything'];

let read: Read = 'orders_is';
let scope: Scope = 'unscoped';
let link: Link = 'a2';

export function ask(next: Read) {
	read = next;
}
export function see(as: Scope) {
	scope = as;
}
export function point(to: Link) {
	link = to;
}

/** The page's bounds (`d` to read from the related side, `m` to test by key): what statistics would have made them. */
const boundsOf = (held: Held): Bounds =>
	held === 'nothing'
		? { d: 0, m: 0 }
		: held === 'one'
			? { d: 1, m: 1 }
			: held === 'one_by_key'
				? { d: 0, m: 1 }
				: { d: 3, m: 3 };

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
const VALUES: readonly (number | null)[] = [null, 1, 2];
type Tables = { readonly accounts: readonly StoredRow[]; readonly orders: readonly StoredRow[] };
const tables = (regions: readonly Json[], amounts: readonly Json[]): Tables => ({
	accounts: [
		{ id: 'a1', region: regions[0] ?? null },
		{ id: 'a2', region: regions[1] ?? null }
	],
	orders: [
		{ id: 'o1', account: 'a1', n: amounts[0] ?? null },
		{ id: 'o2', account: link === 'none' ? null : link, n: amounts[1] ?? null },
		{ id: 'o3', account: 'a1', n: amounts[2] ?? null }
	]
});
/** Every pair of tables within the bounds: what the read's hop tests is varied, the rest held. */
const everyWorld = (keeps: (world: Tables) => boolean): boolean =>
	read === 'orders_is'
		? VALUES.every((r1) => VALUES.every((r2) => keeps(tables([r1, r2], [1, 1, 1]))))
		: [1, 2].every((n1) =>
				VALUES.every((n2) => [null, 1].every((n3) => keeps(tables([1, 1], [n1, n2, n3]))))
			);

/** The related level's arm when scoped: the reader reads neither the first account nor the first order. */
const HIDES_FIRST: { readonly accounts: Pred; readonly orders: Pred } = {
	accounts: { t: 'cmp', field: 'id', op: 'ne', arg: { _tag: 'Lit', value: 'a1' } },
	orders: { t: 'cmp', field: 'id', op: 'ne', arg: { _tag: 'Lit', value: 'o1' } }
};
const INNER: { readonly accounts: Pred; readonly orders: Pred } = {
	accounts: { t: 'cmp', field: 'region', op: 'eq', arg: { _tag: 'Lit', value: 1 } },
	orders: { t: 'cmp', field: 'n', op: 'eq', arg: { _tag: 'Lit', value: 1 } }
};
const env = (world: Tables): JudgeEnv => ({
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
		rows: (model) => (model === 'accounts' ? world.accounts : world.orders),
		hop: (at, rel) => ({
			at: `${at}.${rel}`,
			linked:
				rel === 'account'
					? (row, other) => other['id'] === row['account']
					: (row, other) => other['account'] === row['id']
		}),
		// a root reads every row; the level a hop reaches is scoped as the state says
		scope: (at) =>
			!at.includes('.') || scope === 'unscoped'
				? undefined
				: scope === 'hidden'
					? []
					: [at.startsWith('orders') ? HIDES_FIRST.accounts : HIDES_FIRST.orders]
	}
});

const root = (): 'orders' | 'accounts' => (read === 'orders_is' ? 'orders' : 'accounts');
const filter = (): Pred =>
	read === 'orders_is'
		? { t: 'one', rel: 'account', target: 'accounts', pred: INNER.accounts }
		: {
				t: 'many',
				rel: 'orders',
				target: 'orders',
				q: read === 'accounts_some' ? 'some' : read === 'accounts_none' ? 'none' : 'every',
				pred: INNER.orders
			};

/**
 * The hop as the statement resolves it under the bounds `held` gives, and each test of a row against it. The related rows the reader reads that
 * pass the hop's filter (`every` reads those failing, `NOT COALESCE(pred, false)`) give its set, counted no further
 * than `COUNTED`, and its count read against the bounds:
 *   SELECT <value> AS k FROM <related> x WHERE <scope> AND <filter> AND <value> IS NOT NULL … LIMIT <counted>
 *   SELECT h.n <= x.d AS v, h.n <= x.m AS m FROM (SELECT count(*) AS n FROM <set>) h, <bounds> x
 */
const resolved = (test: JudgeEnv, world: Tables) => {
	const from = root(),
		related = from === 'orders' ? 'accounts' : 'orders',
		rows = related === 'accounts' ? world.accounts : world.orders;
	const p = filter();
	const every = p.t === 'many' && p.q === 'every',
		negated = p.t === 'many' && p.q !== 'some';
	const passing = rows.filter((other) => {
		const visible =
			scope === 'unscoped'
				? true
				: scope === 'hidden'
					? false
					: judge(test, related, HIDES_FIRST[related], other) === true;
		const passes = judge(test, related, INNER[related], other) === true;
		return visible && (every ? !passes : passes);
	});
	// an `is` leaves by its own column and holds the related key; a quantifier leaves by the key and holds the child's column
	const column = (row: StoredRow): Json =>
		from === 'orders' ? (row['account'] ?? null) : (row['id'] ?? null);
	const whole = passing
		.map((other): Json => (from === 'orders' ? (other['id'] ?? null) : (other['account'] ?? null)))
		.filter((k) => k !== null);
	// `EXISTS (SELECT 1 FROM <related> t WHERE <link> AND <scope> AND <cond>)`
	const exists = (row: StoredRow) =>
		passing.some((other) =>
			from === 'orders' ? other['id'] === row['account'] : other['account'] === row['id']
		);
	return (held: Held) => {
		const of = boundsOf(held);
		const set = whole.slice(0, valueOf(COUNTED, of));
		const narrow: Narrow = {
			v: within('v', { ...of, n: set.length }),
			m: within('m', { ...of, n: set.length })
		};
		// `(<column> = ANY(ARRAY(SELECT k FROM <set>)))`, `COALESCE(<column> IN (SELECT k FROM <set>), false)`
		const member = (row: StoredRow) => {
			const key = column(row);
			return key !== null && set.includes(key);
		};
		/** Whether the statement keeps `row`, tested as `way` says; a quantifier that is not `some` holds of the rest. */
		const keeps = (way: Way | 'either', row: StoredRow): boolean => {
			// `(CASE WHEN <m> THEN [NOT ]<member> ELSE [NOT ]EXISTS (… OFFSET 0) END)`
			const hit =
				way === 'drive' || way === 'member' || (way === 'either' && narrow.m)
					? member(row)
					: exists(row);
			return negated ? !hit : hit;
		};
		return { narrow, keeps };
	};
};

/** The way of the page that reads keeps exactly the rows the read means, and so reads the read's own page in its order. */
export function theWayThatReadsKeepsTheRowsTheReadMeans() {
	const from = root(),
		p = filter(),
		crosses = read === 'orders_is' || read === 'accounts_some';
	const plan = choosePage({
		grouped: false,
		byId: true,
		pinned: false,
		computed: false,
		arm: undefined,
		where: crosses ? true : undefined
	});
	// a page is found through an `is` or a `some`, never through `none` or `every`
	if ((plan.gate !== undefined) !== crosses) return false;
	return everyWorld((world) => {
		const test = env(world),
			rows = from === 'orders' ? world.orders : world.accounts;
		const hopUnder = resolved(test, world);
		const page = answer(test, { model: from, where: p, order: [] });
		if (page === undefined || link.length === 0) return false;
		return HELD.every((held) => {
			const hop = hopUnder(held);
			const reading = (plan.gate?.ways ?? []).filter((way) => holds(PAGE_RUNS[way], hop.narrow));
			// an ungated page tests each row as the statement runs
			const way =
				plan.gate === undefined ? chooseTest({ held: true, gate: undefined }) : reading[0];
			if (way === undefined || reading.length !== (crosses ? 1 : 0)) return false;
			const kept = rows.filter((row) => hop.keeps(way, row));
			return kept.length === page.length && kept.every((row, i) => row['id'] === page[i]?.['id']);
		});
	});
}

/**
 * A row tested outside the page's own way (under an `or`, a `not`, a layer's filter) is tested as the statement runs
 * while a set holds the hop, and through the relationship when none does: either way it is what the read means.
 */
export function aRowIsKeptTheSameHoweverItIsTested() {
	const from = root(),
		p = filter();
	const tests = [
		chooseTest({ held: true, gate: undefined }),
		chooseTest({ held: false, gate: undefined })
	];
	return everyWorld((world) => {
		const test = env(world);
		const hops = HELD.map(resolved(test, world));
		return (from === 'orders' ? world.orders : world.accounts).every((row) => {
			const meant = judge(test, from, p, row);
			return (
				scope.length > 0 && hops.every((hop) => tests.every((way) => hop.keeps(way, row) === meant))
			);
		});
	});
}
