// Direct-import formal verification of production `semantics.kernel.ts` `standing` against `judge`.
// Proves, for a condition of every kind: the grade says "database" exactly where the row test leaves the verdict to it;
// a joined condition takes the least grade of its parts; and what the database may answer differently (text order, a
// dotted field, a composed member) is never graded exact. Bounds: one sample of each kind, on a filled and an empty row.
import {
	judge,
	standing,
	type JudgeEnv,
	type Standing,
	type StoredRow
} from './semantics.kernel.ts';
import type { Pred } from '../ir.ts';
import type { Json } from '../values-pure.ts';

type Kind =
	| 'const'
	| 'and'
	| 'or'
	| 'not'
	| 'cmp'
	| 'like'
	| 'text'
	| 'age'
	| 'in'
	| 'null'
	| 'has'
	| 'period'
	| 'bound'
	| 'geo'
	| 'one'
	| 'many'
	| 'count'
	| 'agg'
	| 'path'
	| 'each'
	| 'arm'
	| 'json'
	| 'search'
	| 'similar'
	| 'sync';

let kind: Kind = 'const';

export function sample(next: Kind) {
	kind = next;
}

const field = (name: string, pg: string, period_of?: 'date') =>
	[name, { name, column: name, pg, ...(period_of === undefined ? {} : { period_of }) }] as const;
const MODELS: JudgeEnv['models'] = new Map([
	[
		't',
		{
			key: ['id'],
			fields: new Map([
				field('a', 'int4'),
				field('label', 'text'),
				field('tags', 'text[]'),
				field('doc', 'jsonb'),
				field('span', 'daterange', 'date'),
				field('at', 'timestamptz'),
				field('spot', 'point')
			])
		}
	]
]);
const isObject = (value: Json): value is { readonly [key: string]: Json } =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
/** Stored values as they are: a number of seconds is its instant, a period its `{ from, to }`. */
const ENV: JudgeEnv = {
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
		range: (_, value) =>
			isObject(value) && typeof value['from'] === 'string'
				? { from: value['from'], to: typeof value['to'] === 'string' ? value['to'] : '' }
				: undefined,
		instant: (value) =>
			typeof value === 'number'
				? BigInt(value) * 1_000_000_000n
				: typeof value === 'string'
					? BigInt(value) * 1_000_000_000n
					: undefined,
		equal: (l, r) => JSON.stringify(l) === JSON.stringify(r)
	},
	operand: () => 1,
	now: '100',
	invalid: (message) => new Error(message)
};
const ROWS: readonly StoredRow[] = [
	{
		a: 1,
		label: 'Ab',
		tags: ['x'],
		doc: { k: 1 },
		span: { from: '2026-01-01', to: '2026-02-01' },
		at: 10,
		spot: { lat: 1, lng: 1 }
	},
	{ a: null, label: null, tags: null, doc: null, span: null, at: null, spot: null }
];

const TRUE: Pred = { t: 'const', value: true };
const EXACT: Pred = { t: 'null', field: 'a', is: true };
const MEMORY: Pred = { t: 'geo', field: 'spot', near: [{ lat: 1, lng: 1 }, 10] };
const DATABASE: Pred = { t: 'search', text: 'x' };
const SAMPLES: { readonly [K in Kind]: Pred } = {
	const: TRUE,
	and: { t: 'and', of: [EXACT, TRUE] },
	or: { t: 'or', of: [EXACT, TRUE] },
	not: { t: 'not', of: EXACT },
	cmp: { t: 'cmp', field: 'a', op: 'lt', arg: { _tag: 'Lit', value: 2 } },
	like: { t: 'like', field: 'label', pattern: 'a%' },
	text: { t: 'text', field: 'label', mode: 'folded', value: 'AB' },
	age: { t: 'age', field: 'at', seconds: 5 },
	in: { t: 'in', field: 'a', negated: false, args: [1, 2] },
	null: { t: 'null', field: 'a', is: false },
	has: { t: 'has', field: 'tags', arg: 'x' },
	period: {
		t: 'period',
		field: 'span',
		op: 'contains',
		arg: { _tag: 'Lit', value: '2026-01-15' }
	},
	bound: { t: 'bound', field: 'span', of: 'date', end: 'hi', test: { op: 'null', is: false } },
	geo: MEMORY,
	one: { t: 'one', rel: 'r', target: 't', pred: TRUE },
	many: { t: 'many', rel: 'r', target: 't', q: 'some', pred: TRUE },
	count: { t: 'count', rel: 'r', target: 't', op: 'gt', n: 0 },
	agg: { t: 'agg', rel: 'r', target: 't', fn: 'sum', of: 'a', op: 'gt', arg: 0 },
	path: { t: 'path', field: 'doc', path: ['k'], pg: 'int4', test: { op: 'eq', arg: 1 } },
	each: { t: 'each', field: 'doc', path: ['k'], q: 'some', pred: TRUE },
	arm: { t: 'arm', field: 'doc', path: ['k'], arm: 'x', pred: TRUE },
	json: { t: 'json', field: 'doc', contains: { k: 1 } },
	search: DATABASE,
	similar: { t: 'similar', to: 'x', top: 1 },
	sync: { t: 'sync', sync: 's', status: ['ok'] }
};
/** Every kind of predicate is a `Kind`: a new one does not compile here until it has a sample. */
const kindOf = (p: Pred): Kind => p.t;

