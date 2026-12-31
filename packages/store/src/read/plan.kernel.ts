// How a read finds its rows: every choice the read compiler makes (`sql.ts`), as rules over what it knows of the read
// before it prints a statement, and the bounds and conditions the statement itself tests when it runs. The compiler
// follows the plan chosen here, and every number and comparison its statement tests is a value of this file, printed
// (`formula_sql`, `within_sql`, `cond_sql`) from what the specs evaluate. (`plan.verify.tla.ts`,
// `plan.bounds.verify.tla.ts`, `plan.rows.verify.tla.ts`.)
//
// A page whose filter crosses a relationship can be read three ways. R of the P related rows match, and point to about
// M = R × N / P of the page's N rows; walked in its own order, a page of `take` reads about W = take × N / M rows.
//   drive   from the related side, through the relationship's index      M rows
//   member  walk the order, test each row by key against the held set    W rows, and the set of R
//   walk    walk the order, test each row through the relationship       W rows, and a lookup for each
// The related side is the cheaper start while M ≤ W, that is R² × N ≤ take × P²; a held set is the cheaper test of a
// walked row while R ≤ W, that is R² ≤ take × P. The two bounds below are those crossings.
// The planner cannot choose: it does not know at planning time (a prepared statement's generic plan least of all) how
// many rows a reader's scope keeps. So the statement holds each way and counts the set when it runs: one way reads.
import type { Pred } from '../ir.ts';

/** Past this many rows a hop's set is never held: testing each row through the relationship costs less. */
export const NARROW_MAX = 1000;
/** How rows cross a hop their filter takes whole. */
export type Way = 'drive' | 'member' | 'walk';
/** A hop rows can be found through: an `is`, or a `some` through the child's own column. */
export type Crossing =
	Extract<Pred, { t: 'one' }> | (Extract<Pred, { t: 'many' }> & { readonly q: 'some' });

/** A filter that names its rows by id (`id` `eq` or `in`, as a conjunct): the key finds them, whatever else it crosses. */
export const pinned = (p: Pred | undefined): boolean =>
	p !== undefined &&
	((p.t === 'cmp' && p.field === 'id' && p.op === 'eq') ||
		(p.t === 'in' && p.field === 'id' && !p.negated) ||
		(p.t === 'and' && p.of.some(pinned)));
const crossing = (p: Pred): p is Crossing => p.t === 'one' || (p.t === 'many' && p.q === 'some');
/** The first hop a filter takes as a whole (a conjunct of it, not under `or` or `not`). */
export const gatedHop = (p: Pred | undefined): Crossing | undefined =>
	p === undefined
		? undefined
		: crossing(p)
			? p
			: p.t === 'and'
				? p.of.map(gatedHop).find((x) => x !== undefined)
				: undefined;

/**
 * Whether the rows a statement tests are few: named by id (a get, a filter pinning ids) or a write's own images. A hop
 * such a row crosses is tested through the relationship, never resolved as a set.
 */
export const fewRows = (o: {
	readonly named?: boolean;
	readonly pinned: boolean;
	readonly staged?: boolean;
}): boolean => o.named === true || o.pinned || o.staged === true;

/** What a page's plan turns on, read from the request and the reader's scope before anything is printed. */
export type PageFacts = {
	/** `first_per`: the first row of each group. */
	readonly grouped: boolean;
	/** Keyed by the one column `id`. */
	readonly byId: boolean;
	/** Its filter names its rows by id. */
	readonly pinned: boolean;
	/** Led by a key worked out for each row: a search's rank, a distance, a related or inline field. */
	readonly computed: boolean;
	/** The first hop the reader's one arm takes whole: whether a set can hold what it reaches; undefined without one. */
	readonly arm: boolean | undefined;
	/** The same of the read's own filter. */
	readonly where: boolean | undefined;
};
/**
 * `few`: a hop the filter crosses is tested on each row through the relationship (`fewRows`). `order`: how the rows
 * come in their order: walked as the order stands, the first of each group, or every row the filter keeps read once
 * (its id and keys alone) and sorted, the page's own rows then read by id. `gate`: the hop the page is found through,
 * and the ways the statement holds for crossing it; a grouped page has none.
 */
export type PagePlan = { readonly few: boolean } & (
	| { readonly order: 'groups'; readonly gate: undefined }
	| {
			readonly order: 'walk' | 'sort';
			readonly gate: { readonly of: 'arm' | 'where'; readonly ways: readonly Way[] } | undefined;
	  }
);
/**
 * A page keyed by `id`, neither grouped nor pinned, is found through the first hop its reader's one arm takes whole,
 * else the first its own filter does, when a set can hold what that hop reaches. A sorted page reads every row its
 * filter keeps, so it has no use for testing walked rows by key.
 */
