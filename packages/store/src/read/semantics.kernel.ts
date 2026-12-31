// The meaning of a condition on one stored row, decided in memory: what the SQL the read compiler prints for the same
// predicate (`sql.ts` `pred`) answers. PostgreSQL keeps a row when its WHERE is true, so SQL's unknown counts as false: a
// null never matches, `ne` and negated membership are "distinct from", and `not` negates the collapsed value
// (`NOT COALESCE(…, false)`). What only the database can tell is `undefined`. Given the rows memory holds (`World`),
// the same test crosses relationships under the reader's scope at each level, and `answer` is a whole read: its rows in
// their order, past a cursor, to a limit. (`semantics.verify.tla.ts`, `semantics.read.verify.tla.ts`.)
import type { Arg, Cmp, Pred, Var } from '../ir.ts';
import type { Json } from '../values-pure.ts';
import { resolveScopeArms } from './predicate.kernel.ts';

/** A stored row: its physical columns. */
export type StoredRow = { readonly [column: string]: Json };
/** What a row test reads of a field's catalog entry. */
export type JudgedField = {
	readonly name: string;
	readonly column: string;
	readonly pg: string;
	readonly email?: boolean;
	readonly arms?: readonly string[];
	readonly period_of?: 'date' | 'instant';
};
/** What a row test reads of the catalog's models. */
export type JudgedModels = ReadonlyMap<
	string,
	{ readonly key: readonly string[]; readonly fields: ReadonlyMap<string, JudgedField> }
>;
/** How stored cells read and order: the engine's own (`db/stored.ts`), or a spec's plain values. */
export type Stored = {
	/** A logical field read from its physical cells. */
	readonly field: (field: JudgedField, row: StoredRow) => Json | undefined;
	/** The order of two values of one column type; undefined where memory cannot order them. */
	readonly order: (field: { readonly pg: string }, left: Json, right: Json) => number | undefined;
	/** A period's stored bounds, the upper one exclusive and `''` where it is open. */
	readonly range: (
		field: { readonly pg: string },
		value: Json
	) => { readonly from: string; readonly to: string } | undefined;
	/** An instant as a number that orders. */
	readonly instant: (value: Json | undefined) => bigint | undefined;
	readonly equal: (left: Json, right: Json) => boolean;
};
/**
 * The rows memory holds and how a reader's levels lie over them, as the compiler resolves them (`sql.ts` `level`,
 * `Scope.rows`). A level is named by its path: a root `'orders'`, a layer `'orders.lines'`.
 */
export type World = {
	readonly rows: (model: string) => readonly StoredRow[];
	/** The level a hop from the level `at` through `rel` into `target` reads, and whether `other` there is a row `row` links to. */
	readonly hop: (
		at: string,
		rel: string,
		target: string
	) => {
		readonly at: string;
		readonly linked: (row: StoredRow, other: StoredRow) => boolean;
	};
	/** The reader's row filter at a level, its arms OR-ed: `undefined` keeps every row, `[]` none. */
	readonly scope: (at: string) => readonly Pred[] | undefined;
};
/** One invocation's row test: the catalog, the stored values, the caller's variables and the instant it runs at. */
export type JudgeEnv = {
	readonly models: JudgedModels;
	readonly stored: Stored;
	/** A requestor variable's value. */
	readonly operand: (variable: Var) => Json;
	readonly now: string;
	/** The failure a predicate or a stored value that cannot be read throws. */
	readonly invalid: (message: string) => Error;
	/** The related rows memory holds; without them a relationship is the database's to decide. */
	readonly world?: World;
};
/**
 * A read of one level: its filter, its sort keys (the key's columns follow them), and its page. A layer's read names
 * the level it reads at (`at`, the root's own when absent) and the rows it reads among (those its parent links to).
 */
export type Asked = {
	readonly model: string;
	readonly at?: string;
	readonly among?: readonly StoredRow[];
	readonly where?: Pred;
	readonly order: readonly { readonly field: string; readonly dir: 'asc' | 'desc' }[];
	readonly limit?: number;
	/** The sort keys' values, then the key's, of the row the page starts after. */
	readonly after?: readonly Json[];
};
/**
 * How far memory decides a predicate. `database`: a part of it only a read decides, so `judge` may answer undefined.
 * `memory`: `judge` answers every row, but nothing holds a part of it equal to PostgreSQL (text orders by the database's
 * collation, a distance by its arithmetic, a period by its stored bounds, a dotted field through a reference).
 * `exact`: `judge` answers every row as PostgreSQL does.
 */
