// Direct-import formal verification of production `plan.kernel.ts`: the plan a page is given before it is printed.
// Proves a pinned page is read by key and never through a set; only a page keyed by id, neither grouped nor pinned, is
// found through a hop, and then one a set can hold; the reader's own arm gates before the read's filter; a sorted page
// holds no way that walks its order; and a hop gates, or an id pins, only where the filter takes it whole.
// Bounds: eleven filters and six reader arms over an `is`, the three quantifiers and a `some` through a join table,
// on every combination of grouped, keyed by id and led by a computed key.
import {
	choosePage,
	chooseTest,
	fewRows,
	gatedHop,
	pinned,
	type Crossing,
	type PageFacts,
	type Way
} from './plan.kernel.ts';
import type { Pred } from '../ir.ts';

type Filter =
	| 'none'
	| 'own'
	| 'id'
	| 'ids'
	| 'is'
	| 'own_and_is'
	| 'id_and_is'
	| 'is_or_own'
	| 'not_is'
	| 'through'
	| 'no_child';
type Arm = 'unscoped' | 'own' | 'is' | 'some' | 'through' | 'two_arms';
type Shape =
	'plain' | 'grouped' | 'composite_key' | 'computed' | 'grouped_computed' | 'composite_computed';

let filter: Filter = 'none';
let arm: Arm = 'unscoped';
let shape: Shape = 'plain';

export function ask(next: Filter) {
	filter = next;
}
export function read(as: Arm) {
	arm = as;
}
export function page(next: Shape) {
	shape = next;
}

const TRUE: Pred = { t: 'const', value: true };
const OWN: Pred = { t: 'cmp', field: 'state', op: 'eq', arg: { _tag: 'Lit', value: 'open' } };
const ID: Extract<Pred, { t: 'cmp' }> = {
	t: 'cmp',
	field: 'id',
	op: 'eq',
	arg: { _tag: 'Lit', value: 'a' }
};
const IDS: Extract<Pred, { t: 'in' }> = {
	t: 'in',
	field: 'id',
	negated: false,
	args: ['a', 'b']
};
const IS: Pred = { t: 'one', rel: 'account', target: 'accounts', pred: TRUE };
const some = (rel: string, q: 'some' | 'none' | 'every'): Pred => ({
	t: 'many',
	rel,
	target: rel,
	q,
	pred: TRUE
});
const SOME = some('lines', 'some'),
	THROUGH = some('tags', 'some'),
	NONE = some('lines', 'none'),
	EVERY = some('lines', 'every');
const where = (): Pred | undefined => {
	switch (filter) {
		case 'none':
			return undefined;
		case 'own':
			return OWN;
		case 'id':
			return ID;
		case 'ids':
			return IDS;
		case 'is':
			return IS;
		case 'own_and_is':
			return { t: 'and', of: [OWN, IS] };
		case 'id_and_is':
			return { t: 'and', of: [IS, ID] };
		case 'is_or_own':
			return { t: 'or', of: [IS, OWN] };
		case 'not_is':
			return { t: 'not', of: IS };
		case 'through':
			return THROUGH;
		case 'no_child':
			return { t: 'and', of: [NONE, OWN] };
	}
};
const arms = (): readonly Pred[] | undefined => {
	switch (arm) {
		case 'unscoped':
			return undefined;
		case 'own':
			return [OWN];
		case 'is':
			return [{ t: 'and', of: [OWN, IS] }];
		case 'some':
			return [SOME];
		case 'through':
			return [THROUGH];
		case 'two_arms':
			return [IS, OWN];
	}
};
/** Whether a set can hold what a hop reaches, as the compiler tells it: an `is`, or a `some` not through a join table. */
const held = (hop: Crossing | undefined) => (hop === undefined ? undefined : hop !== THROUGH);
const facts = (): PageFacts => {
	const scope = arms();
	return {
		grouped: shape === 'grouped' || shape === 'grouped_computed',
		byId: shape !== 'composite_key' && shape !== 'composite_computed',
		pinned: pinned(where()),
		computed:
			shape === 'computed' || shape === 'grouped_computed' || shape === 'composite_computed',
		arm: held(scope?.length === 1 ? gatedHop(scope[0]) : undefined),
		where: held(gatedHop(where()))
	};
};