const grade = (p: Pred): Standing => standing(MODELS, 't', p);
const least = (a: Standing, b: Standing): Standing =>
	a === 'database' || b === 'database'
		? 'database'
		: a === 'memory' || b === 'memory'
			? 'memory'
			: 'exact';
/** `p` beside each grade of condition, and negated: the joins a reader's filter and its policy make. */
const joined = (p: Pred): readonly (readonly [Pred, Standing])[] => [
	[p, grade(p)],
	[{ t: 'not', of: p }, grade(p)],
	[{ t: 'and', of: [p, EXACT] }, grade(p)],
	[{ t: 'or', of: [MEMORY, p] }, least(grade(p), 'memory')],
	[{ t: 'and', of: [p, DATABASE] }, 'database']
];

/** A joined condition is graded by the least of its parts. */
export function aJoinedConditionTakesTheLeastGradeOfItsParts() {
	const p = SAMPLES[kind];
	return kindOf(p) === kind && joined(p).every(([tree, expected]) => grade(tree) === expected);
}

/** One condition alone: the grade is "database" exactly where the row test answers undefined. */
export function theGradeSaysDatabaseExactlyWhereTheRowTestDoes() {
	const p = SAMPLES[kind];
	return ROWS.every((row) => (grade(p) === 'database') === (judge(ENV, 't', p, row) === undefined));
}

/** Whatever is not graded "database" the row test answers, on every row: nobody screened by the grade meets undefined. */
export function aGradeBelowDatabaseIsAlwaysAnswered() {
	return joined(SAMPLES[kind]).every(
		([tree, expected]) =>
			expected === 'database' || ROWS.every((row) => judge(ENV, 't', tree, row) !== undefined)
	);
}

/** What PostgreSQL may answer differently is never exact: text order, a dotted field, a composed member. */
export function whatTheDatabaseMayAnswerDifferentlyIsNeverExact() {
	const p = SAMPLES[kind];
	switch (p.t) {
		case 'cmp':
			return (
				grade({ ...p, field: 'label' }) === 'memory' &&
				grade({ ...p, field: 'label', op: 'eq' }) === 'exact' &&
				grade({ ...p, field: 'label', op: 'ne' }) === 'exact' &&
				grade({ ...p, field: 'ref.t' }) === 'memory' &&
				grade({ ...p, arg: { _tag: 'Field', field: 'ref.t' } }) === 'memory'
			);
		case 'in':
			return (
				grade({ ...p, field: 'ref.t' }) === 'memory' &&
				grade({ ...p, args: { _tag: 'Member', member: 'm', field: 'a' } }) === 'database'
			);
		case 'null':
		case 'like':
		case 'text':
		case 'age':
		case 'has':
		case 'json':
			return grade(p) === 'exact' && grade({ ...p, field: 'ref.t' }) === 'memory';
		case 'geo':
		case 'period':
		case 'bound':
			return grade(p) === 'memory';
		default:
			return kind.length > 0;
	}
}
