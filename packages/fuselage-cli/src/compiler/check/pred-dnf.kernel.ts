// Pure zero-dependency static predicate DNF & satisfiability / disjointness core.
// Directly imported by `rules.ts` and `pred-dnf.verify.tla.ts`.
import type { Ops } from '@norbital-ai/fuselage/tooling';

export type FieldConstraint = Readonly<{
	readonly eq?: readonly string[];
	readonly neq?: readonly string[];
	readonly inSet?: readonly string[];
	readonly notInSet?: readonly string[];
	readonly isNull?: boolean;
	readonly nullConflict?: true;
	readonly gt?: readonly (number | string)[];
	readonly gte?: readonly (number | string)[];
	readonly lt?: readonly (number | string)[];
	readonly lte?: readonly (number | string)[];
}>;

export type Conj = ReadonlyMap<string, FieldConstraint>;

export const MAX_DNF_BRANCHES = 32;

const isPlainObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
	typeof v === 'object' && v !== null && !Array.isArray(v);
const isVarRef = (v: unknown): boolean => isPlainObject(v) && typeof v['var'] === 'string';
const isScalarLit = (v: unknown): v is string | number | boolean =>
	typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const litKey = (v: string | number | boolean): string => JSON.stringify(v);
const isOrdLit = (v: unknown): v is number | string =>
	typeof v === 'number' || typeof v === 'string';

// A predicate does not say what kind its field is, so two literals are told apart, or ordered, only where every kind
// that takes them agrees.
const DECIMAL = /^-?\d+(\.\d+)?$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT_OR_TIME = /^(\d{4}-\d{2}-\d{2}T|\d{2}:\d{2})/;
/**
 * What two spellings of one value share: '10', '10.00' and 10 are one decimal, 'A@x' and 'a@x' one address. An instant or
 * a time has too many spellings to compare, so all of them share one.
 */
const meaning = (key: string): unknown => {
	const v: unknown = JSON.parse(key);
	if (typeof v !== 'string') return v;
	return DECIMAL.test(v) ? Number(v) : INSTANT_OR_TIME.test(v) ? 'clock' : v.toLowerCase();
};
/** How `a` stands to `b` (below 0, 0, above 0), or NaN, which passes no comparison, where kinds differ ('9' and '10'). */
const order = (a: number | string, b: number | string): number => {
	if (a === b) return 0;
	if (typeof a === 'number' && typeof b === 'number') return a - b;
	if (typeof a === 'number' || typeof b === 'number') return NaN;
	const asText = a < b ? -1 : 1;
	if (DAY.test(a) && DAY.test(b)) return asText;
	return DECIMAL.test(a) && DECIMAL.test(b) && Math.sign(Number(a) - Number(b)) === asText
		? asText
		: NaN;
};

/** What operators ask of their field, by operator; `undefined`: the operand is no literal, so literals do not decide it. */
type Reading = {
	readonly [Op in keyof Ops<never, { kind: 'int' }>]-?: (
		operand: unknown
	) => FieldConstraint | undefined;
};
/** Every operator that compares a field with literals, as a policy names it: a name the language has not does not compile. */
const ASKED: Reading = {
	eq: (v) => (isScalarLit(v) ? { eq: [litKey(v)] } : undefined),
	ne: (v) => (isScalarLit(v) ? { neq: [litKey(v)] } : undefined),
	in: (v) => (Array.isArray(v) && v.every(isScalarLit) ? { inSet: v.map(litKey) } : undefined),
	is_null: (v) => (typeof v === 'boolean' ? { isNull: v } : undefined),
	gt: (v) => (isOrdLit(v) ? { gt: [v] } : undefined),
	gte: (v) => (isOrdLit(v) ? { gte: [v] } : undefined),
	lt: (v) => (isOrdLit(v) ? { lt: [v] } : undefined),
	lte: (v) => (isOrdLit(v) ? { lte: [v] } : undefined)
};
/** The same under `not`, which holds of a null wherever the operator does not. (A negated range is the rest or a null: two.) */
const DENIED: Reading = {
	eq: ASKED.ne,
	ne: ASKED.eq,
	in: (v) => (Array.isArray(v) && v.every(isScalarLit) ? { notInSet: v.map(litKey) } : undefined),
	is_null: (v) => (typeof v === 'boolean' ? { isNull: !v } : undefined),
	gt: () => undefined,
	gte: () => undefined,
	lt: () => undefined,
	lte: () => undefined
};
/** A field's condition as its operators, a shorthand written out: a value is `eq`, a list `in`, null `is_null`. */
const operators = (v: unknown): Readonly<Record<string, unknown>> =>
	isPlainObject(v) && !isVarRef(v)
		? v
		: v === null
			? { is_null: true }
			: Array.isArray(v)
				? { in: v }
				: { eq: v };
