// Read literals → the read IR. This is decode: an unknown key or operator fails `invalid` with its path, never a
// silently ignored filter. Field names are checked against the model; exposure is the compiler's (it knows who reads).
// Browser-safe.
import { Array as EffectArray, Effect, Predicate, Result } from 'effect';
import { KIND, UUID_PATTERN, is_plain_date } from './lang/kind.ts';
import { ELEMENT, SYNC_STATUS } from './ir.ts';
import { compile_var, duration_seconds, member_admits } from './lang/vars.ts';
import type {
	Arg,
	Bucket,
	Cmp,
	PathTest,
	Operand,
	Order,
	PageIR,
	Pred,
	ReadIR,
	RelSelectIR,
	SelectIR,
	SyncStatus
} from './ir.ts';
import { STORE_LIMITS } from './limits.ts';
import { StoreError } from './errors.ts';
import type { Json } from './values.ts';
import type { Catalog, FieldInfo, KindSpec, ModelInfo } from './catalog.ts';
import { SEMANTIC, SYSTEM_COLUMN_SET, exposure_of, family, field_info } from './catalog.ts';
import {
	admitAggregateWhere,
	admitFieldOperator,
	normalizeConjunction,
	normalizeDisjunction
} from './read/predicate.kernel.ts';

/**
 * A value position's operand as a literal writes it: a same-row column, or a `{ var }` CEL expression (lang/vars)
 * whose type and actor members the position admits. A read never carries a time variable: its edge evaluates it.
 */
type WireOperand = { field: string } | { var: string };
type Obj = { readonly [k: string]: unknown };
const invalid = (message: string) => Effect.fail(StoreError.of('invalid', 'decode', message));
const WHERE_MAX_DEPTH = STORE_LIMITS.where.depth,
	WHERE_MAX_LIST = STORE_LIMITS.where.list,
	ORDER_MAX_KEYS = STORE_LIMITS.orderKeys;
export const is_operand = (v: unknown): v is { field: string } | { var: string } => {
	if (!Predicate.isObject(v)) return false;
	const ks = Object.keys(v);
	return ks.length === 1 && (ks[0] === 'field' || ks[0] === 'var');
};
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** `{ member, field }`: a keyed read's reference to an earlier member's values (`MemberRef`). */
const isMemberRef = (v: unknown): v is { readonly member: string; readonly field: string } =>
	Predicate.isObject(v) &&
	Object.keys(v).length === 2 &&
	typeof v.member === 'string' &&
	/^[A-Za-z0-9_:]+$/.test(v.member) &&
	typeof v.field === 'string' &&
	v.field.split('.').every((part) => NAME.test(part));
const isCmp = (op: string): op is Cmp => ['eq', 'ne', 'lt', 'lte', 'gt', 'gte'].includes(op);
const ORDERED = new Set(
	Object.entries(KIND)
		.filter(([, entry]) => entry.traits.ordered)
		.map(([kind]) => kind)
);
const DEC = /^-?\d+(\.\d+)?$/;
/** `$search` / `$similar` text, and `$similar`'s nearest rows: 20 unless it says, at most 200. */
const SEARCH_MAX_TEXT = 500,
	SIMILAR_TOP = 20,
	SIMILAR_MAX_TOP = 200;

const modelInfo = (cat: Catalog, name: string): Effect.Effect<ModelInfo, StoreError> => {
	const m = cat.models.get(name);
	return m === undefined ? invalid(`unknown model '${name}'`) : Effect.succeed(m);
};
const and = (of: readonly Pred[]): Pred => normalizeConjunction(of);
/** An object's entries. An `undefined` one is refused with its path: dropped, the predicate would match more rows. */
const entries = (o: Obj, path: string): Effect.Effect<[string, unknown][], StoreError> => {
	const es = Object.entries(o);
	const lost = es.find(([, v]) => v === undefined);
	return lost === undefined
		? Effect.succeed(es)
		: invalid(`${path}.${lost[0]}: is undefined; leave it out, or say what it compares with`);
};
/** A node that must say something (`{ status: {} }`, `not: {}`) is refused with its path. */
const nonEmpty = (
	o: unknown,
	path: string,
	what: string
): Effect.Effect<[string, unknown][], StoreError> =>
	!Predicate.isObject(o)
		? invalid(`${path}: ${what}`)
		: Effect.flatMap(entries(o, path), (es) =>
				es.length === 0 ? invalid(`${path}: empty; ${what}`) : Effect.succeed(es)
			);
const list = (v: unknown, path: string): Effect.Effect<readonly unknown[], StoreError> =>
	!EffectArray.isArray(v)
		? invalid(`${path}: takes a list`)
		: v.length > WHERE_MAX_LIST
			? invalid(`${path}: more than ${WHERE_MAX_LIST} items`)
			: Effect.succeed(v);

/** The literal a value of `f`'s kind takes, or what it should have been; `null` is refused (`is_null` says it). */
function literalOf(f: FieldInfo, v: unknown): { readonly ok: Json } | string {
	const k = f.kind;
	if (v === null || v === undefined) return 'a value (use is_null for null)';
	if (k === 'int' || k === 'count')
		return typeof v === 'number' && Number.isSafeInteger(v) ? { ok: v } : 'an integer';
	if (k === 'decimal' || k === 'money' || k === 'sum' || k === 'number') {
		if (typeof v === 'number' && Number.isFinite(v)) return { ok: v };
		if (typeof v === 'string' && DEC.test(v)) return { ok: v };
		return 'a decimal';
	}
	if (k === 'bool') return typeof v === 'boolean' ? { ok: v } : 'a boolean';
	// PostgreSQL has no year 0, and `Date.parse` rolls February 30 into March: the day itself must exist
	if (k === 'date') return is_plain_date(v) && v >= '0001' ? { ok: v } : 'an ISO date';
	if (k === 'instant')
		return typeof v === 'string' &&
			/^\d{4}-\d{2}-\d{2}T/.test(v) &&
			is_plain_date(v.slice(0, 10)) &&
			v >= '0001' &&
			!Number.isNaN(Date.parse(v))
			? { ok: v }
			: 'an ISO instant';
	if (k === 'time')
		return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?$/.test(v)
			? { ok: v }
			: 'a time';
	if (k === 'id' && f.pg === 'int8')
		return typeof v === 'number' && Number.isSafeInteger(v) ? { ok: v } : 'an integer id';
	if (k === 'id')
		return typeof v === 'string' && (f.pg !== 'uuid' || UUID_PATTERN.test(v)) ? { ok: v } : 'an id';
	if (typeof v !== 'string') return 'text';
	if (f.values !== undefined && !f.values.includes(v)) return `one of ${f.values.join(', ')}`;
	return { ok: v };
}
/** A `like` pattern PostgreSQL takes: text that does not end inside an escape. */
const pattern = (v: unknown): v is string =>
	typeof v === 'string' && !/(?:^|[^\\])(?:\\\\)*\\$/.test(v);
/** A literal of `f`'s kind at `path`. */
const literal = (f: FieldInfo, v: unknown, path: string): Effect.Effect<Json, StoreError> => {
	const r = literalOf(f, v);
	return typeof r === 'string' ? invalid(`${path}: '${f.name}' takes ${r}`) : Effect.succeed(r.ok);
};
/** Normalize the authored wire shape once; interiors match one discriminator. */
function tagged_operand(o: WireOperand): Operand {
	return 'field' in o ? { _tag: 'Field', field: o.field } : { _tag: 'Var', text: o.var };
}

