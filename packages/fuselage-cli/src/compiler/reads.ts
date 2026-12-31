// The build's read certificates. Answers: every declared query, as the workspace, as each policy that grants it and as
// a reader of some rows of every level, answers on PostgreSQL what the read means (the store's meaning kernel, `answer`):
// its rows in their order, its total, and each layer's rows under the reader's scope at that level, printed as it runs
// and once by each way it holds; then each kind of filter across each kind of relationship, and each operator on each
// kind of field, plain and negated. Plans: each declared query's statement as it runs (`plans.ts`). All on the scratch
// database the migration replay leaves: a few rows a table (`rows.ts`), loaded, read back as stored, read by every
// statement and planned, in one transaction that is rolled back.
// sql-inline: a certificate's own statements; every build runs them on its scratch database
import { Effect, Result, Schema } from 'effect';
import {
	answer,
	catalog_for,
	compile,
	q,
	world_of,
	type Catalog,
	type CompileOptions,
	type FieldInfo,
	type Json,
	type Pred,
	type ReadIR,
	type SelectIR,
	type StoredRow,
	type Way
} from '@norbital-ai/store';
import type { EngineManifest, TenantDbShape } from '@norbital-ai/fuselage/engine';
import {
	catalog_of,
	compile_authority,
	judging,
	layer_models,
	named_read,
	readOptions,
	storedRowSql
} from '@norbital-ai/fuselage/tooling';
import type { CheckDiagnostic, Sql } from '@norbital-ai/host-api';
import { ASSUME, ASSUMED_ROWS, explained, unintended } from './plans.ts';
import { ACTOR, LOADED, ROWS, SETUP, SPARSE, TEAM, generate, keyOf as keyAt } from './rows.ts';

type Authority = Effect.Success<ReturnType<typeof compile_authority>>;
type Env = ReturnType<typeof judging>;

const LIMIT = 2;
/** The day the certificate's readers read on: the made-up rows are dated around it. */
const TODAY = '2026-01-02';
/** The database's own clock: a statement that reads `now()` and the meaning beside it must read one instant. */
const NOW: Sql = {
	text: `SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`,
	params: []
};
/** Statements run in one transaction: the database bounds a transaction's time, and each part loads the rows again. */
const PART = 1_000;
/** Column types memory orders as PostgreSQL does (text orders by the database's collation: `standing`). */
const ORDERED = new Set([
	'int2',
	'int4',
	'int8',
	'numeric',
	'float4',
	'float8',
	'date',
	'timestamptz',
	'time'
]);
/** Column types a comparison is not asked of: a period, a point and a document have operators of their own. */
const UNCOMPARED = new Set(['jsonb', 'daterange', 'tstzrange', 'point', 'vector', 'tsvector']);

/** What the reader's own arms compare a model's fields with: the values that make an arm hold of some row. */
function hints(env: Env, model: string, p: Pred, out: Map<string, Json[]>): void {
	const note = (field: string, value: Json) => {
		if (value === null || field.includes('.')) return;
		const key = `${model}.${field}`;
		const held = out.get(key) ?? [];
		if (!held.some((v) => JSON.stringify(v) === JSON.stringify(value)))
			out.set(key, [...held, value]);
	};
	switch (p.t) {
		case 'and':
		case 'or':
			for (const part of p.of) hints(env, model, part, out);
			return;
		case 'not':
			return hints(env, model, p.of, out);
		case 'cmp': {
			if (p.arg._tag === 'Lit') note(p.field, p.arg.value);
			if (p.arg._tag === 'Var') {
				const variable = p.arg;
				const value = Result.try(() => env.operand(variable));
				if (Result.isSuccess(value)) note(p.field, value.success);
			}
			return;
		}
		case 'in': {
			if (Array.isArray(p.args)) for (const value of p.args.slice(0, 2)) note(p.field, value);
			else if ('_tag' in p.args && p.args._tag === 'Var') {
				const variable = p.args;
				const value = Result.try(() => env.operand(variable));
				if (Result.isSuccess(value))
					for (const one of Array.isArray(value.success)
						? value.success.slice(0, 2)
						: [value.success])
						note(p.field, one);
			}
			return;
		}
		case 'one':
		case 'many':
			return hints(env, p.target, p.pred, out);
		default:
			return;
	}
}

