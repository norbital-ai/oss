// Pure zero-dependency filter predicate tree normalization, canonicalization, and round-trip kernel
// (`./where.ts` and `where.verify.tla.ts`).
import type { Json } from '@norbital-ai/store/values-pure';

/** Canonical plain-object `Where` tree node. */
export type WhereTree = { readonly [key: string]: Json };

const isJsonObject = (v: Json | undefined): v is { readonly [key: string]: Json } =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

/** Reverses a `%…%` SQL `like` pattern into space-separated words, returning `null` if unescaped `_` or outer `%` mismatch. */
export function unlikePattern(pattern: string): string | null {
	if (!/^%.*%$/s.test(pattern) || /(^|[^\\])(\\\\)*_/.test(pattern.slice(1, -1))) return null;
	return pattern
		.slice(1, -1)
		.split(/(?<=(?<!\\)(?:\\\\)*)%/)
		.map((word) => word.replace(/\\(.)/g, '$1'))
		.filter((word) => word !== '')
		.join(' ');
}

/** Wraps `inner` through one-relation hops (`rel` or `rel:arm`) as nested `{ is: … }` objects from outermost to innermost. */
export function wrapRelationPath(steps: readonly string[], inner: WhereTree): WhereTree {
	let acc: WhereTree = inner;
	for (let i = steps.length - 1; i >= 0; i--) {
		const step = steps[i] ?? '';
		const colon = step.indexOf(':');
		const name = colon < 0 ? step : step.slice(0, colon);
		const arm = colon < 0 ? undefined : step.slice(colon + 1);
		acc = { [name]: arm === undefined ? { is: acc } : { [arm]: { is: acc } } };
	}
	return acc;
}

/** Wraps an inline JSON field leaf predicate through optional union arms and nested object steps, keeping `not` at the leaf. */
export function wrapInlinePath(
	name: string,
	arm: string | undefined,
	inlineSteps: readonly string[],
	body: Json,
	negateLeaf: boolean
): WhereTree {
	if (inlineSteps.length === 0) {
		return { [name]: arm === undefined ? body : { [arm]: body } };
	}
	const lastStep = inlineSteps[inlineSteps.length - 1] ?? '';
	const lastColon = lastStep.indexOf(':');
	const leafName = lastColon < 0 ? lastStep : lastStep.slice(0, lastColon);
	const leafArm = lastColon < 0 ? undefined : lastStep.slice(lastColon + 1);
	const leaf: WhereTree = { [leafName]: leafArm === undefined ? body : { [leafArm]: body } };
	let inner: WhereTree = negateLeaf ? { not: leaf } : leaf;
	for (let j = inlineSteps.length - 2; j >= 0; j--) {
		const step = inlineSteps[j] ?? '';
		const colon = step.indexOf(':');
		const sn = colon < 0 ? step : step.slice(0, colon);
		const sa = colon < 0 ? undefined : step.slice(colon + 1);
		inner = { [sn]: sa === undefined ? inner : { [sa]: inner } };
	}
	return { [name]: arm === undefined ? inner : { [arm]: inner } };
}

/** Canonicalizes a boolean group (`and`/`or`, optional `not`), dropping empty groups and unwrapping singleton `and`. */
export function combineGroupWhere(
	join: 'and' | 'or',
	parts: readonly WhereTree[],
	not = false
): WhereTree | null {
	if (parts.length === 0) return null;
	const first = parts[0];
	const body: WhereTree =
		parts.length === 1 && join === 'and' && first !== undefined ? first : { [join]: parts };
	return not ? { not: body } : body;
}

/** Canonicalizes the inner predicate of a `some`/`none`/`every` many-relation quantifier. */
export function combineManyScopeWhere(parts: readonly WhereTree[]): WhereTree {
	if (parts.length === 0) return {};
	const first = parts[0];
	if (parts.length === 1 && first !== undefined) return first;
	return { and: parts };
}

