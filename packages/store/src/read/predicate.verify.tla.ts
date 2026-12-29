// Direct-import formal verification of production `predicate.kernel.ts`.
// Proves boolean truth-table preservation of predicate normalization, fail-closed commutative scope intersection
// (`deny` absorbs every filter/layer), and strict field-operator & filter-aggregate kind safety.
import {
	admitAggregateWhere,
	admitFieldOperator,
	intersectScopePredicates,
	isScopeUnrestricted,
	normalizeConjunction,
	normalizeDisjunction,
	normalizePredicate,
	resolveScopeArms,
	type ResolvedScope
} from './predicate.kernel.ts';
import type { Pred } from '../ir.ts';

type ScopePreset = 'raw' | 'admin' | 'empty' | 'false_arm' | 'own' | 'wide' | 'own_or_wide';
type FieldKind =
	| 'text'
	| 'int'
	| 'bool'
	| 'date'
	| 'instant'
	| 'period'
	| 'point'
	| 'file'
	| 'vector'
	| 'id_uuid'
	| 'id_int8';
type OpName = 'eq' | 'lt' | 'like' | 'has' | 'older_than' | 'near' | 'contains' | 'is_null';
type AggOp = 'sum' | 'avg' | 'min' | 'max';

const OWN_A: Pred = { t: 'cmp', field: 'owner', op: 'eq', arg: { _tag: 'Lit', value: 'a' } };
const OWN_B: Pred = { t: 'cmp', field: 'team', op: 'eq', arg: { _tag: 'Lit', value: 'b' } };
const P_TRUE: Pred = { t: 'const', value: true };
const P_FALSE: Pred = { t: 'const', value: false };

const evalPred = (p: Pred, matchA: boolean, matchB: boolean): boolean => {
	switch (p.t) {
		case 'const':
			return p.value;
		case 'and':
			return p.of.every((child) => evalPred(child, matchA, matchB));
		case 'or':
			return p.of.some((child) => evalPred(child, matchA, matchB));
		case 'not':
			return !evalPred(p.of, matchA, matchB);
		case 'cmp':
			return p.field === 'owner' ? matchA : matchB;
		default:
			return false;
	}
};

const evalScope = (scope: ResolvedScope, matchA: boolean, matchB: boolean): boolean => {
	if (scope.kind === 'unscoped') return true;
	if (scope.kind === 'deny') return false;
	return evalPred(scope.pred, matchA, matchB);
};

const scopeOf = (preset: ScopePreset, ownPred: Pred): ResolvedScope => {
	switch (preset) {
		case 'raw':
			return resolveScopeArms('raw', []);
		case 'admin':
			return resolveScopeArms('scoped', undefined);
		case 'empty':
			return resolveScopeArms('scoped', []);
		case 'false_arm':
			return resolveScopeArms('scoped', [P_FALSE]);
		case 'own':
			return resolveScopeArms('scoped', [ownPred]);
		case 'wide':
			return resolveScopeArms('scoped', [P_TRUE]);
		case 'own_or_wide':
			return resolveScopeArms('scoped', [ownPred, P_TRUE]);
	}
};

let outerPreset: ScopePreset = 'empty';
let innerPreset: ScopePreset = 'wide';
let fieldOpViolated = false;
let aggregateViolated = false;

export function setScopes(outer: ScopePreset, inner: ScopePreset) {
	outerPreset = outer;
	innerPreset = inner;
}