export type Standing = 'exact' | 'memory' | 'database';

const isObject = (value: Json | undefined): value is { readonly [key: string]: Json } =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
const isList = (value: Json | undefined): value is readonly Json[] => Array.isArray(value);
const listed = (args: Extract<Pred, { t: 'in' }>['args']): args is readonly Json[] =>
	Array.isArray(args);

/** Linear-time case-insensitive SQL ILIKE matcher with `\` escapes (no backtracking ReDoS). */
export function matchLike(pattern: string, input: string): boolean {
	const pat = pattern.toLowerCase();
	const str = input.toLowerCase();
	// Tokenize pattern into literal characters, single-char `_` (-1), and multi-char `%` (-2).
	const tokens: number[] = [];
	for (let i = 0; i < pat.length; i++) {
		const ch = pat.charCodeAt(i);
		if (ch === 92 /* \ */ && i + 1 < pat.length) tokens.push(pat.charCodeAt(++i));
		else if (ch === 37 /* % */) {
			if (tokens[tokens.length - 1] !== -2) tokens.push(-2);
		} else if (ch === 95 /* _ */) tokens.push(-1);
		else tokens.push(ch);
	}
	let si = 0;
	let pi = 0;
	let starPi = -1;
	let starSi = 0;
	while (si < str.length) {
		const tok = pi < tokens.length ? tokens[pi] : undefined;
		if (tok === -2) {
			starPi = pi++;
			starSi = si;
		} else if (tok === -1 || tok === str.charCodeAt(si)) {
			pi++;
			si++;
		} else if (starPi !== -1) {
			pi = starPi + 1;
			si = ++starSi;
		} else {
			return false;
		}
	}
	while (pi < tokens.length && tokens[pi] === -2) pi++;
	return pi === tokens.length;
}
/** jsonb `@>`: objects by key, arrays by any element, scalars by equality; a top-level array holds a bare scalar. */
export function contains(a: Json | undefined, b: Json, top = false): boolean {
	if (a === null || a === undefined) return !top && a === null && b === null;
	if (isList(a)) {
		if (!isList(b))
			return top && (b === null || typeof b !== 'object') && a.some((value) => value === b);
		return b.every((x) => a.some((y) => contains(y, x)));
	}
	if (typeof a === 'object')
		return (
			isObject(b) && Object.entries(b).every(([k, x]) => Object.hasOwn(a, k) && contains(a[k], x))
		);
	return a === b;
}
const R = 6_371_008.8;
function haversine(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
	const rad = Math.PI / 180;
	const h =
		Math.sin(((a.lat - b.lat) * rad) / 2) ** 2 +
		Math.cos(b.lat * rad) * Math.cos(a.lat * rad) * Math.sin(((a.lng - b.lng) * rad) / 2) ** 2;
	return R * 2 * Math.asin(Math.sqrt(h));
}