/** An operand only where its kind admits it (mirrors `Dyn`/`DynList` of the where types). */
const operand = (
	info: ModelInfo,
	f: FieldInfo,
	o: WireOperand,
	path: string,
	list: boolean,
	kind?: 'date' | 'instant'
): Effect.Effect<Operand, StoreError> => {
	const refuse = invalid(`${path}: '${f.name}' does not take ${JSON.stringify(o)}`);
	const effective = kind === undefined ? f : field_info(f.name, { kind });
	if ('field' in o) {
		const g =
			!list && typeof o.field === 'string' && !o.field.includes('.')
				? info.fields.get(o.field)
				: undefined;
		return g !== undefined && family(g) === family(effective)
			? Effect.succeed(tagged_operand(o))
			: refuse;
	}
	if (typeof o.var !== 'string') return refuse;
	const c = compile_var(
		o.var,
		list
			? 'list'
			: effective.kind === 'date'
				? 'date'
				: effective.kind === 'instant'
					? 'instant'
					: 'text'
	);
	if ('error' in c) return invalid(`${path}: '${f.name}' ${c.error}`);
	if (c.time)
		return invalid(
			`${path}: a read takes a value, not ${JSON.stringify(o)}; materialize time before reading`
		);
	return c.actor.every((m) => member_admits(f, m)) ? Effect.succeed(tagged_operand(o)) : refuse;
};
const val = (
	info: ModelInfo,
	f: FieldInfo,
	v: unknown,
	path: string,
	kind?: 'date' | 'instant'
): Effect.Effect<Arg, StoreError> =>
	is_operand(v)
		? operand(info, f, v, path, false, kind)
		: Effect.map(
				literal(kind === undefined ? f : field_info(f.name, { kind }), v, path),
				(value): Arg => ({
					_tag: 'Lit',
					value
				})
			);
export const argument_list = (
	value: Extract<Pred, { t: 'in' }>['args']
): value is readonly Json[] => EffectArray.isArray(value);

const point = (v: unknown): v is { readonly lat: number; readonly lng: number } =>
	Predicate.isObject(v) &&
	typeof v.lat === 'number' &&
	typeof v.lng === 'number' &&
	Number.isFinite(v.lat) &&
	Number.isFinite(v.lng);
const periodArg = Effect.fnUntraced(function* (
	info: ModelInfo,
	f: FieldInfo,
	v: unknown,
	path: string
) {
	const lo = f.period_of === 'date' ? 'from' : 'start',
		hi = f.period_of === 'date' ? 'to' : 'end';
	if (!Predicate.isObject(v) || !(lo in v) || !(hi in v) || Object.keys(v).length !== 2)
		return yield* invalid(`${path}: takes a period { ${lo}, ${hi} }`);
	const a = yield* val(info, f, v[lo], `${path}.${lo}`, f.period_of);
	const b: Arg =
		v[hi] === null
			? { _tag: 'Lit', value: null }
			: yield* val(info, f, v[hi], `${path}.${hi}`, f.period_of);
	if (
		a._tag === 'Lit' &&
		b._tag === 'Lit' &&
		typeof a.value === 'string' &&
		typeof b.value === 'string' &&
		(f.period_of === 'date' ? a.value > b.value : Date.parse(a.value) > Date.parse(b.value))
	)
		return yield* invalid(`${path}: '${lo}' is after '${hi}'`);
	return { lo: a, hi: b };
});

/** `{ field: value }` is `eq` (a list `in`, null `is_null`). */
const shorthand = (f: FieldInfo, ops: unknown): unknown =>
	f.many || Predicate.isObject(ops)
		? ops
		: ops === null
			? { is_null: true }
			: EffectArray.isArray(ops)
				? { in: ops }
				: { eq: ops };

const boolean = (v: unknown, at: string): Effect.Effect<boolean, StoreError> =>
	typeof v === 'boolean' ? Effect.succeed(v) : invalid(`${at}: takes a boolean`);
