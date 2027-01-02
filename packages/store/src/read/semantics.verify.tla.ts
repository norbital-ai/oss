// Direct-import formal verification of production `semantics.kernel.ts` `judge`.
// Proves the row test is the SQL the read compiler prints, collapsed the way a WHERE collapses it (a row is kept when
// its condition is true), and that it leaves a verdict to the database exactly when the database's answer decides it.
// Bounds: every row of three int columns, each null, 1 or 2; one comparison or membership against a literal, a field or
// a caller variable, alone or joined with a second condition by `and`, `or` and `not`.
import { judge, type JudgeEnv, type StoredRow } from './semantics.kernel.ts';
import type { Arg, Pred } from '../ir.ts';
import type { Json } from '../values-pure.ts';

type Value = 'null' | 'one' | 'two';
type Leaf =
	| 'eq'
	| 'ne'
	| 'lt'
	| 'lte'
	| 'gt'
	| 'gte'
	| 'is_null'
	| 'not_null'
	| 'in'
	| 'not_in'
	| 'in_or_null'
	| 'not_in_or_null';
type Rhs = 'literal' | 'field' | 'variable';
type Shape =
	| 'x'
	| 'not_x'
	| 'x_and_y'
	| 'x_or_y'
	| 'not_x_and_y'
	| 'not_x_or_y'
	| 'x_and_not_y'
	| 'x_or_not_y'
	| 'not_x_and_not_y'
	| 'y_and_x'
	| 'y_or_x';

let leaf: Leaf = 'eq';
let rhs: Rhs = 'literal';
let shape: Shape = 'x';

// (from the first question alone: asked from every other they would only repeat)
export function compare(next: Leaf, against: Rhs) {
	if (shape !== 'x') return;
	leaf = next;
	rhs = against;
}
export function join(tree: Shape) {
	if (shape !== 'x') return;
	shape = tree;
}

const VALUES: readonly Value[] = ['null', 'one', 'two'];
const int = (value: Value): number | null => (value === 'null' ? null : value === 'one' ? 1 : 2);
const MODELS: JudgeEnv['models'] = new Map([
	[
		't',
		{
			key: ['id'],
			fields: new Map(['a', 'b', 'c'].map((name) => [name, { name, column: name, pg: 'int4' }]))
		}
	]
]);
/** The row test of a caller whose variable holds `right`. */
const env = (right: Value): JudgeEnv => ({
	models: MODELS,
	stored: {
		field: (field, row) => row[field.column],
		order: (_, l, r) =>
			typeof l === 'number' && typeof r === 'number' ? (l < r ? -1 : l > r ? 1 : 0) : undefined,
		range: () => undefined,
		instant: () => undefined,
		equal: (l, r) => l === r
	},
	operand: () => int(right),
	now: '',
	invalid: (message) => new Error(message)
});

const TRUE: Pred = { t: 'const', value: true };
const FALSE: Pred = { t: 'const', value: false };
/** The second condition where memory decides it: `c = 1`, unknown on a null. */
const Y: Pred = { t: 'cmp', field: 'c', op: 'eq', arg: { _tag: 'Lit', value: 1 } };
/** The second condition where only the database decides it. */
const DATABASE: Pred = { t: 'search', text: 'x' };
const VARIABLE = { _tag: 'Var', text: 'actor.n' } as const;

const arg = (right: Value): Arg =>
	rhs === 'literal'
		? { _tag: 'Lit', value: int(right) }
		: rhs === 'field'
			? { _tag: 'Field', field: 'b' }
			: VARIABLE;
const x = (right: Value): Pred => {
	switch (leaf) {
		case 'is_null':
		case 'not_null':
			return { t: 'null', field: 'a', is: leaf === 'is_null' };
		case 'in':
		case 'not_in':
		case 'in_or_null':
		case 'not_in_or_null': {
			const negated = leaf === 'not_in' || leaf === 'not_in_or_null';
			const list: readonly Json[] =
				leaf === 'in' || leaf === 'not_in' ? [int(right)] : [int(right), null];
			return { t: 'in', field: 'a', negated, args: rhs === 'variable' ? VARIABLE : list };
		}
		default:
			return { t: 'cmp', field: 'a', op: leaf, arg: arg(right) };
	}
};
/** A pair of `leaf` and `rhs` that builds the condition another pair already builds. */
const repeats = (): boolean =>
	leaf === 'is_null' || leaf === 'not_null'
		? rhs !== 'literal'
		: leaf === 'in' || leaf === 'not_in'
			? rhs === 'field'
			: (leaf === 'in_or_null' || leaf === 'not_in_or_null') && rhs !== 'literal';