export function choosePage(facts: PageFacts): PagePlan {
	const few = fewRows(facts);
	if (facts.grouped) return { few, order: 'groups', gate: undefined };
	const sorts = facts.byId && facts.computed;
	const of =
		!facts.byId || facts.pinned
			? undefined
			: facts.arm !== undefined
				? facts.arm
					? ('arm' as const)
					: undefined
				: facts.where === true
					? ('where' as const)
					: undefined;
	return {
		few,
		order: sorts ? 'sort' : 'walk',
		gate: of === undefined ? undefined : { of, ways: sorts ? SORTED_WAYS : PAGE_WAYS }
	};
}
const PAGE_WAYS: readonly Way[] = ['drive', 'member', 'walk'];
const SORTED_WAYS: readonly Way[] = ['drive', 'walk'];
/** The ways a hop's own set finds its rows through the first hop its filter takes whole: no order to walk, so no `member`. */
export const SET_WAYS: readonly ('drive' | 'walk')[] = ['drive', 'walk'];

/**
 * How one row is tested against a hop a set holds: `drive`, `member` or `walk` as the branch it stands in crosses that
 * hop, else `either`, decided as the statement runs: by key while the set is whole, through the relationship past it.
 * A hop no set holds (its rows are few, `fewRows`, or no set can hold it) is tested through the relationship.
 */
export function chooseTest(o: {
	readonly held: boolean;
	readonly gate: Way | undefined;
}): Way | 'either' {
	return o.held ? (o.gate ?? 'either') : 'walk';
}

// ── what the statement tests when it runs ──
/**
 * A number the statement works out from numbers it names (`V`): evaluated here (`valueOf`), printed into the statement
 * (`formula_sql`). A number stands for itself.
 */
export type Formula<V extends string> =
	| V
	| number
	| {
			readonly op: 'times' | 'over' | 'plus' | 'least' | 'greatest';
			readonly a: Formula<V>;
			readonly b: Formula<V>;
	  }
	| { readonly op: 'sqrt' | 'ceil'; readonly a: Formula<V> }
	/** `then` where each of `known` is above zero (the planner has a count of it), else `else`. */
	| {
			readonly op: 'when';
			readonly known: readonly V[];
			readonly then: Formula<V>;
			readonly else: Formula<V>;
	  };
export function valueOf<V extends string>(
	f: Formula<V>,
	of: { readonly [K in V]: number }
): number {
	if (typeof f === 'string') return of[f];
	if (typeof f === 'number') return f;
	switch (f.op) {
		case 'times':
			return valueOf(f.a, of) * valueOf(f.b, of);
		case 'over':
			return valueOf(f.a, of) / valueOf(f.b, of);
		case 'plus':
			return valueOf(f.a, of) + valueOf(f.b, of);
		case 'least':
			return Math.min(valueOf(f.a, of), valueOf(f.b, of));
		case 'greatest':
			return Math.max(valueOf(f.a, of), valueOf(f.b, of));
		case 'sqrt':
			return Math.sqrt(valueOf(f.a, of));
		case 'ceil':
			return Math.ceil(valueOf(f.a, of));
		case 'when':
			return valueOf(f.known.every((known) => of[known] > 0) ? f.then : f.else, of);
	}
}
/** `f` as SQL over what the statement calls each number. */
export function formula_sql<V extends string>(
	f: Formula<V>,
	names: { readonly [K in V]: string }
): string {
	if (typeof f === 'string') return names[f];
	if (typeof f === 'number') return String(f);
	switch (f.op) {
		case 'times':
			return `${formula_sql(f.a, names)} * ${formula_sql(f.b, names)}`;
		case 'over':
			return `${formula_sql(f.a, names)} / ${formula_sql(f.b, names)}`;
		case 'plus':
			return `${formula_sql(f.a, names)} + ${formula_sql(f.b, names)}`;
		case 'least':
		case 'greatest':
			return `${f.op}(${formula_sql(f.a, names)}, ${formula_sql(f.b, names)})`;
		case 'sqrt':
		case 'ceil':
			return `${f.op}(${formula_sql(f.a, names)})`;
		case 'when':
			return `CASE WHEN ${f.known.map((known) => `${names[known]} > 0`).join(' AND ')} THEN ${formula_sql(f.then, names)}::int8 ELSE ${formula_sql(f.else, names)} END`;
	}
}
/** A page's size and the planner's row counts of its table (N) and the related one (P); 0 where it has none. */
export type Stats = { readonly take: number; readonly rows: number; readonly related: number };
/** The two bounds a hop's set is counted against: `d` to read from the related side, `m` to test a row by key. */
export type Bounds = { readonly d: number; readonly m: number };
/**
 * The most matching related rows (R) the related side is read from: it wins while M ≤ W, that is R ≤ P × √(take / N).
 * Without statistics a page never starts there.
 */