const read = (by: Reading, ops: Readonly<Record<string, unknown>>): readonly FieldConstraint[] =>
	Object.entries(by).flatMap(([op, asks]) => {
		const asked = Object.hasOwn(ops, op) ? asks(ops[op]) : undefined;
		return asked === undefined ? [] : [asked];
	});

/** Combines two constraints on the same field into their conjunction, preserving nullness conflicts. */
export const mergeConstraint = (
	a: FieldConstraint | undefined,
	b: FieldConstraint
): FieldConstraint => {
	if (a === undefined) return b;
	const eq = [...(a.eq ?? []), ...(b.eq ?? [])];
	const neq = [...(a.neq ?? []), ...(b.neq ?? [])];
	const notInSet = [...(a.notInSet ?? []), ...(b.notInSet ?? [])];
	const gt = [...(a.gt ?? []), ...(b.gt ?? [])];
	const gte = [...(a.gte ?? []), ...(b.gte ?? [])];
	const lt = [...(a.lt ?? []), ...(b.lt ?? [])];
	const lte = [...(a.lte ?? []), ...(b.lte ?? [])];
	let inSet = a.inSet;
	if (b.inSet !== undefined) {
		const shared = new Set(b.inSet.map(meaning));
		inSet = inSet === undefined ? b.inSet : inSet.filter((x) => shared.has(meaning(x)));
	}
	const nullConflict =
		a.nullConflict === true ||
		b.nullConflict === true ||
		(a.isNull !== undefined && b.isNull !== undefined && a.isNull !== b.isNull);
	const isNull = nullConflict ? undefined : a.isNull === undefined ? b.isNull : a.isNull;
	return {
		...(eq.length > 0 ? { eq } : {}),
		...(neq.length > 0 ? { neq } : {}),
		...(inSet !== undefined ? { inSet } : {}),
		...(notInSet.length > 0 ? { notInSet } : {}),
		...(isNull !== undefined ? { isNull } : {}),
		...(nullConflict ? { nullConflict: true as const } : {}),
		...(gt.length > 0 ? { gt } : {}),
		...(gte.length > 0 ? { gte } : {}),
		...(lt.length > 0 ? { lt } : {}),
		...(lte.length > 0 ? { lte } : {})
	};
};

/** Whether `c` shuts out the literal `key` by its exclusions or its bounds. */
const shutsOut = (c: FieldConstraint, key: string): boolean => {
	if (c.neq?.includes(key) || c.notInSet?.includes(key)) return true;
	const v: unknown = JSON.parse(key);
	if (!isOrdLit(v)) return false;
	return [
		c.gt?.some((b) => order(v, b) <= 0),
		c.gte?.some((b) => order(v, b) < 0),
		c.lt?.some((b) => order(v, b) >= 0),
		c.lte?.some((b) => order(v, b) > 0)
	].includes(true);
};