export function checkFieldOp(kindInput: FieldKind, many: boolean, op: OpName) {
	if (outerPreset !== 'empty' || innerPreset !== 'wide') return;
	const kind = kindInput === 'id_uuid' || kindInput === 'id_int8' ? 'id' : kindInput;
	const pg = kindInput === 'id_int8' ? 'int8' : kindInput === 'id_uuid' ? 'uuid' : 'text';
	const verdict = admitFieldOperator(
		{ kind, pg, many, periodOf: kind === 'period' ? 'date' : undefined, hasShape: false },
		op
	);
	if (!many && (kind === 'file' || kind === 'vector') && op !== 'is_null' && verdict === 'ok') {
		fieldOpViolated = true;
	}
	if (
		!many &&
		op === 'lt' &&
		(kind === 'bool' || kindInput === 'id_uuid') &&
		verdict !== 'not_ordered'
	) {
		fieldOpViolated = true;
	}
	if (!many && op === 'lt' && kindInput === 'id_int8' && verdict !== 'ok') {
		fieldOpViolated = true;
	}
	if (op === 'older_than' && (many || kind !== 'instant') && verdict === 'ok') {
		fieldOpViolated = true;
	}
	if (op === 'near' && (many || kind !== 'point') && verdict === 'ok') {
		fieldOpViolated = true;
	}
	if (op === 'has' && !many && verdict === 'ok') {
		fieldOpViolated = true;
	}
}

export function checkAgg(kindInput: FieldKind, op: AggOp) {
	if (outerPreset !== 'empty' || innerPreset !== 'wide') return;
	const kind = kindInput === 'id_uuid' || kindInput === 'id_int8' ? 'id' : kindInput;
	const ok = admitAggregateWhere(kind, op);
	if ((op === 'sum' || op === 'avg') && kind !== 'int' && ok) {
		aggregateViolated = true;
	}
	if (
		(op === 'min' || op === 'max') &&
		(kind === 'date' || kind === 'instant' || kind === 'int') &&
		!ok
	) {
		aggregateViolated = true;
	}
	if ((kind === 'file' || kind === 'vector' || kind === 'bool' || kind === 'text') && ok) {
		aggregateViolated = true;
	}
}

export function denyScopeAlwaysAbsorbsAndCommutes() {
	const outer = scopeOf(outerPreset, OWN_A);
	const inner = scopeOf(innerPreset, OWN_B);
	const fwd = intersectScopePredicates(outer, inner);
	const rev = intersectScopePredicates(inner, outer);
	if (outer.kind === 'deny' || inner.kind === 'deny') {
		if (fwd.kind !== 'deny' || rev.kind !== 'deny') return false;
		if (isScopeUnrestricted(fwd)) return false;
	}
	for (const a of [false, true]) {
		for (const b of [false, true]) {
			const expected = evalScope(outer, a, b) && evalScope(inner, a, b);
			if (evalScope(fwd, a, b) !== expected) return false;
			if (evalScope(rev, a, b) !== expected) return false;
		}
	}
	if (isScopeUnrestricted(fwd)) {
		if (!isScopeUnrestricted(outer) || !isScopeUnrestricted(inner)) return false;
	}
	return true;
}

export function normalizationPreservesBooleanTruthTable() {
	const outer = scopeOf(outerPreset, OWN_A);
	const inner = scopeOf(innerPreset, OWN_B);
	const p1: Pred =
		outer.kind === 'predicate' ? outer.pred : outer.kind === 'deny' ? P_FALSE : P_TRUE;
	const p2: Pred =
		inner.kind === 'predicate' ? inner.pred : inner.kind === 'deny' ? P_FALSE : P_TRUE;
	const rawAnd: Pred = { t: 'and', of: [P_TRUE, { t: 'and', of: [p1, p2] }] };
	const rawOr: Pred = { t: 'or', of: [P_FALSE, { t: 'or', of: [p1, { t: 'not', of: p2 }] }] };
	const normAnd = normalizeConjunction([rawAnd, P_TRUE]);
	const normOr = normalizeDisjunction([rawOr, P_FALSE]);
	const normNested = normalizePredicate({ t: 'not', of: rawAnd });
	for (const a of [false, true]) {
		for (const b of [false, true]) {
			if (evalPred(normAnd, a, b) !== evalPred(rawAnd, a, b)) return false;
			if (evalPred(normOr, a, b) !== evalPred(rawOr, a, b)) return false;
			if (evalPred(normNested, a, b) !== !evalPred(rawAnd, a, b)) return false;
		}
	}
	return true;
}

export function fieldOperatorBoundariesNeverBypassKindSafety() {
	return !fieldOpViolated && outerPreset.length > 0;
}

export function aggregateWhereEnforcesSummableAndTemporalKinds() {
	return !aggregateViolated && innerPreset.length > 0;
}