const not = (of: Pred): Pred => ({ t: 'not', of });
const tree = (right: Value, y: Pred): Pred => {
	const X = x(right);
	switch (shape) {
		case 'x':
			return X;
		case 'not_x':
			return not(X);
		case 'x_and_y':
			return { t: 'and', of: [X, y] };
		case 'x_or_y':
			return { t: 'or', of: [X, y] };
		case 'not_x_and_y':
			return not({ t: 'and', of: [X, y] });
		case 'not_x_or_y':
			return not({ t: 'or', of: [X, y] });
		case 'x_and_not_y':
			return { t: 'and', of: [X, not(y)] };
		case 'x_or_not_y':
			return { t: 'or', of: [X, not(y)] };
		case 'not_x_and_not_y':
			return { t: 'and', of: [not(X), not(y)] };
		case 'y_and_x':
			return { t: 'and', of: [y, X] };
		case 'y_or_x':
			return { t: 'or', of: [y, X] };
	}
};

const listed = (args: Extract<Pred, { t: 'in' }>['args']): args is readonly Json[] =>
	Array.isArray(args);
/** SQL's truth value: null is unknown. */
type Sql = boolean | null;
/** What PostgreSQL answers for the expression `sql.ts` `pred` prints for `p`, a caller variable holding `variable`. */
const sql = (p: Pred, at: StoredRow, variable: number | null): Sql => {
	const cell = (field: string): Json => at[field] ?? null;
	switch (p.t) {
		case 'const':
			return p.value;
		case 'and': {
			const parts = p.of.map((part) => sql(part, at, variable));
			return parts.includes(false) ? false : parts.includes(null) ? null : true;
		}
		case 'or': {
			const parts = p.of.map((part) => sql(part, at, variable));
			return parts.includes(true) ? true : parts.includes(null) ? null : false;
		}
		// `(NOT COALESCE(x, false))`
		case 'not':
			return !(sql(p.of, at, variable) ?? false);
		// `(a IS [NOT] NULL)`
		case 'null':
			return (cell(p.field) === null) === p.is;
		// `(a = b)`, `(a < b)`…: unknown beside a null; `(a IS DISTINCT FROM b)`: never unknown
		case 'cmp': {
			const l = cell(p.field),
				r =
					p.arg._tag === 'Lit'
						? p.arg.value
						: p.arg._tag === 'Field'
							? cell(p.arg.field)
							: variable;
			if (p.op === 'ne') return l !== r;
			if (typeof l !== 'number' || typeof r !== 'number') return null;
			return p.op === 'eq'
				? l === r
				: p.op === 'lt'
					? l < r
					: p.op === 'lte'
						? l <= r
						: p.op === 'gt'
							? l > r
							: l >= r;
		}
		// `(a = ANY($list))`, negated `(NOT COALESCE(…, false))`; a variable's value is its list, none when null
		case 'in': {
			const value = cell(p.field),
				bound = listed(p.args) ? p.args : variable === null ? [] : [variable];
			const hit: Sql =
				bound.length === 0
					? false
					: value === null
						? null
						: bound.includes(value)
							? true
							: bound.includes(null)
								? null
								: false;
			return p.negated ? !(hit ?? false) : hit;
		}
		default:
			return null;
	}
};

/** The second condition each way it can stand, with the row's `c` that makes it so. */
const SECONDS: readonly (readonly [Pred, Value])[] = [
	[Y, 'null'],
	[Y, 'one'],
	[Y, 'two'],
	[TRUE, 'null'],
	[FALSE, 'null']
];

/** A WHERE keeps the row exactly when its condition is true: unknown is not kept, and neither is false. */
export function memoryAnswersAsTheWhereClause() {
	if (repeats()) return true;
	// (alone, the first condition has no second one to vary)
	const seconds = shape === 'x' || shape === 'not_x' ? SECONDS.slice(0, 1) : SECONDS;
	return VALUES.every((right) => {
		const test = env(right),
			b = int(right);
		return seconds.every(([y, c]) => {
			const p = tree(right, y);
			return VALUES.every((left) => {
				const at = { a: int(left), b, c: int(c) };
				return judge(test, 't', p, at) === (sql(p, at, b) === true);
			});
		});
	});
}

/** A part only the database decides leaves the verdict to it exactly when its answer decides the verdict. */
export function theDatabaseIsAskedOnlyWhenItsAnswerDecides() {
	if (repeats()) return true;
	return VALUES.every((right) => {
		const test = env(right);
		const open = tree(right, DATABASE),
			held = tree(right, TRUE),
			failed = tree(right, FALSE);
		return VALUES.every((left) => {
			const at = { a: int(left), b: int(right), c: null };
			const yes = judge(test, 't', held, at),
				no = judge(test, 't', failed, at);
			return judge(test, 't', open, at) === (yes === no ? yes : undefined);
		});
	});
}