const DRIVE_BOUND: Formula<keyof Stats> = {
	op: 'when',
	known: ['rows', 'related'],
	then: {
		op: 'least',
		a: {
			op: 'ceil',
			a: { op: 'times', a: 'related', b: { op: 'sqrt', a: { op: 'over', a: 'take', b: 'rows' } } }
		},
		b: NARROW_MAX
	},
	else: 0
};
/**
 * The most matching related rows a walked row is tested against by key: holding the set costs less than a lookup for
 * each walked row while R ≤ W, that is R ≤ √(take × P). Without statistics a set of at most `NARROW_MAX` is held.
 */
const MEMBER_BOUND: Formula<keyof Stats> = {
	op: 'when',
	known: ['related'],
	then: {
		op: 'least',
		a: { op: 'ceil', a: { op: 'sqrt', a: { op: 'times', a: 'take', b: 'related' } } },
		b: NARROW_MAX
	},
	else: NARROW_MAX
};
/**
 * A page's bounds by how its rows come: a walked page's from its statistics; a sorted page reads every row its filter
 * keeps either way, so it reads from the related side whenever the set is held at all.
 */
export const BOUNDS: {
	readonly [O in 'walk' | 'sort']: { readonly [B in keyof Bounds]: Formula<keyof Stats> };
} = {
	walk: { d: DRIVE_BOUND, m: MEMBER_BOUND },
	sort: { d: NARROW_MAX, m: NARROW_MAX }
};
/** The bounds of a set no page counts for itself (a hop inside a filter): held to the cap. */
export const CAP: Bounds = { d: NARROW_MAX, m: NARROW_MAX };
/** How far a hop's set is counted: one past the larger bound tells it from every bound it is tested against. */
export const COUNTED: Formula<keyof Bounds> = {
	op: 'plus',
	a: { op: 'greatest', a: 'd', b: 'm' },
	b: 1
};
/** What the statement reads of a set's count: whether it is within each bound. */
export type Narrow = { readonly v: boolean; readonly m: boolean };
/** A count `n` against the bounds. */
type Counted = Bounds & { readonly n: number };
/** Each answer of `Narrow` as the two numbers it compares: the first is at most the second. */
const WITHIN: { readonly [K in keyof Narrow]: readonly [keyof Counted, keyof Counted] } = {
	v: ['n', 'd'],
	m: ['n', 'm']
};
export const within = (answer: keyof Narrow, of: Counted): boolean =>
	of[WITHIN[answer][0]] <= of[WITHIN[answer][1]];
/** `within` as SQL over what the statement calls the count and the bounds. */
export const within_sql = (
	answer: keyof Narrow,
	names: { readonly [K in keyof Counted]: string }
): string => `${names[WITHIN[answer][0]]} <= ${names[WITHIN[answer][1]]}`;
/** A condition over `Narrow`: evaluated here (`holds`), printed into the statement (`cond_sql`). */
export type Cond =
	| keyof Narrow
	| { readonly not: Cond }
	| { readonly and: readonly [Cond, Cond] }
	| { readonly or: readonly [Cond, Cond] };
/** When each way of a page is the one that reads: the others' filters are false before they read a row. */
export const PAGE_RUNS: { readonly [W in Way]: Cond } = {
	drive: 'v',
	member: { and: [{ not: 'v' }, 'm'] },
	walk: { not: { or: ['v', 'm'] } }
};
/**
 * What a count would have to say for each way to be the one that reads: a build's certificate prints a statement as
 * though it had (`CompileOptions.way`), on rows few enough that every way is right.
 */
export const FORCED: { readonly [W in Way]: Narrow } = {
	drive: { v: true, m: true },
	member: { v: false, m: true },
	walk: { v: false, m: false }
};
/** When each way of a hop's own set is: from the inner hop's side while that hop's set is whole. */
export const SET_RUNS: { readonly drive: Cond; readonly walk: Cond } = {
	drive: 'm',
	walk: { not: 'm' }
};
export function holds(c: Cond, narrow: Narrow): boolean {
	if (typeof c === 'string') return narrow[c];
	if ('not' in c) return !holds(c.not, narrow);
	if ('and' in c) return holds(c.and[0], narrow) && holds(c.and[1], narrow);
	return holds(c.or[0], narrow) || holds(c.or[1], narrow);
}
/** `c` as SQL over the names the statement gives the two answers. */
export function cond_sql(c: Cond, names: { readonly [K in keyof Narrow]: string }): string {
	if (typeof c === 'string') return names[c];
	if ('not' in c)
		return typeof c.not === 'string' ? `NOT ${names[c.not]}` : `NOT (${cond_sql(c.not, names)})`;
	if ('and' in c) return `${cond_sql(c.and[0], names)} AND ${cond_sql(c.and[1], names)}`;
	return `${cond_sql(c.or[0], names)} OR ${cond_sql(c.or[1], names)}`;
}