const isRecord = (value: Json | undefined): value is { readonly [key: string]: Json } =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
const record = (value: Json | undefined): { readonly [key: string]: Json } =>
	isRecord(value) ? value : {};
/** One loaded table's rows as stored, by model. */
type Tables = ReadonlyMap<string, readonly StoredRow[]>;
/** The key and layers of one answered row: what the statement's JSON and the read's meaning are compared by. */
type Node = { readonly key: Json; readonly layers: { readonly [rel: string]: Json } };

/** A read's rows as its meaning gives them, each with its layers; `undefined` where only the database can tell. */
function meant(
	cat: Catalog,
	env: Env,
	model: string,
	at: string,
	select: SelectIR,
	rows: readonly StoredRow[]
): Node[] | undefined {
	const world = env.world,
		key = cat.models.get(model)?.key[0] ?? 'id';
	if (world === undefined) return undefined;
	const out: Node[] = [];
	for (const row of rows) {
		const layers: { [rel: string]: Json } = {};
		for (const [rel, r] of Object.entries(select.relations)) {
			// a layer's measures are the database's arithmetic
			if (r.aggregate !== undefined) continue;
			const targets = r.many ? [r.target] : (r.targets ?? [r.target]);
			let found: Json | undefined;
			for (const target of targets) {
				const hop = world.hop(at, rel, target);
				const reached = world.rows(target).filter((other) => hop.linked(row, other));
				const read = answer(env, {
					model: target,
					at: hop.at,
					among: reached,
					...(r.where === undefined ? {} : { where: r.where }),
					order: r.many ? (r.order ?? []) : [],
					...(r.many && r.page?._tag === 'Limit' ? { limit: r.page.limit } : {})
				});
				if (read === undefined) return undefined;
				const nodes = meant(
					cat,
					env,
					target,
					hop.at,
					r.many ? r.select : (r.targetSelects?.[target] ?? r.select),
					read
				);
				if (nodes === undefined) return undefined;
				if (r.many) found = nodes;
				else if (found === undefined && nodes[0] !== undefined)
					found = r.targets === undefined ? nodes[0] : { ...nodes[0], model: target };
			}
			layers[rel] = found ?? null;
		}
		out.push({ key: row[key] ?? null, layers });
	}
	return out;
}
/** The same of a statement's own rows (`j`, parsed). */
function told(cat: Catalog, model: string, select: SelectIR, rows: readonly Json[]): Node[] {
	const key = cat.models.get(model)?.key[0] ?? 'id';
	return rows.map((value) => {
		const row = record(value);
		const layers: { [rel: string]: Json } = {};
		for (const [rel, r] of Object.entries(select.relations)) {
			if (r.aggregate !== undefined) continue;
			const at = row[rel] ?? null;
			if (r.many) layers[rel] = told(cat, r.target, r.select, Array.isArray(at) ? at : []);
			else if (at === null) layers[rel] = null;
			else {
				const target = r.targets === undefined ? r.target : String(record(at)['model']);
				const [node] = told(cat, target, r.targetSelects?.[target] ?? r.select, [at]);
				layers[rel] =
					node === undefined ? null : r.targets === undefined ? node : { ...node, model: target };
			}
		}
		return { key: row[key] ?? null, layers };
	});
}

const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Json));
/** A column PostgreSQL answered as JSON text (or, a `json` column, already read): `null` where it is not JSON. */
const parsed = (value: Json | undefined): Json => {
	if (typeof value !== 'string') return value ?? null;
	const read = decodeJson(value);
	return Result.isSuccess(read) ? read.success : null;
};