/** Whether a field constraint is statically unsatisfiable. */
export const constraintContradicts = (c: FieldConstraint): boolean => {
	if (c.nullConflict === true) return true;
	if (c.isNull === true) {
		if (
			(c.eq?.length ?? 0) > 0 ||
			c.inSet !== undefined ||
			(c.gt?.length ?? 0) > 0 ||
			(c.gte?.length ?? 0) > 0 ||
			(c.lt?.length ?? 0) > 0 ||
			(c.lte?.length ?? 0) > 0
		)
			return true;
	}
	const one = new Set(c.eq?.map(meaning));
	if (one.size > 1 || c.eq?.some((key) => shutsOut(c, key))) return true;
	if (c.inSet?.every((key) => shutsOut(c, key) || (one.size > 0 && !one.has(meaning(key)))))
		return true;
	for (const lo of c.gt ?? []) {
		for (const hi of c.lt ?? []) if (order(lo, hi) >= 0) return true;
		for (const hi of c.lte ?? []) if (order(lo, hi) >= 0) return true;
	}
	for (const lo of c.gte ?? []) {
		for (const hi of c.lt ?? []) if (order(lo, hi) >= 0) return true;
		for (const hi of c.lte ?? []) if (order(lo, hi) > 0) return true;
	}
	return false;
};

/** Conjoins two field-constraint maps, returning `null` if any shared field becomes contradictory. */
export const mergeConj = (a: Conj, b: Conj): Conj | null => {
	const merged = new Map<string, FieldConstraint>();
	for (const [k, v] of a) {
		if (constraintContradicts(v)) return null;
		merged.set(k, v);
	}
	for (const [k, v] of b) {
		const prev = merged.get(k);
		const next = mergeConstraint(prev, v);
		if (constraintContradicts(next)) return null;
		merged.set(k, next);
	}
	return merged;
};

/** Whether a key is a search or a quantifier, never a field. */
const unread = (key: string): boolean =>
	key.startsWith('$') || key === 'is' || key === 'some' || key === 'none' || key === 'every';

/**
 * Lowers a declarative `where` predicate into at most `MAX_DNF_BRANCHES` conjunctions that cover every row it holds of.
 * A part it does not read (`{ var }`, a relationship, a part that would pass the limit) is left out: without it the form
 * covers more rows, never fewer.
 */
export const predToDnf = (pred: unknown): readonly Conj[] => {
	if (!isPlainObject(pred)) return [new Map()];
	let branches: readonly Conj[] = [new Map()];
	const conjoin = (rhs: readonly Conj[]) => {
		const next: Conj[] = [];
		for (const a of branches) {
			for (const b of rhs) {
				const merged = mergeConj(a, b);
				if (merged === null) continue;
				if (next.length === MAX_DNF_BRANCHES) return branches;
				next.push(merged);
			}
		}
		return next;
	};
	for (const [k, v] of Object.entries(pred)) {
		if (k === 'and' && Array.isArray(v)) {
			for (const item of v) branches = conjoin(predToDnf(item));
			continue;
		}
		if (k === 'or' && Array.isArray(v)) {
			// (no arm, or none that a row meets: no row)
			branches = conjoin(v.flatMap((item) => predToDnf(item)));
			continue;
		}
		if (k === 'not' && isPlainObject(v)) {
			const [negated, ...others] = Object.entries(v);
			if (negated === undefined || others.length > 0 || unread(negated[0])) continue;
			const ops = operators(negated[1]);
			// several operators on the field are one condition: its negation is not the negation of the first
			if (Object.keys(ops).length === 1)
				for (const asked of read(DENIED, ops)) branches = conjoin([new Map([[negated[0], asked]])]);
			continue;
		}
		if (unread(k)) continue;
		for (const asked of read(ASKED, operators(v))) branches = conjoin([new Map([[k, asked]])]);
	}
	return branches;
};

/** Whether two static predicates can never match the same row (sound; conservative on `{ var }` and relations). */
export const predicatesDisjoint = (a: unknown, b: unknown): boolean => {
	const left = predToDnf(a);
	const right = predToDnf(b);
	if (left.length === 0 || right.length === 0) return true;
	for (const l of left) {
		for (const r of right) {
			if (mergeConj(l, r) !== null) return false;
		}
	}
	return true;
};