function read(env: JudgeEnv, model: string, row: StoredRow, name: string): Json {
	const dot = name.indexOf('.');
	const head = dot < 0 ? name : name.slice(0, dot),
		descriptor = env.models.get(model)?.fields.get(head);
	const value =
		descriptor === undefined
			? row[head]
			: ['timestamptz', 'daterange', 'tstzrange'].includes(descriptor.pg)
				? row[descriptor.column]
				: env.stored.field(descriptor, row);
	if (dot < 0) return value ?? null;
	return isObject(value) && value['model'] === name.slice(dot + 1) ? (value['id'] ?? null) : null;
}
function info(env: JudgeEnv, c: string, name: string): JudgedField {
	const f = env.models.get(c)?.fields.get(name);
	if (f !== undefined) return f;
	const dot = name.indexOf('.'),
		head = name.slice(0, dot),
		arm = name.slice(dot + 1);
	const reference = env.models.get(c)?.fields.get(head),
		target = env.models.get(arm);
	const key = target?.key[0],
		scalar = key === undefined ? undefined : target?.fields.get(key);
	if (dot > 0 && reference?.arms?.includes(arm) === true && scalar !== undefined)
		return { ...scalar, name, column: `${reference.column}__${arm}` };
	const fields = [...(env.models.get(c)?.fields.keys() ?? [])];
	const hint =
		fields.length === 0
			? ''
			: ` (fields: ${fields.slice(0, 30).join(', ')}${fields.length > 30 ? `, … +${fields.length - 30}` : ''})`;
	throw env.invalid(`unknown field '${name}' on '${c}'${hint}`);
}
/** A value position that names no field of the row. */
function fixed(env: JudgeEnv, arg: Arg): Json {
	switch (arg._tag) {
		case 'Lit':
			return arg.value;
		case 'Var':
			return env.operand(arg);
		case 'Field':
			throw env.invalid('a field operand has no value of its own');
	}
}
const cmp = (
	env: JudgeEnv,
	field: Pick<JudgedField, 'pg' | 'email'>,
	op: Cmp,
	left: Json,
	right: Json
): boolean => {
	if (left === null || right === null) return op === 'ne' && left !== right;
	if ((op === 'eq' || op === 'ne') && (field.pg === 'jsonb' || field.pg.endsWith('[]')))
		return env.stored.equal(left, right) === (op === 'eq');
	const fold = (value: Json): Json =>
		field.email === true && typeof value === 'string' ? value.toLowerCase() : value;
	const order = env.stored.order(field, fold(left), fold(right));
	if (order === undefined) throw env.invalid(`cannot compare a ${field.pg} value in memory`);
	return op === 'eq'
		? order === 0
		: op === 'ne'
			? order !== 0
			: op === 'lt'
				? order < 0
				: op === 'lte'
					? order <= 0
					: op === 'gt'
						? order > 0
						: order >= 0;
};

type Range = { lo: bigint | string; hi: bigint | string | null };
function range(env: JudgeEnv, f: JudgedField, v: Json): Range | null {
	if (v === null || v === 'empty') return null;
	const period = env.stored.range(f, v);
	if (period === undefined) throw env.invalid('a period needs valid stored bounds');
	if (f.period_of === 'date') return { lo: period.from, hi: period.to === '' ? null : period.to };
	const lo = env.stored.instant(period.from),
		hi = period.to === '' ? null : env.stored.instant(period.to);
	if (lo === undefined || hi === undefined)
		throw env.invalid('an instant period needs valid instant bounds');
	return { lo, hi };
}
const below = (x: bigint | string, hi: bigint | string | null) => hi === null || x < hi;

/** Three-valued `and` (`all` true) or `or` of verdicts read one at a time: the first that settles it ends the reading. */
function every3<A>(
	of: readonly A[],
	all: boolean,
	verdict: (one: A) => boolean | undefined
): boolean | undefined {
	// the value that settles it whatever the other parts are: a false part of `and`, a true part of `or`
	let out: boolean | undefined = all;
	for (const one of of) {
		const v = verdict(one);
		if (v === !all) return !all;
		if (v === undefined) out = undefined;
	}
	return out;
}
const not3 = (verdict: boolean | undefined) => (verdict === undefined ? undefined : !verdict);
/** Whether the reader reads `row` at the level `at`: any of its arms there, each compiled raw (no scope inside it). */
function scoped(env: JudgeEnv, world: World, at: string, c: string, row: StoredRow) {
	const scope = resolveScopeArms('scoped', world.scope(at));
	return scope.kind === 'unscoped'
		? true
		: scope.kind === 'deny'
			? false
			: test(env, at, c, scope.pred, row, true);
}

