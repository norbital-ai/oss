// Direct-import formal verification of production `where.kernel.ts`: each form a filter row takes, in full.
// The filter a person builds is sent and read back as a `Where`. Every form stands here as the whole object that must be
// sent, or the row that must be read, written from the `Where` language; a form that is not one of ours is read as none.
import {
	canCollapseNotIn,
	combineGroupWhere,
	combineManyScopeWhere,
	extractTopClauses,
	lowerEmptyArrayWhere,
	lowerHasListWhere,
	recognizeEmptyArrayWhere,
	recognizeHasListGroup,
	unlikePattern,
	wrapInlinePath,
	wrapRelationPath,
	type WhereTree
} from './where.kernel.ts';
import type { Json } from '@norbital-ai/store/values-pure';

type Form =
	| 'none'
	| 'like'
	| 'relation_path'
	| 'inline_path'
	| 'group'
	| 'many_scope'
	| 'empty_list'
	| 'has_list'
	| 'not_in'
	| 'clauses';

const A: WhereTree = { a: { eq: 1 } };
const B: WhereTree = { b: { eq: 2 } };

/** A `like` pattern, and the words a person typed for it; `null` is a pattern that typed words cannot make. */
const LIKE: readonly (readonly [string, string | null])[] = [
	['%pump%', 'pump'],
	['%pump%room%', 'pump room'],
	['%%', ''],
	['%%pump%%room%%', 'pump room'],
	['%a\nb%', 'a\nb'],
	// what was typed as a letter comes back as one
	['%50\\%%', '50%'],
	['%50\\%%off%', '50% off'],
	['%\\_a%', '_a'],
	['%a\\_%', 'a_'],
	['%a\\\\b%', 'a\\b'],
	// a typed backslash ends its word: the wildcard after it still parts two words
	['%C:\\\\%temp%', 'C:\\ temp'],
	['%a\\\\%', 'a\\'],
	['%a\\\\\\%b%', 'a\\%b'],
	// one unknown letter is no word, wherever it stands
	['%_%', null],
	['%_a%', null],
	['%a_%', null],
	['%a_b%', null],
	['%a\\\\_b%', null],
	// words may stand anywhere in the text, so both ends are open
	['pump', null],
	['%pump', null],
	['pump%', null],
	['%', null],
	['', null]
];

const RELATION_PATHS: readonly (readonly [readonly string[], WhereTree])[] = [
	[[], A],
	[['owner'], { owner: { is: A } }],
	[['owner', 'team'], { owner: { is: { team: { is: A } } } }],
	[['party:customer'], { party: { customer: { is: A } } }],
	[['o', 'p:c', 'team'], { o: { is: { p: { c: { is: { team: { is: A } } } } } } }]
];

const INLINE_PATHS: readonly (readonly [
	string | undefined,
	readonly string[],
	boolean,
	WhereTree
])[] = [
	[undefined, [], false, { payload: { in: ['A'] } }],
	['card', [], false, { payload: { card: { in: ['A'] } } }],
	[undefined, ['code'], false, { payload: { code: { in: ['A'] } } }],
	['card', ['code'], false, { payload: { card: { code: { in: ['A'] } } } }],
	[undefined, ['ref:tax'], false, { payload: { ref: { tax: { in: ['A'] } } } }],
	[undefined, ['meta', 'code'], false, { payload: { meta: { code: { in: ['A'] } } } }],
	[
		'card',
		['meta', 'issuer:bank', 'code:tax'],
		false,
		{ payload: { card: { meta: { issuer: { bank: { code: { tax: { in: ['A'] } } } } } } } }
	],
	// `not` stands at the value, so a record without the steps before it is not taken in
	[undefined, ['code'], true, { payload: { not: { code: { in: ['A'] } } } }],
	[
		'card',
		['meta:x', 'code'],
		true,
		{ payload: { card: { meta: { x: { not: { code: { in: ['A'] } } } } } } }
	]
];

const GROUPS: readonly (readonly [
	'and' | 'or',
	readonly WhereTree[],
	boolean,
	WhereTree | null
])[] = [
	['and', [], false, null],
	['or', [], false, null],
	['and', [], true, null],
	['and', [A], false, A],
	['or', [A], false, { or: [A] }],
	['and', [A, B], false, { and: [A, B] }],
	['or', [A, B], false, { or: [A, B] }],
	['and', [A], true, { not: A }],
	['or', [A], true, { not: { or: [A] } }],
	['and', [A, B], true, { not: { and: [A, B] } }],
	['or', [A, B], true, { not: { or: [A, B] } }]
];

const MANY_SCOPES: readonly (readonly [readonly WhereTree[], WhereTree])[] = [
	[[], {}],
	[[A], A],
	[[A, B], { and: [A, B] }]
];