/** A period's ends as its value names them, a day's or an instant's. */
const ENDS = { date: { from: 'lo', to: 'hi' }, instant: { start: 'lo', end: 'hi' } } as const;
/** `{ slot: { start: { gte, lt } } }`: one end of a period by the operators a day or an instant takes. */
const boundOps = Effect.fnUntraced(function* (
	field: string,
	of: 'date' | 'instant',
	end: 'lo' | 'hi',
	v: unknown,
	at: string
) {
	const f = field_info(field, { kind: of });
	const cmp = (op: Cmp, x: unknown, p: string) =>
		Effect.map(literal(f, x, p), (arg): Pred => ({
			t: 'bound',
			field,
			of,
			end,
			test: { op, arg }
		}));
	const tests = yield* Effect.forEach(yield* nonEmpty(v, at, 'takes operators'), ([op, x]) => {
		const p = `${at}.${op}`;
		if (op === 'is_null')
			return Effect.map(boolean(x, p), (is): Pred => ({
				t: 'bound',
				field,
				of,
				end,
				test: { op: 'null', is }
			}));
		if (op === 'in')
			return Effect.flatMap(list(x, p), (items) =>
				Effect.map(
					Effect.forEach(items, (item, i) => cmp('eq', item, `${p}[${i}]`)),
					(any): Pred => normalizeDisjunction(any)
				)
			);
		return isCmp(op) ? cmp(op, x, p) : invalid(`${p}: unknown operator '${op}'`);
	});
	return { t: 'and', of: tests } satisfies Pred;
});
const fieldOp = Effect.fnUntraced(function* (
	info: ModelInfo,
	f: FieldInfo,
	op: string,
	v: unknown,
	at: string,
	depth: number,
	readGrant: boolean
) {
	const opVerdict = admitFieldOperator(
		{
			kind: f.kind,
			pg: f.pg,
			many: f.many === true,
			periodOf: f.period_of,
			hasShape: f.shape !== undefined
		},
		op
	);
	if (opVerdict === 'not_ordered') return yield* invalid(`${at}: '${f.name}' is not ordered`);
	if (opVerdict === 'unsupported')
		return yield* invalid(
			f.kind === 'ref' || f.of !== undefined
				? `${at}: unknown operator '${op}' on '${f.name}' (ref fields filter by id with eq/ne/in/is_null, or target fields with { is: { ... } })`
				: `${at}: unknown operator '${op}' on '${f.name}'`
		);
	if (op === 'is_null' && (!f.many || f.pg !== 'jsonb')) {
		const pred: Pred = { t: 'null', field: f.name, is: yield* boolean(v, at) };
		return pred;
	}
	if (f.pg === 'jsonb' && f.shape?.many === true) {
		const pred = yield* shapeOp(f.name, f.shape, op, v, [], at, depth);
		return pred ?? (yield* invalid(`${at}: unknown operator '${op}' on '${f.name}'`));
	}
	if (f.many) {
		if (op === 'has')
			return { t: 'has', field: f.name, arg: yield* literal(f, v, at) } satisfies Pred;
		if (op === 'eq' || op === 'ne')
			return {
				t: 'cmp',
				field: f.name,
				op,
				arg: {
					_tag: 'Lit',
					value: yield* Effect.forEach(yield* list(v, at), (item, index) =>
						literal(f, item, `${at}[${index}]`)
					)
				}
			} satisfies Pred;
	} else if (f.kind === 'period') {
		const of = f.period_of ?? 'instant',
			end = new Map<string, 'lo' | 'hi'>(Object.entries(ENDS[of])).get(op);
		if (end !== undefined) return yield* boundOps(f.name, of, end, v, at);
		if (op === 'contains')
			return {
				t: 'period',
				field: f.name,
				op,
				// Only a declared read scope may use the workspace date. A caller's own filter
				// still takes a materialized date, never a client-supplied clock.
				arg:
					readGrant && f.period_of === 'date' && is_operand(v) && 'var' in v && v.var === 'today'
						? tagged_operand(v)
						: yield* val(info, f, v, at, f.period_of)
			} satisfies Pred;
		if (
			op === 'overlaps' ||
			op === 'contained_by' ||
			op === 'starts_within' ||
			op === 'ends_within'
		)
			return {
				t: 'period',
				field: f.name,
				op,
				...(yield* periodArg(info, f, v, at))
			} satisfies Pred;
	} else if (f.kind === 'point') {
		if (op === 'near') {
			if (
				!EffectArray.isArray(v) ||
				v.length !== 2 ||
				!point(v[0]) ||
				typeof v[1] !== 'number' ||
				!Number.isFinite(v[1]) ||
				v[1] < 0
			)
				return yield* invalid(`${at}: takes [point, metres ≥ 0]`);
			return { t: 'geo', field: f.name, near: [v[0], v[1]] } satisfies Pred;
		}
		if (op === 'within') {
			if (Predicate.isObject(v) && Object.keys(v).length === 1) {
				if (
					EffectArray.isArray(v.bbox) &&
					v.bbox.length === 2 &&
					point(v.bbox[0]) &&
					point(v.bbox[1])
				)
					return {
						t: 'geo',
						field: f.name,
						within: { bbox: [v.bbox[0], v.bbox[1]] }
					} satisfies Pred;
				if (
					EffectArray.isArray(v.polygon) &&
					v.polygon.length >= 3 &&
					v.polygon.length <= WHERE_MAX_LIST &&
					v.polygon.every(point)
				)
					return { t: 'geo', field: f.name, within: { polygon: v.polygon } } satisfies Pred;
			}
			return yield* invalid(`${at}: takes { bbox: [point, point] } or { polygon: ≥ 3 points }`);
		}
	} else if (['json', 'object', 'record', 'union'].includes(f.kind)) {
		if (op === 'contains')
			return { t: 'json', field: f.name, contains: yield* jsonOf(v, at) } satisfies Pred;
		if ((op === 'eq' || op === 'ne') && EffectArray.isArray(v))
			return {
				t: 'cmp',
				field: f.name,
				op,
				arg: { _tag: 'Lit', value: yield* jsonOf(v, at) }
			} satisfies Pred;
		// a declared shape takes predicates at its paths
		const shaped =
			f.shape === undefined ? undefined : yield* shapeOp(f.name, f.shape, op, v, [], at, depth);
		if (shaped !== undefined) return shaped;
	} else if (!['file', 'vector', 'custom', 'ref'].includes(f.kind)) {
		if (isCmp(op)) {
			if (
				op !== 'eq' &&
				op !== 'ne' &&
				!ORDERED.has(f.kind) &&
				!(f.kind === 'id' && f.pg === 'int8')
			)
				return yield* invalid(`${at}: '${f.name}' is not ordered`);
			return { t: 'cmp', field: f.name, op, arg: yield* val(info, f, v, at) } satisfies Pred;
		}
		if (op === 'in') {
			const args = isMemberRef(v)
				? { _tag: 'Member' as const, member: v.member, field: v.field }
				: is_operand(v)
					? yield* operand(info, f, v, at, true)
					: yield* Effect.forEach(yield* list(v, at), (x, i) => literal(f, x, `${at}[${i}]`));
			return { t: 'in', field: f.name, negated: false, args } satisfies Pred;
		}
		if (op === 'like' && f.kind === 'text') {
			if (!pattern(v)) return yield* invalid(`${at}: takes a pattern string`);
			return { t: 'like', field: f.name, pattern: v } satisfies Pred;
		}
		if ((op === 'folded' || op === 'digits') && f.kind === 'text') {
			if (typeof v !== 'string') return yield* invalid(`${at}: takes text`);
			return { t: 'text', field: f.name, mode: op, value: v } satisfies Pred;
		}
		if (op === 'older_than' && f.kind === 'instant') {
			const seconds = typeof v === 'string' ? duration_seconds(v) : undefined;
			if (seconds === undefined || !Number.isSafeInteger(seconds))
				return yield* invalid(`${at}: takes a nonnegative duration`);
			return { t: 'age', field: f.name, seconds } satisfies Pred;
		}
	}
	return yield* invalid(
		f.kind === 'ref' || f.of !== undefined
			? `${at}: unknown operator '${op}' on '${f.name}' (ref fields filter by id with eq/ne/in/is_null, or target fields with { is: { ... } })`
			: `${at}: unknown operator '${op}' on '${f.name}'`
	);
});
/** A shape's structure under a json value's declared `shape`. */
const shaped = (k: KindSpec): KindSpec =>
	k.kind === 'json' && k.many !== true && k.shape !== undefined ? shaped(k.shape) : k;
const SCALAR_OPS = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'in', 'like', 'is_null'];
/**
 * One key of a predicate at `path` inside an inline value of shape `k` (relative to `field`, which is `ELEMENT` inside
 * an `each`): an object's field by name, a list's elements quantified, a scalar by its kind's operators. `undefined`:
 * the key is no operator of this shape.
 */