/** Whether `row` of `model` satisfies `p`; undefined where only the database can tell and the answer turns on it. */
export function judge(env: JudgeEnv, c: string, p: Pred, row: StoredRow): boolean | undefined {
	return test(env, c, c, p, row, false);
}
/** `judge` of a row read at the level `at`; `raw` inside a reader's own arm, whose hops no scope narrows. */
function test(
	env: JudgeEnv,
	at: string,
	c: string,
	p: Pred,
	row: StoredRow,
	raw: boolean
): boolean | undefined {
	switch (p.t) {
		case 'const':
			return p.value;
		case 'and':
		case 'or':
			return every3(p.of, p.t === 'and', (part) => test(env, at, c, part, row, raw));
		case 'not':
			return not3(test(env, at, c, p.of, row, raw));
		case 'null':
			return (read(env, c, row, p.field) === null) === p.is;
		case 'cmp': {
			const f = info(env, c, p.field);
			const comparison =
				p.arg._tag === 'Field' && ['float4', 'float8'].includes(info(env, c, p.arg.field).pg)
					? { ...f, pg: 'float8' }
					: f;
			const rhs = p.arg._tag === 'Field' ? read(env, c, row, p.arg.field) : fixed(env, p.arg);
			return cmp(env, comparison, p.op, read(env, c, row, p.field), rhs);
		}
		case 'like': {
			const v = read(env, c, row, p.field);
			return typeof v === 'string' && matchLike(p.pattern, v);
		}
		case 'text': {
			const value = read(env, c, row, p.field);
			const normalize = (value: string) =>
				p.mode === 'folded' ? value.toLowerCase() : value.replace(/[^0-9]/g, '');
			return typeof value === 'string' && normalize(value) === normalize(p.value);
		}
		case 'age': {
			const value = env.stored.instant(read(env, c, row, p.field)),
				now = env.stored.instant(env.now);
			if (now === undefined) throw env.invalid('an age predicate needs a valid invocation instant');
			return value !== undefined && value < now - BigInt(p.seconds) * 1_000_000_000n;
		}
		case 'in': {
			if (!listed(p.args) && p.args._tag === 'Member') return undefined;
			const f = info(env, c, p.field);
			const a = read(env, c, row, p.field);
			const list = listed(p.args) ? p.args : fixed(env, p.args);
			const found =
				a !== null &&
				(isList(list) ? list : list === null ? [] : [list]).some((x) => cmp(env, f, 'eq', a, x));
			return p.negated ? !found : found;
		}
		case 'has': {
			const arr = read(env, c, row, p.field);
			if (arr !== null && !isList(arr)) throw env.invalid('a list predicate needs an array');
			return arr !== null && arr.includes(p.arg);
		}
		case 'period': {
			const f = info(env, c, p.field);
			const r = range(env, f, read(env, c, row, p.field));
			if (r === null) return false;
			if (p.op === 'contains') {
				const arg = p.arg._tag === 'Field' ? read(env, c, row, p.arg.field) : fixed(env, p.arg);
				if (arg === null) return false;
				const x = f.period_of === 'date' ? arg : env.stored.instant(arg);
				if (typeof x !== 'string' && typeof x !== 'bigint')
					throw env.invalid('a period compares with a date or instant');
				return r.lo <= x && below(x, r.hi);
			}
			const [lo, hi] = f.period_of === 'date' ? ['from', 'to'] : ['start', 'end'];
			const o = range(env, f, { [lo]: fixed(env, p.lo), [hi]: fixed(env, p.hi) });
			if (o === null || (o.hi !== null && (f.period_of === 'date' ? o.lo >= o.hi : o.lo > o.hi)))
				return false;
			if (p.op === 'overlaps')
				return below(r.lo, o.hi) && below(o.lo, r.hi) && r.lo !== r.hi && o.lo !== o.hi;
			// a bound in the span: the first day (start) from its start, the last day (end) up to its end; none unbounded
			if (p.op === 'starts_within') return o.lo <= r.lo && below(r.lo, o.hi);
			if (p.op === 'ends_within')
				return r.hi !== null && o.lo < r.hi && (o.hi === null || r.hi <= o.hi);
			return o.lo <= r.lo && (o.hi === null || (r.hi !== null && r.hi <= o.hi));
		}
		case 'bound': {
			const f = info(env, c, p.field),
				r = range(env, f, read(env, c, row, p.field));
			const at = r === null ? null : r[p.end];
			if (p.test.op === 'null') return (at === null) === p.test.is;
			// (the period of that one day or instant: its last day's exclusive bound beside the row's)
			const [lo, hi] = p.of === 'date' ? ['from', 'to'] : ['start', 'end'];
			const o = range(env, f, { [lo]: p.test.arg, [hi]: p.test.arg })?.[p.end] ?? null;
			if (at === null || o === null) return p.test.op === 'ne' && at !== o;
			switch (p.test.op) {
				case 'eq':
					return at === o;
				case 'ne':
					return at !== o;
				case 'lt':
					return at < o;
				case 'lte':
					return at <= o;
				case 'gt':
					return at > o;
				case 'gte':
					return at >= o;
			}
			return false;
		}
		case 'geo': {
			const value = read(env, c, row, p.field);
			if (value === null) return false;
			if (!isObject(value) || typeof value['lat'] !== 'number' || typeof value['lng'] !== 'number')
				throw env.invalid('a geo predicate needs a point');
			const v = { lat: value['lat'], lng: value['lng'] };
			if (p.near !== undefined) return haversine(v, p.near[0]) <= p.near[1];
			const s = p.within;
			if (s === undefined) throw env.invalid('a geo predicate needs near or within');
			if ('bbox' in s) {
				const [a, b] = s.bbox;
				return (
					v.lat >= Math.min(a.lat, b.lat) &&
					v.lat <= Math.max(a.lat, b.lat) &&
					v.lng >= Math.min(a.lng, b.lng) &&
					v.lng <= Math.max(a.lng, b.lng)
				);
			}
			let inside = false;
			const poly = s.polygon;
			let pj = poly.at(-1);
			if (pj === undefined) throw env.invalid('a polygon needs vertices');
			for (const pi of poly) {
				if (
					pi.lat > v.lat !== pj.lat > v.lat &&
					v.lng < ((pj.lng - pi.lng) * (v.lat - pi.lat)) / (pj.lat - pi.lat) + pi.lng
				)
					inside = !inside;
				pj = pi;
			}
			return inside;
		}
		case 'json':
			return contains(read(env, c, row, p.field), p.contains, true);
		// A hop holds of the related rows the reader reads: those the relationship links, under its scope at their level.
		// `EXISTS (… WHERE link AND scope AND pred)`; `none` its negation; `every` no row failing (`NOT COALESCE(pred, false)`).
		case 'one':
		case 'many':
		case 'count': {
			const world = env.world;
			if (world === undefined) return undefined;
			const hop = world.hop(at, p.rel, p.target);
			const reached = world.rows(p.target).filter((other) => hop.linked(row, other));
			const read = (other: StoredRow) => raw || scoped(env, world, hop.at, p.target, other);
			if (p.t === 'count') {
				let n = 0;
				for (const other of reached) {
					const kept = read(other);
					if (kept === undefined) return undefined;
					if (kept) n++;
				}
				const order = n < p.n ? -1 : n > p.n ? 1 : 0;
				return p.op === 'eq'
					? order === 0
					: p.op === 'ne'
						? order !== 0
						: p.op === 'lt'
							? order < 0
							: p.op === 'lte'
								? order <= 0
								: p.op === 'gt'
									? order > 0
									: order >= 0;
			}
			const holds = (other: StoredRow) => test(env, hop.at, p.target, p.pred, other, raw);
			if (p.t === 'many' && p.q === 'every')
				return every3(reached, true, (other) =>
					every3([() => not3(read(other)), () => holds(other)], false, (part) => part())
				);
			const some = every3(reached, false, (other) =>
				every3([read, holds], true, (part) => part(other))
			);
			return p.t === 'many' && p.q === 'none' ? not3(some) : some;
		}
		// Inline paths use PostgreSQL's JSON casts; the search document, the embedding and the outbox live in the
		// database, and an aggregate's arithmetic is the database's.
		case 'path':
		case 'each':
		case 'arm':
		case 'search':
		case 'similar':
		case 'sync':
		case 'agg':
			return undefined;
	}
}