const IS_EMPTY: readonly Json[] = [{ tags: { is_null: true } }, { tags: { eq: [] } }];
const NOT_EMPTY: readonly Json[] = [{ tags: { is_null: false } }, { tags: { ne: [] } }];
/** One fault each: read as an ordinary group, never as the operator. */
const NOT_THE_EMPTY_PAIR: readonly (readonly ['and' | 'or', readonly Json[]])[] = [
	['and', IS_EMPTY],
	['or', NOT_EMPTY],
	['or', []],
	['or', [{ tags: { is_null: true } }]],
	['or', [...IS_EMPTY, { tags: { eq: [] } }]],
	['or', [{}, { tags: { eq: [] } }]],
	['or', [{ tags: { is_null: true } }, {}]],
	['or', [null, { tags: { eq: [] } }]],
	['or', [{ tags: { is_null: true } }, null]],
	['or', [['tags'], { tags: { eq: [] } }]],
	['or', [{ tags: { is_null: true } }, { other: { eq: [] } }]],
	['or', [{ tags: { is_null: true }, a: 1 }, { tags: { eq: [] } }]],
	['or', [{ tags: { is_null: true } }, { tags: { eq: [] }, a: 1 }]],
	['or', [{ tags: { is_null: false } }, { tags: { eq: [] } }]],
	['or', [{ tags: { is_null: true } }, { tags: { ne: [] } }]],
	['or', [{ tags: { is_null: true } }, { tags: { eq: ['x'] } }]],
	['or', [{ tags: { is_null: true } }, { tags: { eq: null } }]],
	['or', [{ tags: { is_null: true, ne: [] } }, { tags: { eq: [] } }]],
	['or', [{ tags: { is_null: true } }, { tags: { eq: [], has: 'x' } }]],
	['or', [{ tags: null }, { tags: { eq: [] } }]],
	['or', [{ tags: { is_null: true } }, { tags: null }]],
	['and', [{ tags: { is_null: false } }, { tags: { eq: [] } }]],
	['and', [{ tags: { is_null: true } }, { tags: { ne: [] } }]]
];

type HasNode = Parameters<typeof recognizeHasListGroup<string>>[1][number];
const has = (lit: string, path = 'tags'): HasNode => ({
	t: 'cond',
	op: 'has',
	path,
	arg: { _tag: 'lit', lit }
});
/** One fault each, in the first place and in a later one. */
const NOT_A_HAS: readonly HasNode[] = [
	{ t: 'group', op: 'has', path: 'tags', arg: { _tag: 'lit', lit: 'x' } },
	{ t: 'cond', op: 'eq', path: 'tags', arg: { _tag: 'lit', lit: 'x' } },
	{ t: 'cond', op: 'has', arg: { _tag: 'lit', lit: 'x' } },
	{ t: 'cond', op: 'has', path: 'tags' },
	{ t: 'cond', op: 'has', path: 'tags', arg: null },
	{ t: 'cond', op: 'has', path: 'tags', arg: { _tag: 'var', lit: 'x' } },
	{ t: 'cond', op: 'has', path: 'tags', arg: { _tag: 'lit' } }
];

/** `not (x in …)` of one row: its path, how much of it leads to this record, and whether it may read as "not in". */
const NOT_IN: readonly (readonly [Parameters<typeof canCollapseNotIn>[0], number, boolean])[] = [
	[{ t: 'cond', op: 'in', path: 'status' }, 0, true],
	[{ t: 'cond', op: 'in', path: 'owner.status' }, 6, true],
	// a record without an owner is in `not (owner.status in …)` and not in `owner.status not in …`
	[{ t: 'cond', op: 'in', path: 'owner.status' }, 0, false],
	[{ t: 'cond', op: 'in', path: 'owner.team.name' }, 6, false],
	[{ t: 'cond', op: 'eq', path: 'status' }, 0, false],
	[{ t: 'many', op: 'in', path: 'status' }, 0, false],
	[{ t: 'cond', op: 'in' }, 0, false],
	[undefined, 0, false]
];

const CLAUSES: readonly (readonly [Json, readonly Json[]])[] = [
	[{}, []],
	[A, [A]],
	[{ a: { eq: 1 }, b: { eq: 2 } }, [A, B]],
	[{ and: [A, B] }, [A, B]],
	[{ and: [] }, []],
	// an `and` beside another key is one clause of two
	[{ and: [A, B], c: 3 }, [{ and: [A, B] }, { c: 3 }]],
	[{ or: [A, B] }, [{ or: [A, B] }]],
	[{ not: { and: [A, B] } }, [{ not: { and: [A, B] } }]],
	// what is not a `Where` has no clauses
	[null, []],
	[[A, B], []],
	['ab', []],
	[7, []],
	[true, []]
];