const shapeOp: (
	field: string,
	shape: KindSpec,
	op: string,
	v: unknown,
	path: readonly string[],
	at: string,
	depth: number
) => Effect.Effect<Pred | undefined, StoreError> = Effect.fnUntraced(function* (
	field: string,
	shape: KindSpec,
	op: string,
	v: unknown,
	path: readonly string[],
	at: string,
	depth: number
) {
	if (depth > WHERE_MAX_DEPTH)
		return yield* invalid(`${at}: nested deeper than ${WHERE_MAX_DEPTH}`);
	const k = shaped(shape);
	const test = (t: PathTest): Pred => ({ t: 'path', field, path, pg: 'jsonb', test: t });
	if (op === 'contains') return test({ op: 'contains', arg: yield* jsonOf(v, at) });
	if (op === 'is_null') return test({ op: 'null', is: yield* boolean(v, at) });
	if (
		(op === 'eq' || op === 'ne') &&
		EffectArray.isArray(v) &&
		(k.many === true || ['object', 'record', 'json', 'union', 'custom'].includes(k.kind))
	)
		return test({ op, arg: yield* jsonOf(v, at) });
	// An object's declared fields (or a record's keys) keep their meaning even when named `not`, `and` or `eq`.
	if (k.many !== true && (k.kind === 'object' || k.kind === 'record')) {
		const sub = k.kind === 'object' ? (k.fields?.[op] ?? k.rest) : k.of;
		if (sub !== undefined) return yield* shapeWhere(field, sub, v, [...path, op], at, depth + 1);
	}
	// A discriminated union: filter on the discriminator (`k.by`) as an enum, or scope to an arm (`k.arms[op]`) guarded by `t: 'arm'`.
	if (k.many !== true && k.kind === 'union' && k.by !== undefined && k.arms !== undefined) {
		if (op === k.by)
			return yield* shapeWhere(
				field,
				{ kind: 'enum', values: Object.keys(k.arms) },
				v,
				[...path, k.by],
				at,
				depth + 1
			);
		const armFields = k.arms[op];
		if (armFields !== undefined) {
			const pred = yield* shapeWhere(
				field,
				{ kind: 'object', fields: armFields },
				v,
				path,
				at,
				depth + 1
			);
			return { t: 'arm', field, path: [...path, k.by], arm: op, pred } satisfies Pred;
		}
	}
	if (op === 'not')
		return { t: 'not', of: yield* shapeWhere(field, k, v, path, at, depth + 1) } satisfies Pred;
	if (op === 'and' || op === 'or')
		return {
			t: op,
			of: yield* Effect.forEach(yield* list(v, at), (part, index) =>
				shapeWhere(field, k, part, path, `${at}[${index}]`, depth + 1)
			)
		} satisfies Pred;
	if (k.many === true) {
		const { many: _many, optional: _optional, ...item } = k;
		if (op === 'some' || op === 'every' || op === 'none') {
			const pred = yield* shapeWhere(ELEMENT, item, v, [], at, depth + 1);
			return { t: 'each', field, path, q: op, pred } satisfies Pred;
		}
		return undefined;
	}
	if (k.kind === 'object' || k.kind === 'record' || k.kind === 'union') {
		return undefined;
	}
	if (!SCALAR_OPS.includes(op)) return undefined;
	// a scalar at the path: its kind's literal and operators, compared as its column type would be
	const leaf = field_info(path.at(-1) ?? field, k);
	const cast = leaf.pg === 'jsonb' ? 'jsonb' : leaf.pg;
	const scalar = (t: PathTest): Pred => ({ t: 'path', field, path, pg: cast, test: t });
	if (op === 'in') {
		const args = yield* Effect.forEach(yield* list(v, at), (x, i) =>
			literal(leaf, x, `${at}[${i}]`)
		);
		return scalar({ op: 'in', args, negated: false });
	}
	if (op === 'like') {
		if (leaf.pg !== 'text' || !pattern(v)) return yield* invalid(`${at}: takes a pattern string`);
		return scalar({ op: 'like', arg: v });
	}
	if (isCmp(op)) {
		if (op !== 'eq' && op !== 'ne' && !ORDERED.has(leaf.kind))
			return yield* invalid(`${at}: '${path.join('.')}' is not ordered`);
		return scalar({ op, arg: yield* literal(leaf, v, at) });
	}
	return undefined;
});
/** The scalar a path names inside an inline field (an object's fields, a record's values), or `undefined`. */
export function inline_leaf(f: FieldInfo, path: readonly string[]): FieldInfo | undefined {
	let k: KindSpec | undefined = f.shape;
	for (const step of path) {
		const at: KindSpec | undefined = k === undefined ? undefined : shaped(k);
		k =
			at?.kind === 'object'
				? (at.fields?.[step] ?? at.rest)
				: at?.kind === 'record'
					? at.of
					: at?.kind === 'union' && at.by === step && at.arms !== undefined
						? { kind: 'enum', values: Object.keys(at.arms) }
						: undefined;
	}
	if (
		k === undefined ||
		shaped(k).many === true ||
		['object', 'record', 'json', 'union', 'custom', 'file'].includes(shaped(k).kind)
	)
		return undefined;
	return field_info(path.join('.'), shaped(k));
}
/** A whole predicate at `path` inside an inline value: every key an operator of its shape. */
const shapeWhere = Effect.fnUntraced(function* (
	field: string,
	shape: KindSpec,
	ops: unknown,
	path: readonly string[],
	at: string,
	depth: number
) {
	const k = shaped(shape);
	const scalar = k.many !== true && !['object', 'record', 'json', 'union'].includes(k.kind);
	const preds = yield* Effect.forEach(
		yield* nonEmpty(
			scalar && !Predicate.isObject(ops) ? { eq: ops } : ops,
			at,
			'takes an operator object'
		),
		([op, v]) =>
			Effect.flatMap(shapeOp(field, k, op, v, path, `${at}.${op}`, depth), (p) =>
				p === undefined
					? invalid(`${at}.${op}: unknown operator '${op}' on '${[field, ...path].join('.')}'`)
					: Effect.succeed(p)
			)
	);
	return and(preds);
});
/** A json value as a literal compares it: anything JSON. */
const jsonOf = (v: unknown, at: string): Effect.Effect<Json, StoreError> =>
	isJson(v) ? Effect.succeed(v) : invalid(`${at}: takes JSON`);
const isJson = (v: unknown): v is Json =>
	v === null ||
	typeof v === 'string' ||
	typeof v === 'boolean' ||
	(typeof v === 'number' && Number.isFinite(v)) ||
	(EffectArray.isArray(v) && v.every(isJson)) ||
	(Predicate.isObject(v) && Object.values(v).every(isJson));
const fieldOps = Effect.fnUntraced(function* (
	info: ModelInfo,
	f: FieldInfo,
	ops: unknown,
	path: string,
	depth: number,
	readGrant = false
) {
	const es = yield* nonEmpty(shorthand(f, ops), path, `'${f.name}' takes an operator object`);
	return yield* Effect.forEach(es, ([op, v]) =>
		fieldOp(info, f, op, v, `${path}.${op}`, depth, readGrant)
	);
});

const AGG = ['sum', 'min', 'max', 'avg'] as const;
const isAgg = (q: string): q is (typeof AGG)[number] => AGG.some((a) => a === q);
/** Whether a related row's scalar field can feed a filter aggregate. */
export const can_aggregate_where = (kind: string, op: (typeof AGG)[number]): boolean =>
	admitAggregateWhere(kind, op);
const syncStatus = (v: unknown, at: string): Effect.Effect<SyncStatus, StoreError> => {
	const status = SYNC_STATUS.find((s) => s === v);
	return status === undefined
		? invalid(`${at}: takes one of ${SYNC_STATUS.join(', ')}`)
		: Effect.succeed(status);
};
/** The operators of `$sync.<sync>.status`: an enum's. */
const syncOps = Effect.fnUntraced(function* (sync: string, ops: unknown, path: string) {
	const field = field_info('status', { kind: 'enum', values: [...SYNC_STATUS] });
	const is = (status: readonly SyncStatus[]): Pred => ({ t: 'sync', sync, status });
	const not = (of: Pred): Pred => ({ t: 'not', of });
	const out: Pred[] = [];
	for (const [op, v] of yield* nonEmpty(
		shorthand(field, ops),
		path,
		"'status' takes an operator object"
	)) {
		const at = `${path}.${op}`;
		if (op === 'eq') out.push(is([yield* syncStatus(v, at)]));
		else if (op === 'ne') out.push(not(is([yield* syncStatus(v, at)])));
		else if (op === 'in')
			out.push(
				is(yield* Effect.forEach(yield* list(v, at), (x, i) => syncStatus(x, `${at}[${i}]`)))
			);
		else if (op === 'is_null')
			out.push((yield* boolean(v, at)) ? not(is(SYNC_STATUS)) : is(SYNC_STATUS));
		else return yield* invalid(`${at}: unknown operator '${op}' on 'status'`);
	}
	return out;
});
/**
 * Normalizes a `Where` literal over model `m`, strictly: the first fault is `invalid` with its path. `root`: the
 * predicate filters a read's root rows, whose write-sync state it may test (`$sync`).
 */