/** Lowers an `is_empty` / `not_empty` list-field operator into its canonical `is_null` + empty-array `Where` pair. */
export function lowerEmptyArrayWhere(field: string, op: 'is_empty' | 'not_empty'): WhereTree {
	return op === 'is_empty'
		? { or: [{ [field]: { is_null: true } }, { [field]: { eq: [] } }] }
		: { and: [{ [field]: { is_null: false } }, { [field]: { ne: [] } }] };
}

/** Recognizes the canonical `is_empty` / `not_empty` pair inside an `or` / `and` list, returning `{ field, op }` or `null`. */
export function recognizeEmptyArrayWhere(
	join: 'and' | 'or',
	items: readonly Json[]
): { readonly field: string; readonly op: 'is_empty' | 'not_empty' } | null {
	if (items.length !== 2) return null;
	const left = items[0];
	const right = items[1];
	if (!isJsonObject(left) || !isJsonObject(right)) return null;
	const leftKeys = Object.keys(left);
	const rightKeys = Object.keys(right);
	const field = leftKeys[0];
	if (field === undefined || leftKeys.length !== 1 || rightKeys.length !== 1) return null;
	if (rightKeys[0] !== field) return null;
	const nullTest = left[field];
	const arrayTest = right[field];
	const equality = join === 'or' ? 'eq' : 'ne';
	if (!isJsonObject(nullTest) || Object.keys(nullTest).length !== 1) return null;
	if (nullTest['is_null'] !== (join === 'or')) return null;
	if (!isJsonObject(arrayTest) || Object.keys(arrayTest).length !== 1) return null;
	const empty = arrayTest[equality];
	if (!Array.isArray(empty) || empty.length !== 0) return null;
	return { field, op: join === 'or' ? 'is_empty' : 'not_empty' };
}

/** Lowers a `has_any` / `has_all` multi-value membership test into an `or` / `and` of `{ [field]: { has } }` clauses. */
export function lowerHasListWhere(
	field: string,
	op: 'has_any' | 'has_all',
	list: readonly Json[]
): WhereTree | null {
	if (list.length === 0) return null;
	const join = op === 'has_all' ? 'and' : 'or';
	return { [join]: list.map((value) => ({ [field]: { has: value } })) };
}

/** Recognizes a homogeneous group of literal `has` conditions on the same path as `has_any` / `has_all`. */
export function recognizeHasListGroup<V>(
	join: 'and' | 'or',
	nodes: readonly {
		readonly t: string;
		readonly op?: string;
		readonly path?: string;
		readonly arg?: { readonly _tag: string; readonly lit?: V } | null;
	}[]
): {
	readonly path: string;
	readonly op: 'has_any' | 'has_all';
	readonly list: readonly V[];
} | null {
	if (nodes.length === 0) return null;
	const first = nodes[0];
	if (first === undefined || first.t !== 'cond' || first.op !== 'has' || first.path === undefined)
		return null;
	const list: V[] = [];
	for (const node of nodes) {
		if (
			node.t !== 'cond' ||
			node.op !== 'has' ||
			node.path !== first.path ||
			node.arg === undefined ||
			node.arg === null ||
			node.arg._tag !== 'lit' ||
			node.arg.lit === undefined
		) {
			return null;
		}
		list.push(node.arg.lit);
	}
	return { path: first.path, op: join === 'and' ? 'has_all' : 'has_any', list };
}

/**
 * Whether `not` may collapse into `not_in`: only for a sole `in` leaf at the current record scope
 * (collapsing across a relation `is` hop changes null-relation semantics and is refused).
 */
export function canCollapseNotIn(
	sole: { readonly t: string; readonly op?: string; readonly path?: string } | undefined,
	prefixLen: number
): boolean {
	return (
		sole !== undefined &&
		sole.t === 'cond' &&
		sole.op === 'in' &&
		sole.path !== undefined &&
		!sole.path.slice(prefixLen).includes('.')
	);
}

/** Splits a `Where` object into its independent top-level conjunct clauses. */
export function extractTopClauses(w: Json): Json[] {
	if (!isJsonObject(w)) return [];
	const keys = Object.keys(w);
	if (keys.length === 0) return [];
	if (keys.length === 1 && Array.isArray(w['and'])) return [...w['and']];
	return Object.entries(w).map(([k, v]) => ({ [k]: v }));
}