let form: Form = 'none';

export const readForm = (next: Exclude<Form, 'none'>) => {
	form = next;
};

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Typed words come back as typed, and a pattern they cannot make is not shown as words. */
export const typedWordsComeBack = () =>
	form !== 'like' || LIKE.every(([pattern, words]) => unlikePattern(pattern) === words);

/** A row on another record goes through every relation to it, from this one outward. */
export const relationsAreWalkedInOrder = () =>
	form !== 'relation_path' ||
	RELATION_PATHS.every(([steps, where]) => same(wrapRelationPath(steps, A), where));

/** A row inside a field's own value keeps every step and arm, with `not` at the value. */
export const innerStepsAreAllKept = () =>
	form !== 'inline_path' ||
	INLINE_PATHS.every(([arm, steps, negate, where]) =>
		same(wrapInlinePath('payload', arm, steps, { in: ['A'] }, negate), where)
	);

/** A group is sent in one form: none when empty, no `and` around one condition, `not` outside. */
export const aGroupHasOneForm = () =>
	form !== 'group' ||
	(GROUPS.every(([join, parts, not, where]) => same(combineGroupWhere(join, parts, not), where)) &&
		same(combineGroupWhere('and', [A, B]), { and: [A, B] }));

/** What is asked of the other records is one condition as it is, several under `and`, or nothing. */
export const aManyScopeHasOneForm = () =>
	form !== 'many_scope' ||
	MANY_SCOPES.every(([parts, where]) => same(combineManyScopeWhere(parts), where));

/** "Is empty" holds for no list and for an empty one, "is not empty" for neither, and only that pair reads as them. */
export const emptinessIsSentAndReadAsOnePair = () =>
	form !== 'empty_list' ||
	(same(lowerEmptyArrayWhere('tags', 'is_empty'), { or: IS_EMPTY }) &&
		same(lowerEmptyArrayWhere('tags', 'not_empty'), { and: NOT_EMPTY }) &&
		same(recognizeEmptyArrayWhere('or', IS_EMPTY), { field: 'tags', op: 'is_empty' }) &&
		same(recognizeEmptyArrayWhere('and', NOT_EMPTY), { field: 'tags', op: 'not_empty' }) &&
		NOT_THE_EMPTY_PAIR.every(([join, items]) => recognizeEmptyArrayWhere(join, items) === null));

/** "Has any" is an `or` and "has all" an `and`, value by value, and only such a list on one field reads as them. */
export const membershipIsSentAndReadValueByValue = () =>
	form !== 'has_list' ||
	(lowerHasListWhere('tags', 'has_any', []) === null &&
		lowerHasListWhere('tags', 'has_all', []) === null &&
		same(lowerHasListWhere('tags', 'has_any', ['x']), { or: [{ tags: { has: 'x' } }] }) &&
		same(lowerHasListWhere('tags', 'has_any', ['x', 'y']), {
			or: [{ tags: { has: 'x' } }, { tags: { has: 'y' } }]
		}) &&
		same(lowerHasListWhere('tags', 'has_all', ['x', 'y']), {
			and: [{ tags: { has: 'x' } }, { tags: { has: 'y' } }]
		}) &&
		recognizeHasListGroup('or', []) === null &&
		same(recognizeHasListGroup('or', [has('x')]), { path: 'tags', op: 'has_any', list: ['x'] }) &&
		same(recognizeHasListGroup('or', [has('x'), has('y')]), {
			path: 'tags',
			op: 'has_any',
			list: ['x', 'y']
		}) &&
		same(recognizeHasListGroup('and', [has('y'), has('x'), has('y')]), {
			path: 'tags',
			op: 'has_all',
			list: ['y', 'x', 'y']
		}) &&
		recognizeHasListGroup('or', [has('x'), has('y', 'labels')]) === null &&
		NOT_A_HAS.every(
			(node) =>
				recognizeHasListGroup('or', [node]) === null &&
				recognizeHasListGroup('or', [node, has('x')]) === null &&
				recognizeHasListGroup('or', [has('x'), node]) === null
		));

/** "Not in" is read only from one `in` on this record itself. */
export const notInIsReadOnThisRecordOnly = () =>
	form !== 'not_in' ||
	NOT_IN.every(([sole, prefix, collapses]) => canCollapseNotIn(sole, prefix) === collapses);

/** A filter falls into its clauses, none lost and none made up. */
export const aFilterFallsIntoItsClauses = () =>
	form !== 'clauses' ||
	CLAUSES.every(([where, clauses]) => same(extractTopClauses(where), clauses));