export const where: (
	cat: Catalog,
	m: string,
	w: unknown,
	depth?: number,
	path?: string,
	hops?: number,
	root?: boolean,
	readGrant?: boolean
) => Effect.Effect<Pred, StoreError> = Effect.fnUntraced(function* (
	cat: Catalog,
	m: string,
	w: unknown,
	depth = 0,
	path = 'where',
	hops = 0,
	root = false,
	readGrant = false
) {
	if (depth > WHERE_MAX_DEPTH)
		return yield* invalid(`${path}: nested deeper than ${WHERE_MAX_DEPTH}`);
	if (hops > 8) return yield* invalid(`${path}: crosses more than 8 relations`);
	if (!Predicate.isObject(w)) return yield* invalid(`${path}: a predicate is an object`);
	const info = yield* modelInfo(cat, m);
	const of: Pred[] = [];
	const sub = (x: unknown, p: string) =>
		Predicate.isObject(x) && Object.keys(x).length === 0
			? invalid(`${p}: an empty predicate (only a root or a quantifier body may be empty)`)
			: where(cat, m, x, depth + 1, p, hops, root, readGrant);
	for (const [key, v] of yield* entries(w, path)) {
		const at = `${path}.${key}`;
		if (key === 'and' || key === 'or')
			of.push({
				t: key,
				of: yield* Effect.forEach(yield* list(v, at), (x, i) => sub(x, `${at}[${i}]`))
			});
		else if (key === 'not') of.push({ t: 'not', of: yield* sub(v, at) });
		else if (key === '$search') {
			if (info.search.length === 0) return yield* invalid(`${at}: '${m}' declares no search.text`);
			if (typeof v !== 'string' || v.trim() === '' || v.length > SEARCH_MAX_TEXT)
				return yield* invalid(`${at}: takes 1–${SEARCH_MAX_TEXT} characters`);
			of.push({ t: 'search', text: v });
		} else if (key === '$similar') {
			if (info.semantic === undefined)
				return yield* invalid(`${at}: '${m}' declares no search.semantic`);
			const o = typeof v === 'string' ? { to: v } : v;
			const to = Predicate.isObject(o) ? o.to : undefined,
				top = Predicate.isObject(o) ? (o.top ?? SIMILAR_TOP) : undefined;
			if (
				!Predicate.isObject(o) ||
				Object.keys(o).some((k) => k !== 'to' && k !== 'top') ||
				typeof to !== 'string' ||
				to.trim() === '' ||
				to.length > SEARCH_MAX_TEXT ||
				typeof top !== 'number' ||
				!Number.isSafeInteger(top) ||
				top < 1 ||
				top > SIMILAR_MAX_TOP
			)
				return yield* invalid(`${at}: takes text or { to, top: 1–${SIMILAR_MAX_TOP} }`);
			of.push({ t: 'similar', to, top });
		} else if (key === '$sync') {
			if (!root)
				return yield* invalid(
					`${at}: filters a read's root rows only, never a policy, a layer or a relation`
				);
			const syncs = Object.keys(info.syncs);
			if (syncs.length === 0) return yield* invalid(`${at}: '${m}' declares no write sync`);
			for (const [sync, state] of yield* nonEmpty(v, at, 'takes { <write sync>: { status } }')) {
				const sa = `${at}.${sync}`;
				if (!syncs.includes(sync))
					return yield* invalid(
						`${sa}: '${m}' has no write sync '${sync}' (it has ${syncs.join(', ')})`
					);
				for (const [field, ops] of yield* nonEmpty(state, sa, 'takes { status }')) {
					if (field !== 'status') return yield* invalid(`${sa}.${field}: takes { status }`);
					of.push(...(yield* syncOps(sync, ops, `${sa}.status`)));
				}
			}
		} else if (info.many.has(key)) {
			const rel = info.many.get(key);
			if (rel === undefined) continue;
			for (const [q, x] of yield* nonEmpty(
				v,
				at,
				'takes some, none, every, count, sum, min, max or avg'
			)) {
				const qa = `${at}.${q}`;
				if (q === 'some' || q === 'none' || q === 'every')
					of.push({
						t: 'many',
						rel: key,
						target: rel.child,
						q,
						pred: yield* where(cat, rel.child, x, depth + 1, qa, hops + 1, false, readGrant)
					});
				else if (q === 'count')
					for (const [op, n] of yield* nonEmpty(x, qa, 'takes eq, ne, lt, lte, gt, gte')) {
						if (!isCmp(op) || typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)
							return yield* invalid(`${qa}.${op}: count takes eq…gte of an integer ≥ 0`);
						of.push({ t: 'count', rel: key, target: rel.child, op, n });
					}
				else if (isAgg(q)) {
					const es = yield* nonEmpty(x, qa, 'takes { of, eq…gte }');
					const name = Predicate.isObject(x) ? x.of : undefined;
					const g =
						typeof name === 'string' && !name.includes('.')
							? (yield* modelInfo(cat, rel.child)).fields.get(name)
							: undefined;
					if (g === undefined || g.many || !can_aggregate_where(g.kind, q))
						return yield* invalid(`${qa}.of: names a scalar child field supported by ${q}`);
					const cmps = es.filter(([k]) => k !== 'of');
					if (cmps.length === 0) return yield* invalid(`${qa}: compares with eq…gte`);
					for (const [op, lit] of cmps) {
						if (!isCmp(op)) return yield* invalid(`${qa}.${op}: unknown operator`);
						// sum and avg compare numeric literals
						const litKind: FieldInfo = q === 'avg' ? field_info(g.name, { kind: 'decimal' }) : g;
						of.push({
							t: 'agg',
							rel: key,
							target: rel.child,
							fn: q,
							of: g.name,
							op,
							arg: yield* literal(litKind, lit, `${qa}.${op}`)
						});
					}
				} else
					return yield* invalid(
						`${qa}: unknown quantifier '${q}' on '${key}' (some, none, every, count, sum, min, max, avg)`
					);
			}
		} else if (info.one.has(key)) {
			const rel = info.one.get(key);
			if (rel === undefined) continue;
			// `{ company_id: id }` is `eq`, as for a field (one target only: a polymorphic relation names its arm)
			const ops =
				rel.targets.length === 1 && !Predicate.isObject(v)
					? v === null
						? { is_null: true }
						: EffectArray.isArray(v)
							? { in: v }
							: { eq: v }
					: v;
			const es = yield* nonEmpty(ops, at, 'takes id operators or { is }');
			if (rel.targets.length > 1) {
				for (const [arm, x] of es) {
					if (!rel.targets.includes(arm))
						return yield* invalid(`${at}.${arm}: not an arm of '${key}'`);
					of.push(
						...(yield* refOps(cat, info, key, arm, x, depth, `${at}.${arm}`, hops, readGrant))
					);
				}
			} else of.push(...(yield* refOps(cat, info, key, null, ops, depth, at, hops, readGrant)));
		} else {
			const f = info.fields.get(key);
			if (key.startsWith('$'))
				return yield* invalid(`${at}: '${key}' is written '${key.slice(1)}', no $`);
			if (f === undefined || key.includes('.')) {
				const dot = key.indexOf('.');
				const ref = dot > 0 ? key.slice(0, dot) : '';
				const rest = dot > 0 ? key.slice(dot + 1) : '';
				if (dot > 0 && info.one.has(ref))
					return yield* invalid(
						`${at}: unknown field '${key}' on '${m}' (filter target fields with { ${ref}: { is: { ${rest}: ... } } } instead of dotted '${key}')`
					);
				return yield* invalid(
					`${at}: unknown field '${key}' on '${m}'${/\p{Cf}/u.test(key) ? ' (the name holds invisible characters)' : ''}; its fields: ${[...info.fields.keys()].join(', ')}`
				);
			}
			of.push(...(yield* fieldOps(info, f, v, at, depth, readGrant)));
		}
	}
	return of.length === 0 ? { t: 'const', value: true } : and(of);
});
const refOps = Effect.fnUntraced(function* (
	cat: Catalog,
	info: ModelInfo,
	rel: string,
	arm: string | null,
	v: unknown,
	depth: number,
	path: string,
	hops: number,
	readGrant: boolean
) {
	const target = arm ?? info.one.get(rel)?.targets[0] ?? '';
	if (Predicate.isObject(v) && 'is' in v) {
		if (Object.keys(v).length !== 1)
			return yield* invalid(`${path}: takes id operators or { is }, not both`);
		if (!Predicate.isObject(v.is) || Object.keys(v.is).length === 0)
			return yield* invalid(`${path}.is: an empty predicate (use is_null: false)`);
		const pred: Pred = {
			t: 'one',
			rel,
			target,
			pred: yield* where(cat, target, v.is, depth + 1, `${path}.is`, hops + 1, false, readGrant)
		};
		return [pred];
	}
	const f = info.fields.get(arm === null ? rel : `${rel}.${arm}`);
	if (f === undefined) return yield* invalid(`${path}: unknown relation '${rel}'`);
	return yield* fieldOps(info, f, v, path, depth);
});