/** What the answer and plan certificates refuse of a workspace's declared reads. */
export const proveReads = Effect.fn('fuselage.proveReads')(function* (
	db: TenantDbShape,
	manifest: EngineManifest
) {
	const errors: CheckDiagnostic[] = [];
	const cat = catalog_of(manifest);
	const [clock] = yield* db.read([NOW]);
	const bindings = {
		now: String(clock?.rows[0]?.['now']),
		today: TODAY,
		tz: manifest.workspace.tz
	};
	const policies = Object.keys(manifest.policies);
	const keyOf = (model: string, i: number) => keyAt(cat, model, i);
	const models = [...cat.models.keys()];

	// who reads: the workspace itself (unscoped), a reader of some rows of every level, and each policy alone
	type Seen = {
		readonly who: string;
		/** One the workspace has; the reader of some rows is the certificate's own. */
		readonly real: boolean;
		readonly authority: Authority | undefined;
		readonly reads: (model: string, query: string) => boolean;
		/** Its compile options for one root's query, whose levels' models are told by path. */
		readonly options: (levels: ReadonlyMap<string, string>) => CompileOptions;
	};
	const whole = readOptions({ as: 'workspace' }, bindings);
	const readers: Seen[] = [
		{
			who: 'the workspace',
			real: true,
			authority: undefined,
			reads: () => true,
			options: () => whole
		},
		{
			who: 'a reader of some rows',
			real: false,
			authority: undefined,
			reads: () => true,
			// At a root the first, third and last row; at every level below, the first and the last: some row read at each
			// level has a parent, a child or a layer's row that is not, whatever the workspace's own policies scope.
			options: (levels) => ({
				...whole,
				scope: {
					rows: (path) => {
						const model = levels.get(path) ?? path;
						return cat.models.get(model)?.fields.get('id')?.pg !== 'uuid'
							? undefined
							: [
									{
										t: 'in',
										field: 'id',
										negated: false,
										args: (path.includes('.') ? [0, ROWS - 1] : [0, 2, ROWS - 1]).map((i) =>
											keyOf(model, i)
										)
									}
								];
					}
				}
			})
		}
	];
	for (const [name, policy] of Object.entries(manifest.policies)) {
		if (policy.audience === 'visitor' || policy.audience === 'kiosk') continue;
		const external = policy.audience === 'external';
		const compiled = yield* Effect.result(
			compile_authority(
				manifest,
				{
					actor: {
						kind: 'member',
						id: ACTOR,
						email: 'proof@example.invalid',
						phone: null,
						external,
						teams: [TEAM],
						team_path: [TEAM],
						admin: false,
						party: external ? { model: 'sys_user', id: ACTOR } : null
					},
					policies: [name],
					admin: false,
					teamTree: [TEAM]
				},
				`proof:${name}`
			)
		);
		if (Result.isFailure(compiled)) {
			errors.push({
				code: 'proof/sql-answer',
				path: `src/access_control/policy/+${name}.policy.ts`,
				message: `Policy '${name}' does not compile to what its holder may read: ${compiled.failure.message}`
			});
			continue;
		}
		const authority = compiled.success,
			options = readOptions({ as: 'caller', authority }, bindings);
		readers.push({
			who: `policy '${name}'`,
			real: true,
			authority,
			reads: (model, query) => authority.models[model]?.read[query] !== undefined,
			options: () => options
		});
	}

	// what the arms compare fields with, so that some row meets each arm
	const wanted = new Map<string, Json[]>();
	for (const { authority } of readers) {
		if (authority === undefined) continue;
		const env = judging(cat, bindings, authority);
		for (const [model, granted] of Object.entries(authority.models)) {
			const exposure = manifest.exposures[model];
			const paths =
				exposure === undefined ? {} : layer_models(model, exposure, manifest.relationships).models;
			for (const levels of Object.values(granted.read))
				for (const [path, arms] of Object.entries(levels))
					for (const arm of arms) hints(env, paths[path] ?? model, arm.where, wanted);
		}
	}

	const { loads, first, made, loaded } = yield* generate(db, cat, policies, wanted);
	// each row as the engine holds a stored image (a model keyed by its own fields has no `id` to carry)
	const stored: Sql[] = loaded.map((model) => ({
		text: `SELECT ${cat.models.get(model)?.fields.has('id') === true ? storedRowSql(cat, model, 't') : 'to_jsonb(t)'}::text AS j FROM ${q(model)} t`,
		params: []
	}));

	// The statements, each a page of two with its total. Every declared query, as each reader reads it. Then, by the
	// workspace and by the reader of some rows, each kind of filter across each kind of relationship the workspace
	// declares. Then, by the workspace, each operator on each kind of field it declares, plain and negated. A page found
	// through a hop is printed as it runs, and once more by each way it holds.
	type Case = {
		readonly label: string;
		readonly model: string;
		readonly query: string;
		/** Which of `statements` it printed. */
		readonly statement: number;
		/** A declared query as a reader of the workspace reads it, printed as it runs: what the plan certificate reads. */
		readonly declared: boolean;
		/** The tables it reaches only by key or through a relationship. */
		readonly keyed: ReadonlySet<string>;
		readonly catalog: Catalog;
		readonly read: Extract<ReadIR, { kind: 'read' }>;
		readonly options: CompileOptions;
		readonly authority: Authority | undefined;
	};
	const cases: Case[] = [];
	// Each distinct statement runs once, whoever's read printed it; every read is compared with what it means, so two
	// reads that should differ and print one statement are told apart.
	const statements: Sql[] = [];
	const printed = new Map<string, number>();
	const add = Effect.fnUntraced(function* (
		label: string,
		at: Pick<Case, 'model' | 'query' | 'catalog' | 'read'>,
		options: CompileOptions,
		authority: Authority | undefined,
		declared = false
	) {
		const refuse = (message: string) =>
			errors.push({
				code: 'proof/sql-answer',
				path: `src/data/model/${at.model}/+model.ts`,
				message: `${label} does not compile: ${message}`
			});
		const unforced = yield* Effect.result(compile(cat, at.read, options));
		if (Result.isFailure(unforced)) {
			// a declared query its reader cannot read is refused; a filter of the certificate's own this reader may not
			// ask is not asked
			if (declared) refuse(unforced.failure.message);
			return;
		}
		const ways: readonly (Way | undefined)[] = [undefined, ...unforced.success.ways];
		for (const way of ways) {
			const compiled =
				way === undefined
					? unforced
					: yield* Effect.result(compile(cat, at.read, { ...options, way }));
			if (Result.isFailure(compiled)) {
				refuse(`read by '${String(way)}': ${compiled.failure.message}`);
				continue;
			}
			const key = `${compiled.success.sql.text}\u0000${JSON.stringify(compiled.success.sql.params)}`;
			const statement = printed.get(key) ?? statements.push(compiled.success.sql) - 1;
			printed.set(key, statement);
			const { models, scanned } = compiled.success.dependencies;
			cases.push({
				...at,
				label: `${label}${way === undefined ? '' : `, read by '${way}'`}`,
				statement,
				declared: declared && way === undefined,
				keyed: new Set([...models.keys()].filter((model) => !scanned.has(model))),
				options,
				authority
			});
		}
	});
	const lit = (
		field: string,
		op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte',
		value: Json
	): Pred => ({
		t: 'cmp',
		field,
		op,
		arg: { _tag: 'Lit', value }
	});
	/** A field a model's first two rows hold and its sparse row does not, with their values: an unknown among siblings. */
	const sparse = (model: string): Pred | undefined => {
		const rows = made.get(model) ?? [];
		for (const field of cat.models.get(model)?.fields.values() ?? []) {
			const a = rows[0]?.[field.column] ?? null,
				b = rows[1]?.[field.column] ?? null;
			if (
				field.arms === undefined &&
				!UNCOMPARED.has(field.pg) &&
				a !== null &&
				b !== null &&
				typeof a !== 'object' &&
				typeof b !== 'object' &&
				(rows[SPARSE]?.[field.column] ?? null) === null
			)
				return { t: 'in', field: field.name, negated: false, args: [a, b] };
		}
		return undefined;
	};
	/** The kinds of relationship and of field a filter has been asked of: one of each a workspace. */
	const crossed = new Set<string>(),
		asked = new Set<string>();
	for (const [model, exposure] of Object.entries(manifest.exposures)) {
		const info = cat.models.get(model);
		if (manifest.models[model] === undefined || info === undefined) continue;
		for (const [n, query] of Object.keys(exposure.queries).entries()) {
			const lowered = yield* Effect.result(named_read(cat, model, { name: query, limit: LIMIT }));
			if (Result.isFailure(lowered) || lowered.success.kind !== 'request') continue;
			const root = lowered.success.roots.find((r) => 'read' in r);
			if (root === undefined || !('read' in root) || root.read.kind !== 'read') continue;
			const read = { ...root.read, total: true as const };
			const specialized = yield* Effect.result(catalog_for(cat, model, query));
			if (Result.isFailure(specialized)) continue;
			const catalog = specialized.success;
			const levels = new Map<string, string>([[model, model]]);
			for (const [path, level] of catalog.layers) levels.set(path, level.name);
			const at = { model, query, catalog, read };
			for (const reader of readers)
				if (reader.reads(model, query))
					yield* add(
						`Query '${model}.${query}' as ${reader.who}`,
						at,
						reader.options(levels),
						reader.authority,
						reader.real
					);
			for (const [rel, r] of Object.entries(read.select.relations)) {
				if (r.aggregate !== undefined || r.targets !== undefined) continue;
				const through = r.many && info.many.get(rel)?.through !== undefined;
				const kind = `${r.many ? (through ? 'through' : 'many') : 'one'}:${info.fields.get('id')?.pg ?? ''}`;
				if (cat.models.get(r.target)?.fields.get('id')?.pg !== 'uuid' || crossed.has(kind))
					continue;
				crossed.add(kind);
				const first = lit('id', 'eq', keyOf(r.target, 0)),
					holds = sparse(r.target);
				const filters: (readonly [string, Pred])[] = r.many
					? [
							...(holds === undefined
								? []
								: ([
										[
											`every one of '${rel}' holds a value one of them lacks`,
											{ t: 'many', rel, target: r.target, q: 'every', pred: holds }
										]
									] satisfies (readonly [string, Pred])[])),
							[
								`some of '${rel}' is the first`,
								{ t: 'many', rel, target: r.target, q: 'some', pred: first }
							],
							[
								`none of '${rel}' is the first`,
								{ t: 'many', rel, target: r.target, q: 'none', pred: first }
							],
							[
								`every one of '${rel}' is the first`,
								{ t: 'many', rel, target: r.target, q: 'every', pred: first }
							],
							[`it has '${rel}'`, { t: 'count', rel, target: r.target, op: 'gt', n: 0 }],
							[`it has two of '${rel}'`, { t: 'count', rel, target: r.target, op: 'eq', n: 2 }]
						]
					: [
							[
								`'${rel}' is read`,
								{ t: 'one', rel, target: r.target, pred: { t: 'const', value: true } }
							],
							[`'${rel}' is the first`, { t: 'one', rel, target: r.target, pred: first }],
							[
								`'${rel}' is not the first`,
								{ t: 'not', of: { t: 'one', rel, target: r.target, pred: first } }
							]
						];
				for (const [what, where] of filters)
					for (const reader of readers.slice(0, 2))
						yield* add(
							`Query '${model}.${query}' where ${what}, as ${reader.who}`,
							{ ...at, read: { ...read, where } },
							reader.options(levels),
							reader.authority
						);
			}
			if (n > 0) continue;
			const rows = made.get(model) ?? [];
			for (const field of info.fields.values()) {
				const kind = `${field.pg}:${field.kind}:${String(field.email === true)}`;
				const a = rows[0]?.[field.column] ?? null,
					b = rows[2]?.[field.column] ?? null;
				if (field.arms !== undefined || a === null || b === null || asked.has(kind)) continue;
				asked.add(kind);
				const name = field.name,
					scalar = typeof a !== 'object' && typeof b !== 'object' && !UNCOMPARED.has(field.pg);
				const ops: (readonly [string, Pred])[] = [
					['is empty', { t: 'null', field: name, is: true }]
				];
				if (scalar)
					ops.push(
						['is', lit(name, 'eq', a)],
						['is not', lit(name, 'ne', a)],
						['is one of two', { t: 'in', field: name, negated: false, args: [a, b] }],
						['is not one of', { t: 'in', field: name, negated: true, args: [a] }]
					);
				if (scalar && ORDERED.has(field.pg))
					ops.push(
						['is under', lit(name, 'lt', b)],
						['is at most', lit(name, 'lte', b)],
						['is over', lit(name, 'gt', a)],
						['is at least', lit(name, 'gte', a)]
					);
				if (scalar && field.pg === 'text' && typeof a === 'string' && /^[a-z0-9]/i.test(a))
					ops.push(['starts alike', { t: 'like', field: name, pattern: `${a.slice(0, 1)}%` }]);
				const [held] = Array.isArray(a) ? a : [];
				if (field.pg === 'text[]' && typeof held === 'string')
					ops.push(['holds', { t: 'has', field: name, arg: held }]);
				for (const [op, p] of ops)
					for (const [negated, where] of [
						['', p],
						[', negated', { t: 'not', of: p }]
					] as const)
						yield* add(
							`Query '${model}.${query}' where '${name}' ${op}${negated}, as the workspace`,
							{ ...at, read: { ...read, where } },
							whole,
							undefined
						);
			}
		}
	}

	// Rows in, read back, statements run and planned, out: one transaction that is rolled back, for each part of the
	// statements. The rows are of their columns' types and no more: no trigger, foreign key or check holds one back (a
	// read answers whatever rows are stored, and a workspace's own checks would leave most tables of a certificate empty).
	const planned = new Set(cases.filter((one) => one.declared).map((one) => one.statement));
	const prelude = [...SETUP, ...loads, LOADED, ...stored];
	const run = (reads: readonly Sql[], plans: readonly Sql[] = []) =>
		db.transaction({
			statements: [
				...prelude,
				...reads,
				...(plans.length === 0 ? [] : [ASSUME, ...plans.map(explained)])
			],
			rollback: true
		});
	type Answered = Effect.Success<ReturnType<typeof run>>[number];
	/** Each statement's rows, and each planned statement's plan, by its place in `statements`. */
	const answered: Answered[] = [],
		plans = new Map<number, Json>();
	let images: readonly Answered[] | undefined;
	for (let low = 0; low < statements.length || images === undefined; low += PART) {
		const part = statements.slice(low, low + PART);
		const explaining = part.flatMap((statement, i) =>
			planned.has(low + i) ? [{ statement, at: low + i }] : []
		);
		const ran = yield* Effect.result(
			run(
				part,
				explaining.map(({ statement }) => statement)
			)
		);
		if (Result.isFailure(ran)) {
			const rows = yield* Effect.result(run([]));
			if (Result.isFailure(rows)) {
				errors.push({
					code: 'proof/sql-answer',
					path: 'migrations',
					message: `The answer certificate's rows could not be loaded: ${rows.failure.message}`
				});
				return errors;
			}
			if (Result.isSuccess(yield* Effect.result(run(part)))) {
				errors.push({
					code: 'proof/sql-plan',
					path: 'migrations',
					message: `PostgreSQL could not plan the declared queries: ${ran.failure.message}`
				});
				return errors;
			}
			// a statement PostgreSQL refuses on these rows: found by halving, and named
			let lo = 0,
				hi = part.length;
			while (hi - lo > 1) {
				const middle = (lo + hi) >> 1;
				if (Result.isFailure(yield* Effect.result(run(part.slice(lo, middle))))) hi = middle;
				else lo = middle;
			}
			const refused = part[lo];
			const failed = cases.find((one) => one.statement === low + lo);
			const alone = refused === undefined ? undefined : yield* Effect.result(run([refused]));
			errors.push({
				code: 'proof/sql-answer',
				path: `src/data/model/${failed?.model ?? ''}/+model.ts`,
				message: `${failed?.label ?? 'A declared query'} fails on PostgreSQL once its tables hold rows: ${alone !== undefined && Result.isFailure(alone) ? alone.failure.message : ran.failure.message}`
			});
			return errors;
		}
		images ??= ran.success.slice(prelude.length - stored.length, prelude.length);
		for (const [i] of part.entries()) {
			const rows = ran.success[prelude.length + i];
			if (rows !== undefined) answered[low + i] = rows;
		}
		for (const [i, { at }] of explaining.entries())
			plans.set(
				at,
				parsed(ran.success[prelude.length + part.length + 1 + i]?.rows[0]?.['QUERY PLAN'])
			);
	}
	const tables = new Map<string, StoredRow[]>();
	for (const [i, model] of loaded.entries())
		tables.set(
			model,
			(images[i]?.rows ?? []).flatMap((row) => {
				const stored = parsed(row['j']);
				return isRecord(stored) ? [stored] : [];
			})
		);
	const held: Tables = tables;
	for (const model of loaded) {
		const insert = first.get(model);
		if (
			manifest.models[model] === undefined ||
			(held.get(model)?.length ?? 0) > 0 ||
			insert === undefined
		)
			continue;
		const why = yield* Effect.result(
			db.transaction({
				statements: [...SETUP, insert],
				rollback: true
			})
		);
		// its reads would be certified over nothing
		errors.push({
			code: 'proof/sql-answer',
			path: `src/data/model/${model}/+model.ts`,
			message: `No row of '${model}' could be loaded to read it${Result.isFailure(why) ? `: ${why.failure.message}` : ''}`
		});
	}

	for (const one of cases) {
		const rows = (answered[one.statement]?.rows ?? []).map((row) => parsed(row['j']));
		const totals = rows.filter((row) => '$total' in record(row)),
			page = rows.filter((row) => !('$total' in record(row)) && !('$over' in record(row)));
		const world = world_of(one.catalog, {
			root: one.model,
			query: one.query,
			scope: one.options.scope,
			rows: (model) => held.get(model) ?? []
		});
		const env = judging(one.catalog, bindings, one.authority ?? null, world);
		const judged = Result.try(() => {
			const all = answer(env, {
				model: one.model,
				...(one.read.where === undefined ? {} : { where: one.read.where }),
				order: one.read.order ?? []
			});
			const first =
				all === undefined
					? undefined
					: meant(one.catalog, env, one.model, one.model, one.read.select, all.slice(0, LIMIT + 1));
			return all === undefined || first === undefined
				? undefined
				: { rows: first, total: all.length };
		});
		if (Result.isFailure(judged)) {
			errors.push({
				code: 'proof/sql-answer',
				path: `src/data/model/${one.model}/+model.ts`,
				message: `${one.label}: what the read means could not be worked out: ${String(judged.failure)}`
			});
			continue;
		}
		// (a search, an inline path, a measure in its scope: the database's to tell)
		if (judged.success === undefined) continue;
		const expected = judged.success;
		const got = {
			rows: told(one.catalog, one.model, one.read.select, page),
			total: Number(record(totals[0] ?? null)['$total'] ?? -1)
		};
		if (JSON.stringify(got.rows) !== JSON.stringify(expected.rows) || got.total !== expected.total)
			errors.push({
				code: 'proof/sql-answer',
				path: `src/data/model/${one.model}/+model.ts`,
				message: `${one.label}: SQL returned ${JSON.stringify(got.rows.map((node) => node.key))} of ${got.total}; the read means ${JSON.stringify(expected.rows.map((node) => node.key))} of ${expected.total}.${JSON.stringify(got.rows) !== JSON.stringify(expected.rows) && JSON.stringify(got.rows.map((n) => n.key)) === JSON.stringify(expected.rows.map((n) => n.key)) ? ` Their layers differ: SQL ${JSON.stringify(got.rows).slice(0, 400)}; meant ${JSON.stringify(expected.rows).slice(0, 400)}` : ''}`
			});
	}
	// the plans: each declared query's statement, once; a table that holds no row plans as empty, and is not judged
	for (const [statement, plan] of plans) {
		const of = cases.find((one) => one.declared && one.statement === statement);
		if (of === undefined) continue;
		const keyed = new Set([...of.keyed].filter((table) => (held.get(table)?.length ?? 0) > 0));
		for (const what of unintended(plan, keyed))
			errors.push({
				code: 'proof/sql-plan',
				path: `src/data/model/${of.model}/+model.ts`,
				message: `${of.label}: at ${ASSUMED_ROWS.toLocaleString('en')} rows a table, PostgreSQL ${what}.`
			});
	}
	return errors;
});
