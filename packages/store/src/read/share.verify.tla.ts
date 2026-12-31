// Direct-import formal verification of production `share.kernel.ts`, over the meaning of a read (`semantics.kernel.ts`
// `answer`). A read here asks its reader what a compiled statement does: its arms at the root level, each variable its
// conditions name, the arms of every query of the model its rows' labels are read from (`sql.ts` `labelReferences`),
// and whether its rows carry their translations. Proves readers with one key read one answer, on either day, and that
// the key does not move with the clock. Bounds: two orders (one varied in team and owner), one account of two kinds,
// two days; administrators, members scoped by team, by owner and by both, two actors of one team, a reader of nothing,
// a print reader, and readers apart only in one of two arms, in which query reads a label, in the kind it reads, or in
// a team while the label's arm names them alike.
import { answer, judge, type JudgeEnv, type StoredRow } from './semantics.kernel.ts';
import { shareKey, telling, toldRows, toldValue } from './share.kernel.ts';
import type { Pred } from '../ir.ts';
import type { Json } from '../values-pure.ts';

let team: 't1' | 't2' = 't1';
let owner: 'a' | 'b' = 'a';
let kind: 'x' | 'y' = 'x';

export function order(of: 't1' | 't2', by: 'a' | 'b') {
	team = of;
	owner = by;
}
export function account(as: 'x' | 'y') {
	kind = as;
}

const field = (name: string) => [name, { name, column: name, pg: 'text' }] as const;
const MODELS: JudgeEnv['models'] = new Map([
	['orders', { key: ['id'], fields: new Map(['id', 'team', 'owner', 'due'].map(field)) }],
	['accounts', { key: ['id'], fields: new Map(['id', 'kind'].map(field)) }]
]);
/** The first order is due the first day, the second the second: each day's answer is one of them. */
const orders = (): readonly StoredRow[] => [
	{ id: 'o1', team: 't1', owner: 'a', due: 'd1' },
	{ id: 'o2', team, owner, due: 'd2' }
];
/** The account every order's label is read from. */
const labelled = (): StoredRow => ({ id: 'a1', kind });

const TRUE: Pred = { t: 'const', value: true };
const IN_TEAMS: Pred = {
	t: 'in',
	field: 'team',
	negated: false,
	args: { _tag: 'Var', text: 'actor.teams' }
};
const TEAM_ONE: Pred = { t: 'cmp', field: 'team', op: 'eq', arg: { _tag: 'Lit', value: 't1' } };
const OWN: Pred = { t: 'cmp', field: 'owner', op: 'eq', arg: { _tag: 'Var', text: 'actor.id' } };
const kindIs = (arg: Extract<Pred, { t: 'cmp' }>['arg']): Pred => ({
	t: 'cmp',
	field: 'kind',
	op: 'eq',
	arg
});
const KIND_X = kindIs({ _tag: 'Lit', value: 'x' }),
	KIND_Y = kindIs({ _tag: 'Lit', value: 'y' }),
	KIND_MINE = kindIs({ _tag: 'Var', text: 'actor.id' });
const DUE_TODAY: Pred = { t: 'cmp', field: 'due', op: 'eq', arg: { _tag: 'Var', text: 'today' } };
/** The queries of the label's model: its own, and one named. */
const QUERIES = ['default', 'card'] as const;

type Reader = {
	readonly i18n: boolean;
	readonly id: string;
	readonly teams: readonly string[];
	/** Its arms at a level of a query; an administrator's are `undefined` everywhere. */
	readonly rows: (path: string, query: string) => readonly Pred[] | undefined;
};
/** A member reading orders by `arms`, and the label's model by `own` (its `default` query) and `card`. */
const member = (
	id: string,
	teams: readonly string[],
	arms: readonly Pred[],
	own: readonly Pred[] = [TRUE],
	card: readonly Pred[] = []
): Reader => ({
	i18n: true,
	id,
	teams,
	rows: (path, query) => (path === 'orders' ? arms : query === 'default' ? own : card)
});
const administrator = (id: string): Reader => ({
	i18n: true,
	id,
	teams: [],
	rows: () => undefined
});
const READERS: readonly Reader[] = [
	administrator('z1'),
	administrator('z2'),
	member('a', ['t1'], [IN_TEAMS]),
	member('b', ['t1'], [IN_TEAMS]),
	member('c', ['t2'], [IN_TEAMS]),
	member('a', [], [OWN]),
	member('b', [], [OWN]),
	member('a', ['t1'], [OWN, IN_TEAMS]),
	member('b', ['t1'], [OWN, IN_TEAMS]),
	member('b', [], [OWN, TEAM_ONE]),
	member('b', [], [TEAM_ONE, OWN]),
	member('m', [], [], [], []),
	{ ...member('a', ['t1'], [IN_TEAMS]), i18n: false },
	member('l', [], [TRUE], [KIND_X], []),
	member('l', [], [TRUE], [KIND_Y], []),
	member('l', [], [TRUE], [], [KIND_X]),
	member('l', [], [TRUE], [], []),
	member('x', ['t1'], [IN_TEAMS], [KIND_MINE]),
	member('x', ['t2'], [IN_TEAMS], [KIND_MINE])
];
/** One read of the orders due `today` as `reader` reads them: its key, and its answer as text. */
const read = (
	reader: Reader,
	today: 'd1' | 'd2'
): { readonly key: string; readonly value: string } => {
	const told = telling(reader.i18n);
	const variable = (text: string): Json =>
		text === 'today' ? today : text === 'actor.id' ? reader.id : [...reader.teams];
	const env: JudgeEnv = {
		models: MODELS,
		stored: {
			field: (described, row) => row[described.column],
			order: (_, l, r) =>
				typeof l === 'string' && typeof r === 'string' ? (l < r ? -1 : l > r ? 1 : 0) : undefined,
			range: () => undefined,
			instant: () => undefined,
			equal: (l, r) => l === r
		},
		operand: (asked) => toldValue(told, asked, variable(asked.text)),
		now: '',
		invalid: (message) => new Error(message),
		world: {
			rows: (model) => (model === 'orders' ? orders() : [labelled()]),
			hop: (at, rel) => ({ at: `${at}.${rel}`, linked: () => true }),
			scope: (at) => toldRows(told, at, 'default', reader.rows(at, 'default'))
		}
	};
	const rows = answer(env, { model: 'orders', where: DUE_TODAY, order: [] }) ?? [];
	// a label is read through each query of its model the reader holds an arm of, whatever rows the read holds
	const label = QUERIES.map((query) =>
		toldRows(told, 'accounts', query, reader.rows('accounts', query))
	).some(
		(arms) =>
			arms === undefined || arms.some((arm) => judge(env, 'accounts', arm, labelled()) === true)
	);
	return {
		key: shareKey(told),
		value: JSON.stringify(
			rows.map((row) => ({
				...row,
				label: label ? 'A1' : null,
				...(told.i18n ? { $i18n: {} } : {})
			}))
		)
	};
};
const DAYS = ['d1', 'd2'] as const;

/** Readers with one key read one answer. */
export function readersWithOneKeyReadOneAnswer() {
	for (const today of DAYS) {
		const reads = READERS.map((reader) => read(reader, today));
		for (const [i, one] of reads.entries())
			for (const other of reads.slice(i + 1))
				if (one.key === other.key && one.value !== other.value) return false;
	}
	return true;
}

/** The clock is no reader's: a reader's key is the same on both days, though its answer is not. */
export function theKeyDoesNotMoveWithTheClock() {
	return (
		orders().length === 2 &&
		READERS.every((reader) => read(reader, 'd1').key === read(reader, 'd2').key)
	);
}