/** A read's root `where` (`where`), which may also test each row's write-sync state (`$sync`). */
export const read_where = (cat: Catalog, m: string, w: unknown): Effect.Effect<Pred, StoreError> =>
	where(cat, m, w, 0, 'where', 0, true);

/** In the browser, for a view's saved filter: each top-level condition and sort key is kept or dropped alone. */
export const decode_view = /*#__PURE__*/ Effect.fnUntraced(function* (
	cat: Catalog,
	model: string,
	q: { where?: unknown; order_by?: unknown }
) {
	yield* exposure_of(cat, model);
	const dropped: { path: string; message: string }[] = [];
	const keep = Effect.fnUntraced(function* (
		path: string,
		check: Effect.Effect<unknown, StoreError>
	) {
		const checked = yield* Effect.result(check);
		if (Result.isFailure(checked)) dropped.push({ path, message: checked.failure.message });
		return Result.isSuccess(checked);
	});
	const kept: { [key: string]: Json } = {};
	if (Predicate.isObject(q.where)) {
		for (const [k, v] of Object.entries(q.where))
			if (yield* keep(`where.${k}`, read_where(cat, model, { [k]: v }))) {
				if (isJson(v)) kept[k] = v;
			}
	} else if (q.where !== undefined)
		dropped.push({ path: 'where', message: 'where: a predicate is an object' });
	const keys =
		q.order_by === undefined ? [] : EffectArray.isArray(q.order_by) ? q.order_by : [q.order_by];
	const sorts: Json[] = [];
	for (const [i, k] of keys.entries())
		if (isJson(k) && (yield* keep(`order_by[${i}]`, order([...sorts, k], cat, model))))
			sorts.push(k);
	const view: { where: Json; order_by?: Json; dropped: { path: string; message: string }[] } = {
		where: kept,
		...(sorts.length === 0 ? {} : { order_by: sorts }),
		dropped
	};
	return view;
});

export const page = (
	p: Obj,
	max: number = STORE_LIMITS.page.max
): Effect.Effect<PageIR, StoreError> => {
	if (p.all === true)
		return p.limit !== undefined || p.after !== undefined
			? invalid('`all` takes no limit or cursor')
			: Effect.succeed({ _tag: 'All' });
	const limit = p.limit;
	if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0 || limit > max)
		return invalid(`a read states { limit } (0–${max}) or { all: true }`);
	if (p.after !== undefined && typeof p.after !== 'string') return invalid('a cursor is a string');
	return Effect.succeed(
		p.after === undefined ? { _tag: 'Limit', limit } : { _tag: 'Limit', limit, after: p.after }
	);
};
/** The system columns a read orders by: the id and its times. */
export const SORTABLE_SYSTEM: ReadonlySet<string> = new Set(['id', 'created_at', 'updated_at']);
/** Kinds that cannot be used as a scalar sort key. */
export const UNSORTABLE: ReadonlySet<string> = new Set([
	...Object.entries(KIND)
		.filter(([, entry]) => !entry.traits.sortable)
		.map(([kind]) => kind),
	// Store's `ref` kind is a polymorphic reference; scalar refs lower to `id`.
	'ref'
]);
const ORDER_MAX_HOPS = 2;
/** A sort key's path and direction: `'f'`, `{ f: dir }`, or `{ rel: { f: dir } }` through at most two one-relations. */
const sortKey = Effect.fnUntraced(function* (x: unknown, i: number) {
	const steps: string[] = [];
	let dotted = false;
	let v: unknown = x;
	for (;;) {
		if (typeof v === 'string' && steps.length === 0 && !v.includes('.')) {
			const key: [string, unknown, boolean] = [v, 'asc', false];
			return key;
		}
		// nearest first: `{ location: { near: { lat, lng } } }`
		if (steps.length > 0 && Predicate.isObject(v) && Object.keys(v).length === 1 && point(v.near)) {
			const key: [string, unknown, boolean] = [steps.join('.'), { near: v.near }, dotted];
			return key;
		}
		const e = Predicate.isObject(v) ? Object.entries(v) : [];
		const [only] = e;
		if (e.length !== 1 || only === undefined)
			return yield* invalid(`order_by[${i}]: one { field: 'asc' | 'desc' } per key`);
		// `{ 'address.city': 'asc' }` is the path `address.city`, as `{ address: { city: 'asc' } }` is
		dotted ||= only[0].includes('.');
		steps.push(...only[0].split('.'));
		v = only[1];
		if (!Predicate.isObject(v)) {
			const key: [string, unknown, boolean] = [steps.join('.'), v, dotted];
			return key;
		}
		if (steps.length > ORDER_MAX_HOPS)
			return yield* invalid(`order_by[${i}]: a sort crosses at most ${ORDER_MAX_HOPS} relations`);
	}
});
/**
 * `OrderBy` literals: at most 4 keys, one field each, no field twice, each sortable on its model; a related key
 * (`{ account: { name: 'asc' } }`) is the path `account.name` in the IR. Readability of each hop is the compiler's.
 */