/** Two rows at one sort key: whether each holds null there, and how their values order when neither does. */
export type KeyTupleComparison = {
	readonly aNull: boolean;
	readonly bNull: boolean;
	readonly cmp: -1 | 0 | 1;
};
/**
 * One sort key of two rows under PostgreSQL's default null order: ascending puts nulls last, descending first, and
 * descending is otherwise the exact reverse.
 */
export function compareOrderedKey(
	dir: 'asc' | 'desc',
	aIsNull: boolean,
	bIsNull: boolean,
	valueCmp: -1 | 0 | 1
): -1 | 0 | 1 {
	if (aIsNull && bIsNull) return 0;
	if (aIsNull) return dir === 'asc' ? 1 : -1;
	if (bIsNull) return dir === 'asc' ? -1 : 1;
	if (valueCmp === 0) return 0;
	if (dir === 'asc') return valueCmp;
	return valueCmp === 1 ? -1 : 1;
}
/** Two rows by their sort keys in turn (the keys, then the key's columns): the first that tells them apart decides. */
export function compareKeysetTuple(
	dirs: readonly ('asc' | 'desc')[],
	comps: readonly KeyTupleComparison[]
): -1 | 0 | 1 {
	const len = Math.min(dirs.length, comps.length);
	for (let i = 0; i < len; i++) {
		const dir = dirs[i];
		const comp = comps[i];
		if (dir === undefined || comp === undefined) continue;
		const delta = compareOrderedKey(dir, comp.aNull, comp.bNull, comp.cmp);
		if (delta !== 0) return delta;
	}
	return 0;
}
/**
 * The rows of a read in their order: those the reader reads at the root level that satisfy its filter, by its sort keys
 * and then its key (a total order), after its cursor, to its limit. Undefined where only the database can tell.
 */
