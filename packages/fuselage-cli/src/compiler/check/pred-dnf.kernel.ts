// Pure zero-dependency static predicate DNF & satisfiability / disjointness core.
// Directly imported by `rules.ts` and `pred-dnf.verify.tla.ts`.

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
		inSet = inSet === undefined ? b.inSet : inSet.filter((x) => b.inSet?.includes(x));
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
	if (c.eq !== undefined && c.eq.length > 0) {
		const first = c.eq[0];
		if (first === undefined) return false;
		if (c.eq.some((v) => v !== first)) return true;
		if (c.neq?.includes(first)) return true;
		if (c.notInSet?.includes(first)) return true;
		if (c.inSet !== undefined && !c.inSet.includes(first)) return true;
		const parsed: unknown = JSON.parse(first);
		if (isOrdLit(parsed)) {
			if (c.gt?.some((b) => typeof b === typeof parsed && !(parsed > b))) return true;
			if (c.gte?.some((b) => typeof b === typeof parsed && !(parsed >= b))) return true;
			if (c.lt?.some((b) => typeof b === typeof parsed && !(parsed < b))) return true;
			if (c.lte?.some((b) => typeof b === typeof parsed && !(parsed <= b))) return true;
		}
	}
	if (c.inSet !== undefined) {
		const excluded = new Set([...(c.neq ?? []), ...(c.notInSet ?? [])]);
		const surviving = c.inSet.filter((k) => {
			if (excluded.has(k)) return false;
			const parsed: unknown = JSON.parse(k);
			if (isOrdLit(parsed)) {
				if (c.gt?.some((b) => typeof b === typeof parsed && !(parsed > b))) return false;
				if (c.gte?.some((b) => typeof b === typeof parsed && !(parsed >= b))) return false;
				if (c.lt?.some((b) => typeof b === typeof parsed && !(parsed < b))) return false;
				if (c.lte?.some((b) => typeof b === typeof parsed && !(parsed <= b))) return false;
			}
			return true;
		});
		if (surviving.length === 0) return true;
	}
	for (const lo of c.gt ?? []) {
		for (const hi of c.lt ?? []) if (typeof lo === typeof hi && lo >= hi) return true;
		for (const hi of c.lte ?? []) if (typeof lo === typeof hi && lo >= hi) return true;
	}
	for (const lo of c.gte ?? []) {
		for (const hi of c.lt ?? []) if (typeof lo === typeof hi && lo >= hi) return true;
		for (const hi of c.lte ?? []) if (typeof lo === typeof hi && lo > hi) return true;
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

/** Lowers a declarative `where` predicate into bounded DNF conjunctions (sound over-approximation on `{ var }` and relations). */
export const predToDnf = (pred: unknown): readonly Conj[] => {
	if (!isPlainObject(pred)) return [new Map()];
	let branches: readonly Conj[] = [new Map()];
	const conjoin = (rhs: readonly Conj[]) => {
		const next: Conj[] = [];
		for (const a of branches) {
			for (const b of rhs) {
				const merged = mergeConj(a, b);
				if (merged !== null) next.push(merged);
				if (next.length >= MAX_DNF_BRANCHES) return next;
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
			const union: Conj[] = [];
			for (const item of v) {
				for (const branch of predToDnf(item)) {
					union.push(branch);
					if (union.length >= MAX_DNF_BRANCHES) break;
				}
				if (union.length >= MAX_DNF_BRANCHES) break;
			}
			branches = union.length === 0 ? [new Map()] : conjoin(union);
			continue;
		}
		if (k === 'not' && isPlainObject(v)) {
			const keys = Object.keys(v);
			if (keys.length === 1) {
				const field = keys[0];
				const inner = field === undefined ? undefined : v[field];
				if (field !== undefined && isPlainObject(inner)) {
					if (isScalarLit(inner['eq'])) {
						branches = conjoin([new Map([[field, { neq: [litKey(inner['eq'])] }]])]);
					} else if (Array.isArray(inner['in']) && inner['in'].every(isScalarLit)) {
						branches = conjoin([new Map([[field, { notInSet: inner['in'].map(litKey) }]])]);
					} else if (typeof inner['is_null'] === 'boolean') {
						branches = conjoin([new Map([[field, { isNull: !inner['is_null'] }]])]);
					}
				}
			}
			continue;
		}
		if (k === 'is' || k === 'some' || k === 'none' || k === 'every') continue;
		if (isScalarLit(v)) {
			branches = conjoin([new Map([[k, { eq: [litKey(v)] }]])]);
		} else if (isPlainObject(v) && !isVarRef(v)) {
			const parts: FieldConstraint[] = [];
			if (isScalarLit(v['eq'])) parts.push({ eq: [litKey(v['eq'])] });
			if (isScalarLit(v['neq'])) parts.push({ neq: [litKey(v['neq'])] });
			if (Array.isArray(v['in']) && v['in'].every(isScalarLit))
				parts.push({ inSet: v['in'].map(litKey) });
			if (Array.isArray(v['not_in']) && v['not_in'].every(isScalarLit))
				parts.push({ notInSet: v['not_in'].map(litKey) });
			if (typeof v['is_null'] === 'boolean') parts.push({ isNull: v['is_null'] });
			if (isOrdLit(v['gt'])) parts.push({ gt: [v['gt']] });
			if (isOrdLit(v['gte'])) parts.push({ gte: [v['gte']] });
			if (isOrdLit(v['lt'])) parts.push({ lt: [v['lt']] });
			if (isOrdLit(v['lte'])) parts.push({ lte: [v['lte']] });
			const [firstPart, ...restParts] = parts;
			if (firstPart !== undefined) {
				let combined = firstPart;
				for (const nextPart of restParts) combined = mergeConstraint(combined, nextPart);
				if (constraintContradicts(combined)) return [];
				branches = conjoin([new Map([[k, combined]])]);
			}
		}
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
