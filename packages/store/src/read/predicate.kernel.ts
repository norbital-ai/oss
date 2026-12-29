// Pure zero-dependency predicate normalization, fail-closed scope intersection, and field-operator safety kernel
// (`sql.ts`, `../decode.ts`, and `predicate.verify.tla.ts`).
import type { Pred } from '../ir.ts';

export type ResolvedScope =
	| { readonly kind: 'unscoped' }
	| { readonly kind: 'deny' }
	| { readonly kind: 'predicate'; readonly pred: Pred };

export type FieldOperatorTarget = Readonly<{
	readonly kind: string;
	readonly pg: string;
	readonly many: boolean;
	readonly periodOf?: 'date' | 'instant' | undefined;
	readonly hasShape: boolean;
}>;

export type FieldOperatorVerdict = 'ok' | 'not_ordered' | 'unsupported';

const CMP_OPS: ReadonlySet<string> = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte']);
const ORDERED_KINDS: ReadonlySet<string> = new Set([
	'text',
	'int',
	'number',
	'decimal',
	'money',
	'sum',
	'count',
	'date',
	'instant',
	'time'
]);
const SUMMABLE_KINDS: ReadonlySet<string> = new Set([
	'int',
	'number',
	'decimal',
	'money',
	'sum',
	'count'
]);
const JSON_KINDS: ReadonlySet<string> = new Set(['json', 'object', 'record', 'union']);
const OPAQUE_SCALAR_KINDS: ReadonlySet<string> = new Set(['file', 'vector', 'custom', 'ref']);
const PERIOD_RANGE_OPS: ReadonlySet<string> = new Set([
	'contains',
	'overlaps',
	'contained_by',
	'starts_within',
	'ends_within'
]);

/** Flattens nested `and`, drops `const true`, short-circuits on `const false`, and unwraps singletons. */
export function normalizeConjunction(parts: readonly Pred[]): Pred {
	const flat: Pred[] = [];
	for (const part of parts) {
		if (part.t === 'const') {
			if (!part.value) return { t: 'const', value: false };
			continue;
		}
		if (part.t === 'and') {
			for (const child of part.of) {
				if (child.t === 'const') {
					if (!child.value) return { t: 'const', value: false };
					continue;
				}
				flat.push(child);
			}
			continue;
		}
		flat.push(part);
	}
	if (flat.length === 0) return { t: 'const', value: true };
	if (flat.length === 1 && flat[0] !== undefined) return flat[0];
	return { t: 'and', of: flat };
}

/** Flattens nested `or`, drops `const false`, short-circuits on `const true`, and unwraps singletons. */
export function normalizeDisjunction(parts: readonly Pred[]): Pred {
	const flat: Pred[] = [];
	for (const part of parts) {
		if (part.t === 'const') {
			if (part.value) return { t: 'const', value: true };
			continue;
		}
		if (part.t === 'or') {
			for (const child of part.of) {
				if (child.t === 'const') {
					if (child.value) return { t: 'const', value: true };
					continue;
				}
				flat.push(child);
			}
			continue;
		}
		flat.push(part);
	}
	if (flat.length === 0) return { t: 'const', value: false };
	if (flat.length === 1 && flat[0] !== undefined) return flat[0];
	return { t: 'or', of: flat };
}

/** Recursively normalizes boolean connectives while preserving PostgreSQL 3-valued negation semantics. */
export function normalizePredicate(p: Pred): Pred {
	if (p.t === 'and') return normalizeConjunction(p.of.map(normalizePredicate));
	if (p.t === 'or') return normalizeDisjunction(p.of.map(normalizePredicate));
	if (p.t === 'not') {
		const inner = normalizePredicate(p.of);
		return inner.t === 'const' ? { t: 'const', value: !inner.value } : { t: 'not', of: inner };
	}
	return p;
}

/** Resolves a level's row-scope arms: unscoped for `raw`/`undefined`, fail-closed `deny` for empty/false arms. */
export function resolveScopeArms(
	level: 'raw' | 'scoped',
	arms: readonly Pred[] | undefined
): ResolvedScope {
	if (level !== 'scoped' || arms === undefined) return { kind: 'unscoped' };
	if (arms.length === 0) return { kind: 'deny' };
	const combined = normalizeDisjunction(arms.map(normalizePredicate));
	if (combined.t === 'const' && !combined.value) return { kind: 'deny' };
	return { kind: 'predicate', pred: combined };
}

/** Fail-closed, commutative intersection of two scopes (`deny` absorbs everything; `unscoped` is identity). */
export function intersectScopePredicates(
	outer: ResolvedScope,
	inner: ResolvedScope
): ResolvedScope {
	if (outer.kind === 'deny' || inner.kind === 'deny') return { kind: 'deny' };
	if (outer.kind === 'unscoped') return inner;
	if (inner.kind === 'unscoped') return outer;
	const combined = normalizeConjunction([outer.pred, inner.pred]);
	if (combined.t === 'const' && !combined.value) return { kind: 'deny' };
	return { kind: 'predicate', pred: combined };
}

/** Whether a resolved scope admits every row without restriction. */
export function isScopeUnrestricted(scope: ResolvedScope): boolean {
	if (scope.kind === 'unscoped') return true;
	if (scope.kind === 'deny') return false;
	return scope.pred.t === 'const' && scope.pred.value;
}

/** Evaluates whether `op` is safe and admitted on `field` (preserving ordered-kind and opaque-kind boundaries). */
export function admitFieldOperator(field: FieldOperatorTarget, op: string): FieldOperatorVerdict {
	if (op === 'is_null' && (!field.many || field.pg !== 'jsonb')) return 'ok';
	if (field.pg === 'jsonb' && field.many && field.hasShape) return 'ok';
	if (field.many) {
		return op === 'has' || op === 'eq' || op === 'ne' ? 'ok' : 'unsupported';
	}
	if (field.kind === 'period') {
		const of = field.periodOf ?? 'instant';
		if (
			(of === 'date' && (op === 'from' || op === 'to')) ||
			(of === 'instant' && (op === 'start' || op === 'end'))
		) {
			return 'ok';
		}
		return PERIOD_RANGE_OPS.has(op) ? 'ok' : 'unsupported';
	}
	if (field.kind === 'point') {
		return op === 'near' || op === 'within' ? 'ok' : 'unsupported';
	}
	if (JSON_KINDS.has(field.kind)) {
		if (op === 'contains' || op === 'eq' || op === 'ne') return 'ok';
		return field.hasShape ? 'ok' : 'unsupported';
	}
	if (OPAQUE_SCALAR_KINDS.has(field.kind)) return 'unsupported';
	if (CMP_OPS.has(op)) {
		if (
			op !== 'eq' &&
			op !== 'ne' &&
			!ORDERED_KINDS.has(field.kind) &&
			!(field.kind === 'id' && field.pg === 'int8')
		) {
			return 'not_ordered';
		}
		return 'ok';
	}
	if (op === 'in') return 'ok';
	if ((op === 'like' || op === 'folded' || op === 'digits') && field.kind === 'text') return 'ok';
	if (op === 'older_than' && field.kind === 'instant') return 'ok';
	return 'unsupported';
}

/** Whether a related row's scalar field kind can feed a filter aggregate (`sum`, `avg`, `min`, `max`). */
export function admitAggregateWhere(kind: string, op: 'sum' | 'min' | 'max' | 'avg'): boolean {
	return (
		SUMMABLE_KINDS.has(kind) ||
		((op === 'min' || op === 'max') && (kind === 'date' || kind === 'instant'))
	);
}
