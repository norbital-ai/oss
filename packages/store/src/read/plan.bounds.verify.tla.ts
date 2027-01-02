// Direct-import formal verification of production `plan.kernel.ts`: what a statement tests when it runs.
// Proves exactly one way of a page (and of a hop's own set) reads for every count of the set; counting one past the
// larger bound tells as much as counting it all; no way holds more than the cap; the related side is read while it is
// the cheaper start and a walked row is tested by key while holding the set is the cheaper test, each to within one
// row of rounding; and a way a certificate forces is the one that reads. Every bound, count and comparison checked here
// is the value the statement prints, and the last invariant holds their printed text.
// Bounds: pages of 1, 4 and 25; tables of 0 (no statistics), 16 and 400 rows; related tables of 0, 4, 100 and 2,500;
// every count of matching related rows from 0 to 70, and around the cap.
import {
	BOUNDS,
	CAP,
	COUNTED,
	FORCED,
	NARROW_MAX,
	PAGE_RUNS,
	SET_RUNS,
	SET_WAYS,
	choosePage,
	cond_sql,
	formula_sql,
	holds,
	valueOf,
	within,
	within_sql,
	type Bounds,
	type Narrow,
	type Stats,
	type Way
} from './plan.kernel.ts';

type Take = 1 | 4 | 25;
type Rows = 0 | 16 | 400;
type Related = 0 | 4 | 100 | 2500;
type Order = 'walk' | 'sort';

let take: Take = 1;
let rows: Rows = 0;
let related: Related = 0;
let order: Order = 'walk';

export function size(page: Take, table: Rows, other: Related) {
	take = page;
	rows = table;
	related = other;
	order = 'walk';
}
/** A sorted page's bounds turn on no count: the smallest, one between and the largest tell it. */
export function sort(of: 'the smallest' | 'one between' | 'the largest') {
	take = of === 'the smallest' ? 1 : of === 'one between' ? 4 : 25;
	rows = of === 'the smallest' ? 0 : of === 'one between' ? 16 : 400;
	related = of === 'the smallest' ? 0 : of === 'one between' ? 100 : 2500;
	order = 'sort';
}

const stats = (): Stats => ({ take, rows, related });
/** Every count of matching related rows worth telling apart: the small ones, and those around the cap. */
const MATCHING: readonly number[] = [
	...Array.from({ length: 71 }, (_, n) => n),
	NARROW_MAX - 1,
	NARROW_MAX,
	NARROW_MAX + 1,
	5 * NARROW_MAX
];
/** The page as the statement holds it: its bounds and its ways (`choosePage`), told once. */
const held = () => {
	const of = BOUNDS[order],
		s = stats();
	const bounds: Bounds = { d: valueOf(of.d, s), m: valueOf(of.m, s) };
	const plan = choosePage({
		grouped: false,
		byId: true,
		pinned: false,
		computed: order === 'sort',
		arm: undefined,
		where: true
	});
	return { bounds, ways: plan.gate?.ways ?? [] };
};
/** What the statement reads of a set of `matching` rows: counted no further than `COUNTED`, against each bound. */
const narrow = (bounds: Bounds, matching: number, counted = valueOf(COUNTED, bounds)): Narrow => {
	const of = { ...bounds, n: Math.min(matching, counted) };
	return { v: within('v', of), m: within('m', of) };
};
/** The ways that read when `matching` related rows match. */
const reading = (page: ReturnType<typeof held>, matching: number): readonly Way[] =>
	page.ways.filter((way) => holds(PAGE_RUNS[way], narrow(page.bounds, matching)));

/** Whatever the count, one way of the page reads and the others read nothing; and one way of a hop's own set. */
export function exactlyOneWayReads() {
	const page = held();
	return MATCHING.every(
		(matching) =>
			reading(page, matching).length === 1 &&
			SET_WAYS.filter((way) => holds(SET_RUNS[way], narrow(CAP, matching))).length === 1
	);
}

/** Counting a set one past the larger bound tells the statement as much as counting it all. */
export function countingOnePastTheLargerBoundIsEnough() {
	const { bounds } = held();
	return MATCHING.every((matching) => {
		const all = narrow(bounds, matching, matching),
			counted = narrow(bounds, matching);
		return all.v === counted.v && all.m === counted.m;
	});
}

/** A set is held only within the cap: past it every row is tested through the relationship. */
export function noWayHoldsMoreThanTheCap() {
	const page = held();
	return MATCHING.every(
		(matching) =>
			(reading(page, matching)[0] === 'walk' || matching <= NARROW_MAX) &&
			holds(SET_RUNS.drive, narrow(CAP, matching)) === matching <= NARROW_MAX
	);
}

/**
 * M = R × N / P rows are read from the related side, W = take × N / M walked in the page's order: the related side is
 * the cheaper start while M ≤ W, that is R² × N ≤ take × P². It is read exactly then, to within one row of rounding.
 */
