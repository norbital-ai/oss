// Direct-import formal verification of production `where.kernel.ts`.
// Proves canonical round-trip soundness for `is_empty`/`not_empty` and `has_any`/`has_all`,
// null-relation safety of `canCollapseNotIn`, group/clause canonicalization, inline/relation path wrapping,
// and `unlikePattern` rejection of unescaped wildcards.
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

type JoinKind = 'and' | 'or';
type EmptyOp = 'is_empty' | 'not_empty';
type HasOp = 'has_any' | 'has_all';
type LikeCase = 'plain' | 'escaped_underscore' | 'raw_underscore' | 'unwrapped';
type PathCase = 'own' | 'rel_hop' | 'prefixed_own' | 'prefixed_deep';

let join: JoinKind = 'and';
let negated = false;
let clauseCount: 0 | 1 | 2 = 0;

let emptyRoundTripBroken = false;
let hasRoundTripBroken = false;
let notInCrossedRelation = false;
let groupCanonicalBroken = false;
let wrapBroken = false;
let likeBroken = false;

export function setGroupShape(nextJoin: JoinKind, isNegated: boolean, count: 0 | 1 | 2) {
	join = nextJoin;
	negated = isNegated;
	clauseCount = count;
	const parts: readonly WhereTree[] =
		count === 0 ? [] : count === 1 ? [{ a: { eq: 1 } }] : [{ a: { eq: 1 } }, { b: { eq: 2 } }];
	const grouped = combineGroupWhere(nextJoin, parts, isNegated);
	if (count === 0 && grouped !== null) groupCanonicalBroken = true;
	if (count === 1 && nextJoin === 'and' && !isNegated) {
		if (grouped === null || !('a' in grouped) || 'and' in grouped) groupCanonicalBroken = true;
	}
	if (grouped !== null) {
		const top = extractTopClauses(grouped);
		if (count === 2 && nextJoin === 'and' && !isNegated && top.length !== 2) {
			groupCanonicalBroken = true;
		}
		if (isNegated && (top.length !== 1 || !('not' in grouped))) {
			groupCanonicalBroken = true;
		}
	}
	const manyScope = combineManyScopeWhere(parts);
	if (count === 0 && Object.keys(manyScope).length !== 0) groupCanonicalBroken = true;
	if (count === 2 && !('and' in manyScope)) groupCanonicalBroken = true;
}

export function verifyListRoundTrips(
	emptyOp: EmptyOp,
	hasOp: HasOp,
	hasListLen: 0 | 1 | 2,
	corruptEmpty: boolean,
	mixedHasPath: boolean
) {
	const loweredEmpty = lowerEmptyArrayWhere('tags', emptyOp);
	const expectedJoin: JoinKind = emptyOp === 'is_empty' ? 'or' : 'and';
	const rawPair = loweredEmpty[expectedJoin];
	const items: readonly Json[] = Array.isArray(rawPair) ? rawPair : [];
	const rec = recognizeEmptyArrayWhere(
		corruptEmpty ? (expectedJoin === 'or' ? 'and' : 'or') : expectedJoin,
		corruptEmpty ? [items[0] ?? null, { other: { eq: [] } }] : items
	);
	if (corruptEmpty) {
		if (rec !== null) emptyRoundTripBroken = true;
	} else if (rec === null || rec.field !== 'tags' || rec.op !== emptyOp) {
		emptyRoundTripBroken = true;
	}

	const values: readonly Json[] = hasListLen === 0 ? [] : hasListLen === 1 ? ['a'] : ['a', 'b'];
	const loweredHas = lowerHasListWhere('tags', hasOp, values);
	if (hasListLen === 0) {
		if (loweredHas !== null) hasRoundTripBroken = true;
	} else {
		const expectedHasJoin: JoinKind = hasOp === 'has_all' ? 'and' : 'or';
		const rawHas = loweredHas?.[expectedHasJoin];
		if (!Array.isArray(rawHas) || rawHas.length !== hasListLen) {
			hasRoundTripBroken = true;
		} else {
			const nodes = values.map((v, i) => ({
				t: 'cond',
				op: 'has',
				path: mixedHasPath && i > 0 ? 'other' : 'tags',
				arg: { _tag: 'lit', lit: v }
			}));
			const recHas = recognizeHasListGroup(expectedHasJoin, nodes);
			if (mixedHasPath && hasListLen > 1) {
				if (recHas !== null) hasRoundTripBroken = true;
			} else if (
				recHas === null ||
				recHas.path !== 'tags' ||
				recHas.op !== hasOp ||
				recHas.list.length !== hasListLen
			) {
				hasRoundTripBroken = true;
			}
		}
	}
}

export function verifyPathsAndLike(pathCase: PathCase, useArm: boolean, likeCase: LikeCase) {
	const [path, prefixLen, shouldCollapse] =
		pathCase === 'own'
			? (['status', 0, true] as const)
			: pathCase === 'rel_hop'
				? (['customer.status', 0, false] as const)
				: pathCase === 'prefixed_own'
					? (['customer.status', 'customer.'.length, true] as const)
					: (['customer.owner.status', 'customer.'.length, false] as const);
	const collapsed = canCollapseNotIn({ t: 'cond', op: 'in', path }, prefixLen);
	if (collapsed !== shouldCollapse) notInCrossedRelation = true;
	if (canCollapseNotIn({ t: 'cond', op: 'eq', path: 'status' }, 0)) notInCrossedRelation = true;

	const leaf: WhereTree = { eq: 'open' };
	const relSteps = useArm ? ['owner:staff'] : ['owner'];
	const wrappedRel = wrapRelationPath(relSteps, { status: leaf });
	const outerRel = wrappedRel['owner'];
	if (typeof outerRel !== 'object' || outerRel === null || Array.isArray(outerRel)) {
		wrapBroken = true;
	} else if (useArm ? !('staff' in outerRel) : !('is' in outerRel)) {
		wrapBroken = true;
	}

	const wrappedInline = wrapInlinePath(
		'payload',
		useArm ? 'card' : undefined,
		['meta', 'code'],
		{ in: ['A'] },
		negated
	);
	if (!('payload' in wrappedInline)) wrapBroken = true;

	const sampleLike =
		likeCase === 'plain'
			? '%hello%world%'
			: likeCase === 'escaped_underscore'
				? '%foo\\_bar%'
				: likeCase === 'raw_underscore'
					? '%foo_bar%'
					: 'hello';
	const unliked = unlikePattern(sampleLike);
	if (likeCase === 'plain' && unliked !== 'hello world') likeBroken = true;
	if (likeCase === 'escaped_underscore' && unliked !== 'foo_bar') likeBroken = true;
	if ((likeCase === 'raw_underscore' || likeCase === 'unwrapped') && unliked !== null) {
		likeBroken = true;
	}
}

export function emptyAndHasRoundTripSoundness() {
	return !emptyRoundTripBroken && !hasRoundTripBroken && join.length > 0;
}

export function notInNeverCrossesRelationHop() {
	return !notInCrossedRelation && (negated ? !notInCrossedRelation : clauseCount <= 2);
}

export function groupAndPathCanonicalizationSound() {
	return !groupCanonicalBroken && !wrapBroken && !likeBroken && clauseCount <= 2;
}