/** Rows named by id are read by key: each hop is tested on the row, and no set is built to find the page. */
export function aPinnedPageIsReadByKey() {
	const named = filter === 'id' || filter === 'ids' || filter === 'id_and_is';
	const plan = choosePage(facts());
	return (
		pinned(where()) === named &&
		plan.few === named &&
		(!named || plan.gate === undefined) &&
		// a get's row and a write's own images are few too, whatever their filter
		fewRows({ named: true, pinned: false }) &&
		fewRows({ pinned: false, staged: true }) &&
		!fewRows({ pinned: false })
	);
}

/** A page is found through a hop only when it is keyed by id, neither grouped nor pinned, and a set can hold the hop. */
export function onlyAPlainIdPageIsFoundThroughAHop() {
	const f = facts(),
		plan = choosePage(f);
	const through = plan.gate?.of;
	return (
		through === undefined ||
		(f.byId && !f.grouped && !f.pinned && (through === 'arm' ? f.arm === true : f.where === true))
	);
}

/**
 * The reader's one arm gates before the read's own filter: the filter's hop gates only a page whose arm takes none,
 * and an arm's hop no set can hold leaves the page ungated. A page that can be gated, and has a hop a set holds, is.
 */
export function theReadersArmGatesBeforeTheFilter() {
	const f = facts(),
		through = choosePage(f).gate?.of;
	const plain = f.byId && !f.grouped && !f.pinned;
	return (
		(through !== 'where' || f.arm === undefined) &&
		(f.arm !== false || through === undefined) &&
		(!(plain && f.arm === true) || through === 'arm') &&
		(!(plain && f.arm === undefined && f.where === true) || through === 'where')
	);
}

/** A sorted page reads every row its filter keeps: it is never grouped, and holds no way that walks its order by key. */
export function aSortedPageHoldsNoWayThatWalksItsOrder() {
	const f = facts(),
		plan = choosePage(f);
	const ways: readonly Way[] | undefined = plan.gate?.ways;
	return (
		(plan.order === 'groups') === f.grouped &&
		(plan.order === 'sort') === (!f.grouped && f.byId && f.computed) &&
		(ways === undefined ||
			(ways.includes('drive') &&
				ways.includes('walk') &&
				ways.includes('member') === (plan.order === 'walk')))
	);
}

/**
 * A hop gates only as a conjunct of the filter, never under `or` or `not`, and only an `is` or a `some`: `none` and
 * `every` hold of rows the set does not reach. An id pins only as a conjunct, by `eq` or `in`.
 */
export function aHopGatesOnlyWhereTheFilterTakesItWhole() {
	const p = where();
	const whole =
		filter === 'is' || filter === 'own_and_is' || filter === 'id_and_is'
			? IS
			: filter === 'through'
				? THROUGH
				: undefined;
	return (
		gatedHop(p) === whole &&
		gatedHop({ t: 'and', of: [SOME, IS] }) === SOME &&
		gatedHop(NONE) === undefined &&
		gatedHop(EVERY) === undefined &&
		gatedHop({ t: 'and', of: [EVERY, IS] }) === IS &&
		!pinned({ t: 'or', of: [ID, OWN] }) &&
		!pinned({ t: 'not', of: ID }) &&
		!pinned({ ...ID, op: 'ne' }) &&
		!pinned({ ...ID, field: 'state' }) &&
		!pinned({ ...IDS, negated: true }) &&
		!pinned({ ...IDS, field: 'state' })
	);
}

/** One row against a hop: through the relationship when no set holds it, else as its branch crosses, else decided as it runs. */
export function aRowIsTestedAsItsBranchCrosses() {
	const crossed: readonly Way[] = choosePage(facts()).gate?.ways ?? ['drive', 'member', 'walk'];
	return (
		chooseTest({ held: true, gate: undefined }) === 'either' &&
		chooseTest({ held: false, gate: undefined }) === 'walk' &&
		crossed.every(
			(gate) =>
				chooseTest({ held: true, gate }) === gate && chooseTest({ held: false, gate }) === 'walk'
		)
	);
}