export const order = Effect.fnUntraced(function* (o: unknown, cat?: Catalog, m?: string) {
	if (o === undefined) {
		const none: Order = [];
		return none;
	}
	const items = EffectArray.isArray(o) ? o : [o];
	if (items.length > ORDER_MAX_KEYS)
		return yield* invalid(`order_by: at most ${ORDER_MAX_KEYS} keys`);
	const seen = new Set<string>();
	const out: Order[number][] = [];
	for (const [i, x] of items.entries()) {
		const [field, key, dotted] = yield* sortKey(x, i);
		const near = Predicate.isObject(key) && point(key.near) ? key.near : undefined;
		const dir = near === undefined ? key : 'asc';
		if (dir !== 'asc' && dir !== 'desc')
			return yield* invalid(`order_by[${i}]: '${field}' is asc or desc`);
		if (seen.has(field)) return yield* invalid(`order_by[${i}]: '${field}' twice`);
		seen.add(field);
		const head = field.split('.')[0] ?? field;
		const inline =
			cat === undefined || m === undefined
				? undefined
				: (yield* modelInfo(cat, m)).fields.get(head);
		if (dotted && cat !== undefined && m !== undefined && inline?.shape === undefined)
			return yield* invalid(
				`order_by[${i}]: one { field: 'asc' | 'desc' } per key; a related key nests its relations`
			);
		if (inline?.shape !== undefined && field.includes('.')) {
			// a scalar path inside an inline value sorts by its text cast to its kind
			const leaf = inline_leaf(inline, field.split('.').slice(1));
			if (
				leaf === undefined ||
				leaf.kind === 'period' ||
				UNSORTABLE.has(leaf.kind) ||
				near !== undefined
			)
				return yield* invalid(`order_by[${i}]: '${field}' is no scalar path`);
		} else if (cat !== undefined && m !== undefined) {
			const steps = field.split('.');
			let info = yield* modelInfo(cat, m);
			for (const s of steps.slice(0, -1)) {
				const rel = info.one.get(s);
				const [target] = rel?.targets ?? [];
				if (rel === undefined || rel.targets.length > 1 || target === undefined)
					return yield* invalid(`order_by[${i}]: '${s}' is not a one-relation of '${info.name}'`);
				info = yield* modelInfo(cat, target);
			}
			const last = steps.at(-1) ?? field;
			const f = last.includes('.') ? undefined : info.fields.get(last);
			if (
				near !== undefined
					? f?.kind !== 'point'
					: f === undefined ||
						f.many === true ||
						UNSORTABLE.has(f.kind) ||
						(SYSTEM_COLUMN_SET.has(last) &&
							!SORTABLE_SYSTEM.has(last) &&
							!(steps.length === 1 && info.key.includes(last)))
			)
				return yield* invalid(
					`order_by[${i}]: '${field}' is not ${near === undefined ? 'sortable' : 'a point'}`
				);
		}
		out.push(near === undefined ? { field, dir } : { field, dir, near });
	}
	const decoded: Order = out;
	return decoded;
});
export const select: (
	cat: Catalog,
	m: string,
	s: unknown,
	depth?: number
) => Effect.Effect<SelectIR, StoreError> = Effect.fnUntraced(function* (
	cat: Catalog,
	m: string,
	s: unknown,
	depth = 0
) {
	if (s === undefined) {
		const all: SelectIR = { fields: null, relations: {} };
		return all;
	}
	if (!Predicate.isObject(s)) return yield* invalid('select is an object');
	if (depth > 8) return yield* invalid('a select is nested deeper than 8 relations');
	const info = yield* modelInfo(cat, m);
	const fields: string[] = [];
	const relations: { [rel: string]: RelSelectIR } = {};
	for (const [key, v] of Object.entries(s)) {
		const one = info.one.get(key),
			many = info.many.get(key);
		if (v === true && info.fields.has(key) && !key.includes('.')) fields.push(key);
		else if (Predicate.isObject(v) && one !== undefined) {
			const [target] = one.targets;
			if (target === undefined) return yield* invalid(`'${key}' points at no table`);
			const targetArms = Object.keys(v).filter((name) => name !== 'select' && name !== 'with');
			if (
				targetArms.length > 0 &&
				(one.targets.length === 1 || v.select !== undefined || v.with !== undefined)
			)
				return yield* invalid(
					`'${key}' takes either a common projection or per-target projections`
				);
			for (const name of targetArms)
				if (!one.targets.includes(name)) return yield* invalid(`'${key}' has no target '${name}'`);
			const targetSelects: { [name: string]: SelectIR } = {};
			for (const name of one.targets) {
				const arm = targetArms.length === 0 ? v : v[name];
				if (arm !== undefined && arm !== true && !Predicate.isObject(arm))
					return yield* invalid(`'${key}.${name}' takes a projection`);
				if (
					Predicate.isObject(arm) &&
					Object.keys(arm).some((field) => field !== 'select' && field !== 'with')
				)
					return yield* invalid(`'${key}.${name}' takes only select and with`);
				const projected = Predicate.isObject(arm) ? selection(arm.select, arm.with) : undefined;
				targetSelects[name] = yield* select(cat, name, projected, depth + 1);
			}
			relations[key] =
				one.targets.length > 1
					? {
							target,
							targets: one.targets,
							targetSelects,
							many: false,
							select: targetSelects[target] ?? { fields: null, relations: {} }
						}
					: {
							target,
							many: false,
							select: targetSelects[target] ?? { fields: null, relations: {} }
						};
		} else if (Predicate.isObject(v) && many !== undefined) {
			const { select: sub, where: w, order_by, ...paged } = v;
			relations[key] = {
				target: many.child,
				many: true,
				select: yield* select(cat, many.child, sub ?? {}, depth + 1),
				page: yield* page(paged),
				...(w === undefined ? {} : { where: yield* where(cat, many.child, w) }),
				...(order_by === undefined ? {} : { order: yield* order(order_by, cat, many.child) })
			};
		} else return yield* invalid(`cannot select '${key}' of '${m}'`);
	}
	// `select: {}` is the default projection, as its type (`Row<C>`) says
	const decoded: SelectIR =
		fields.length === 0 && Object.values(s).every((value) => value !== true)
			? { fields: null, relations }
			: { fields, relations };
	return decoded;
});

/**
 * A literal's projection: `select`'s fields (and, Fuselage's form, relations nested in it), and each relation `with` names
 * — `true` for its default projection, or its arm `{ select?, with?, where?, order_by?, limit | all }`.
 */
const selection = (s: unknown, w: unknown): unknown => {
	if (w === undefined) return s;
	if (s !== undefined && (!Predicate.isObject(s) || EffectArray.isArray(s))) return s;
	if (!Predicate.isObject(w) || EffectArray.isArray(w)) return w;
	const arms = Predicate.isObject(w)
		? Object.fromEntries(
				Object.entries(w).map(([rel, arm]) => {
					if (arm === true) return [rel, { select: {} }];
					if (!Predicate.isObject(arm)) return [rel, arm];
					const { select: sel, with: nested, ...rest } = arm;
					// Target names remain at this level; `select` decodes each target against its own table.
					if (
						sel === undefined &&
						nested === undefined &&
						Object.keys(rest).some((key) => !['where', 'order_by', 'limit', 'all'].includes(key))
					)
						return [rel, rest];
					return [rel, { ...rest, select: selection(sel ?? {}, nested) }];
				})
			)
		: w;
	return { ...(Predicate.isObject(s) ? s : {}), ...(Predicate.isObject(arms) ? arms : {}) };
};