export function answer(env: JudgeEnv, asked: Asked): readonly StoredRow[] | undefined {
	const world = env.world,
		c = asked.model,
		at = asked.at ?? c,
		where = asked.where;
	if (world === undefined) return undefined;
	const kept: StoredRow[] = [];
	for (const row of asked.among ?? world.rows(c)) {
		const keep = every3(
			[
				() => scoped(env, world, at, c, row),
				() => where === undefined || test(env, at, c, where, row, false)
			],
			true,
			(part) => part()
		);
		if (keep === undefined) return undefined;
		if (keep) kept.push(row);
	}
	const keys = [
		...asked.order,
		...(env.models.get(c)?.key ?? []).map((field) => ({ field, dir: 'asc' as const }))
	].map(({ field, dir }) => ({ field, dir, info: info(env, c, field) }));
	const dirs = keys.map((key) => key.dir);
	/** `row`'s sort values against `values`, key by key. */
	const compare = (row: StoredRow, values: readonly Json[]): -1 | 0 | 1 =>
		compareKeysetTuple(
			dirs,
			keys.map((key, i) => {
				const a = read(env, c, row, key.field),
					b = values[i] ?? null;
				const order = a === null || b === null ? 0 : env.stored.order(key.info, a, b);
				if (order === undefined) throw env.invalid(`cannot order a ${key.info.pg} value in memory`);
				return { aNull: a === null, bNull: b === null, cmp: order < 0 ? -1 : order > 0 ? 1 : 0 };
			})
		);
	const valuesOf = (row: StoredRow) => keys.map((key) => read(env, c, row, key.field));
	const sorted = kept
		.map((row) => ({ row, values: valuesOf(row) }))
		.sort((a, b) => compare(a.row, b.values))
		.map(({ row }) => row);
	const after = asked.after;
	const from = after === undefined ? sorted : sorted.filter((row) => compare(row, after) > 0);
	return asked.limit === undefined ? from : from.slice(0, asked.limit);
}

/** How far memory decides `p` on `model`: the least of its parts. */
export function standing(models: JudgedModels, model: string, p: Pred): Standing {
	switch (p.t) {
		case 'const':
			return 'exact';
		case 'and':
		case 'or': {
			let least: Standing = 'exact';
			for (const part of p.of) {
				const one = standing(models, model, part);
				if (one === 'database') return 'database';
				if (one === 'memory') least = 'memory';
			}
			return least;
		}
		case 'not':
			return standing(models, model, p.of);
		case 'path':
		case 'each':
		case 'arm':
		case 'search':
		case 'similar':
		case 'sync':
		case 'one':
		case 'many':
		case 'count':
		case 'agg':
			return 'database';
		case 'geo':
		case 'period':
		case 'bound':
			return 'memory';
		case 'in':
			if (!listed(p.args) && p.args._tag === 'Member') return 'database';
			return p.field.includes('.') ? 'memory' : 'exact';
		case 'cmp':
			return (p.op !== 'eq' &&
				p.op !== 'ne' &&
				models.get(model)?.fields.get(p.field)?.pg === 'text') ||
				p.field.includes('.') ||
				(p.arg._tag === 'Field' && p.arg.field.includes('.'))
				? 'memory'
				: 'exact';
		case 'null':
		case 'like':
		case 'text':
		case 'age':
		case 'has':
		case 'json':
			return p.field.includes('.') ? 'memory' : 'exact';
	}
}