export function theRelatedSideIsReadWhileItIsTheCheaperStart() {
	if (order === 'sort' || rows === 0 || related === 0) return true;
	const page = held();
	return MATCHING.every((matching) => {
		const drives = reading(page, matching)[0] === 'drive';
		const cheaper = (r: number) => r * r * rows <= take * related * related;
		return (
			(!(cheaper(matching) && matching <= NARROW_MAX) || drives) &&
			(!drives || matching === 0 || cheaper(matching - 1))
		);
	});
}

/**
 * Holding the set costs R, a lookup for each walked row W = take × P / R: the set is the cheaper test while R ≤ W,
 * that is R² ≤ take × P. A walked row is tested by key exactly then, to within one row of rounding.
 */
export function aWalkedRowIsTestedByKeyWhileTheSetIsTheCheaperTest() {
	if (order === 'sort' || related === 0) return true;
	const page = held();
	return MATCHING.every((matching) => {
		const way = reading(page, matching)[0];
		if (way === 'drive') return true;
		const cheaper = (r: number) => r * r <= take * related;
		return (
			(!(cheaper(matching) && matching <= NARROW_MAX) || way === 'member') &&
			(way !== 'member' || matching === 0 || cheaper(matching - 1))
		);
	});
}

/** Without the planner's counts a page never starts from the related side, and holds a set of at most the cap. */
export function withoutStatisticsAPageWalksItsOrder() {
	if (order === 'sort' || (rows !== 0 && related !== 0)) return true;
	const page = held();
	return MATCHING.every((matching) => {
		const way = reading(page, matching)[0];
		return (
			(matching === 0 || way !== 'drive') &&
			(related !== 0 || matching === 0 || (way === 'member') === matching <= NARROW_MAX)
		);
	});
}

/** A sorted page reads every row its filter keeps either way: from the related side whenever the set is held. */
export function aSortedPageReadsFromTheRelatedSideWhileTheSetIsHeld() {
	if (order !== 'sort') return true;
	const page = held();
	return (
		page.bounds.d === NARROW_MAX &&
		page.bounds.m === NARROW_MAX &&
		MATCHING.every(
			(matching) => (reading(page, matching)[0] === 'drive') === matching <= NARROW_MAX
		)
	);
}

/**
 * A build's certificate prints a statement as though a count had said one way reads (`FORCED`): then that way reads and
 * no other, and a set beside the page's gate is tested by key under `drive` and `member`, through the relationship
 * under `walk`.
 */
export function aForcedWayIsTheOneThatReads() {
	const page = held();
	return page.ways.every(
		(forced) =>
			page.ways.every((way) => holds(PAGE_RUNS[way], FORCED[forced]) === (way === forced)) &&
			holds(SET_RUNS.drive, FORCED[forced]) === (forced !== 'walk') &&
			holds(SET_RUNS.walk, FORCED[forced]) === (forced === 'walk')
	);
}
/** The statement's text for each bound, count and condition: the SQL these values print as. */
export function theStatementPrintsTheseBoundsAndConditions() {
	const page = 'p' + String(take);
	const names = { take: page, rows: 's.n', related: 's.p' };
	const counted = { n: 'h.n', d: 'x.d', m: 'x.m' };
	return (
		formula_sql(BOUNDS.walk.d, names) ===
			'CASE WHEN s.n > 0 AND s.p > 0 THEN least(ceil(s.p * sqrt(' +
				page +
				' / s.n)), 1000)::int8 ELSE 0 END' &&
		formula_sql(BOUNDS.walk.m, names) ===
			'CASE WHEN s.p > 0 THEN least(ceil(sqrt(' + page + ' * s.p)), 1000)::int8 ELSE 1000 END' &&
		formula_sql(BOUNDS.sort.d, names) === '1000' &&
		formula_sql(BOUNDS.sort.m, names) === '1000' &&
		formula_sql(COUNTED, { d: 'd', m: 'm' }) === 'greatest(d, m) + 1' &&
		valueOf(COUNTED, CAP) === 1001 &&
		within_sql('v', counted) === 'h.n <= x.d' &&
		within_sql('m', counted) === 'h.n <= x.m' &&
		cond_sql(PAGE_RUNS.drive, { v: 'v', m: 'm' }) === 'v' &&
		cond_sql(PAGE_RUNS.member, { v: 'v', m: 'm' }) === 'NOT v AND m' &&
		cond_sql(PAGE_RUNS.walk, { v: 'v', m: 'm' }) === 'NOT (v OR m)' &&
		cond_sql(SET_RUNS.drive, { v: 'x', m: 'x' }) === 'x' &&
		cond_sql(SET_RUNS.walk, { v: 'x', m: 'x' }) === 'NOT x'
	);
}