/** `read(model, { where?, select?, with?, order_by?, search? } & Paged)`. */
export const read = Effect.fn('Store.decode.read')(function* (cat: Catalog, model: string, q: Obj) {
	const { where: w, select: sel, with: rels, order_by, search, first_per, ...paged } = q;
	const s = selection(sel, rels);
	yield* exposure_of(cat, model);
	if (search !== undefined && typeof search !== 'string')
		return yield* invalid('search is a string');
	let groups: readonly string[] | undefined;
	if (first_per !== undefined) {
		if (
			!EffectArray.isArray(first_per) ||
			first_per.length === 0 ||
			first_per.some((field) => typeof field !== 'string' || field.includes('.'))
		)
			return yield* invalid('first_per names one or more sortable columns on this table');
		groups = (yield* order(first_per, cat, model)).map(({ field }) => field);
		if (search !== undefined)
			return yield* invalid('first_per cannot be combined with search ranking');
	}
	const ir: ReadIR = {
		kind: 'read',
		model,
		select: yield* select(cat, model, s),
		page: yield* page(paged),
		...(w === undefined ? {} : { where: yield* read_where(cat, model, w) }),
		...(order_by === undefined ? {} : { order: yield* order(order_by, cat, model) }),
		...(search === undefined || search === '' ? {} : { search }),
		...(groups === undefined ? {} : { first_per: groups })
	};
	return ir;
});
export const get = Effect.fn('Store.decode.get')(function* (
	cat: Catalog,
	model: string,
	id: string,
	q: Obj = {}
) {
	yield* exposure_of(cat, model);
	const ir: ReadIR = {
		kind: 'get',
		model,
		id,
		select: yield* select(cat, model, selection(q.select, q.with))
	};
	return ir;
});
const UNITS = ['day', 'week', 'month', 'quarter', 'year'] as const;
const isUnit = (unit: unknown): unit is NonNullable<Bucket['unit']> =>
	typeof unit === 'string' && UNITS.some((value) => value === unit);
const names = (v: unknown): Effect.Effect<readonly string[] | undefined, StoreError> =>
	v === undefined
		? Effect.succeed(undefined)
		: EffectArray.isArray(v) && v.every((x) => typeof x === 'string')
			? Effect.succeed(v)
			: invalid("sum, avg, min, max take field lists, e.g. sum: ['amount']");
/** `aggregate(model, { by?, count?, sum?, avg?, min?, max?, where? } & Paged?)`; `by` needs a page. */
export const aggregate = Effect.fn('Store.decode.aggregate')(function* (
	cat: Catalog,
	model: string,
	q: Obj
) {
	const { where: w, by, count, sum, avg, min, max, ...paged } = q;
	yield* exposure_of(cat, model);
	const buckets = yield* Effect.forEach(
		by === undefined ? [] : EffectArray.isArray(by) ? by : [by],
		(b): Effect.Effect<Bucket, StoreError> => {
			if (typeof b === 'string') return Effect.succeed({ field: b });
			const [unit, field] = Predicate.isObject(b) ? (Object.entries(b)[0] ?? []) : [];
			return isUnit(unit) && typeof field === 'string'
				? Effect.succeed({ field, unit })
				: invalid(`a bucket is a field or { <${UNITS.join('|')}>: field }`);
		}
	);
	if (by !== undefined && buckets.length === 0)
		return yield* invalid('by names at least one bucket');
	const stray = Object.keys(paged).find((k) => !['limit', 'after', 'all'].includes(k));
	if (stray !== undefined || (buckets.length > 0 && Object.keys(paged).length === 0))
		return yield* invalid(
			`${stray === undefined ? 'an aggregate with `by` states { limit } or { all: true }' : `aggregate takes no '${stray}'`}: { by?, count?: true, sum?|avg?|min?|max?: [field], where?, limit | all: true }, e.g. { by: ['status'], count: true, sum: ['amount'], all: true }; each bucket is { key: { <by> }, count, sum: { <field> } }`
		);
	const [s, a, lo, hi] = [
		yield* names(sum),
		yield* names(avg),
		yield* names(min),
		yield* names(max)
	];
	const ir: ReadIR = {
		kind: 'aggregate',
		model,
		by: buckets,
		// a grouped aggregate always counts its buckets' rows
		...(count === true || buckets.length > 0 ? { count: true } : {}),
		...(s === undefined ? {} : { sum: s }),
		...(a === undefined ? {} : { avg: a }),
		...(lo === undefined ? {} : { min: lo }),
		...(hi === undefined ? {} : { max: hi }),
		...(w === undefined ? {} : { where: yield* read_where(cat, model, w) }),
		...(buckets.length > 0 ? { page: yield* page(paged) } : {})
	};
	return ir;
});
/** `similar(model, { to, where?, select?, limit })` over `search.semantic`: `to` is text or `{ record: { id } }`. */
export const semantic = Effect.fn('Store.decode.semantic')(function* (
	cat: Catalog,
	model: string,
	q: Obj
) {
	const c = yield* exposure_of(cat, model);
	if (c.model.semantic === undefined)
		return yield* invalid(`'${model}' declares no search.semantic`);
	const { to, where: w, select: s, ...paged } = q;
	const record = Predicate.isObject(to) && Predicate.isObject(to.record) ? to.record : undefined;
	const id = record?.id;
	let input: Json;
	if (typeof to === 'string' && to.trim() !== '') input = to;
	else if (typeof id === 'string') input = { record: { id } };
	else return yield* invalid('similar takes { to: text | { record: { id } } }');
	const p = yield* page(paged);
	if (p._tag !== 'Limit' || p.after !== undefined) return yield* invalid('similar takes { limit }');
	const ir: ReadIR = {
		kind: 'similar',
		model,
		index: SEMANTIC,
		input,
		limit: p.limit,
		...(w === undefined ? {} : { where: yield* read_where(cat, model, w) }),
		...(s === undefined ? {} : { select: yield* select(cat, model, s) })
	};
	return ir;
});
/** `similar(model, '<index>', input, { where?, select?, limit })` over one `search.indexes` entry. */
export const similar = Effect.fn('Store.decode.similar')(function* (
	cat: Catalog,
	model: string,
	index: string,
	input: Json,
	q: Obj
) {
	const c = yield* exposure_of(cat, model);
	if (!Object.hasOwn(c.model.indexes, index))
		return yield* invalid(`'${model}' declares no search index '${index}'`);
	const p = yield* page(q);
	if (p._tag !== 'Limit' || p.after !== undefined) return yield* invalid('similar takes { limit }');
	const ir: ReadIR = {
		kind: 'similar',
		model,
		index,
		input,
		limit: p.limit,
		...(q.where === undefined ? {} : { where: yield* read_where(cat, model, q.where) }),
		...(q.select === undefined ? {} : { select: yield* select(cat, model, q.select) })
	};
	return ir;
});
