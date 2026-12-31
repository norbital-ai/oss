// The read engine: one batch = one pipelined round trip. Identical reads run once; an index search's
// probe runs before the round trip and its re-rank after. Nothing is clamped: `all` past its cap is `too_large`.
// sql-inline: wraps or builds reads from what a workspace declares; no statement check describes them yet
import {
	Cache,
	Clock,
	Context,
	Effect,
	Latch,
	Request,
	RequestResolver,
	Layer,
	Predicate,
	Schema
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { DbError, type Rows, type Sql, uuidv7 } from '@norbital-ai/host-api';
import { madeByCaller } from '../log.ts';
import type { Arm, Authority, Bindings, CrossAnswer, Reader, RowData } from '../contracts.ts';
import type { Order, Pred, RelSelectIR, SelectIR } from '@norbital-ai/store';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
import { decodeRead, type ReadIR } from '../../protocol/reads.ts';
import type { EngineManifest } from '../manifest.ts';
import type { Entry, Readable, ReadsShape as ReadEngine, ReadsShape } from '../services.ts';
import type { TenantDbShape as TenantDb } from '../db/tenant-db.ts';
import { syncState } from '../sync/index.ts';
import type { RowApproval } from '../../decl/names.ts';
import { approvable, heldModels, rowApproval } from '../approvals/lock.ts';
import { approved_source, with_ctes } from './approved.ts';
import { approvalList } from '../approvals/list.ts';
import { LIMITS } from '../contracts.ts';
import { is_transient, type EngineError } from '../errors.ts';
import { CODE, FuselageError, from_store } from '../../protocol/errors.ts';
import { Reads, Manifest, Guest } from '../services.ts';
import { SqlReadCapture, TenantDb as TenantDbService } from '../db/tenant-db.ts';
import { storable } from '../db/wire.ts';
import { Ai, Logs, type LogsShape } from '../ports.ts';

import { decodeInput, type DecodedCustom } from '../callables/decode.ts';

import { agentRead } from '../agent/reads.ts';
import { runList } from '../runs/rows.ts';
import { read_histories } from './history.ts';
import { ReadSnapshots, readSnapshot } from './snapshot.ts';
import { decodeValue } from '../db/rows.ts';
import type { Json } from '../../decl/values.ts';
import {
	argument_list,
	BoundedLru,
	canonical,
	exposure_of,
	compile as compileSource,
	compile_gets as compileSourceGets,
	decode_cursor_payload,
	encode_cursor,
	OVER,
	query_hash,
	read_where,
	rebind_params,
	total_of,
	q,
	query_fields,
	query_of,
	DEFAULT_QUERY,
	SEMANTIC,
	stored_fields,
	type Catalog,
	type Compiled,
	type ParamSpec,
	type Probe,
	type RebindInput
} from '@norbital-ai/store';
import { sha256_hex } from '@norbital-ai/store/hash';
import { catalog_of } from '../access/pred.ts';
import { grantedArms, historyArms, queriesOf, recordQueries } from '../access/authority.ts';
import { actor_ref } from '../access/actor.ts';
import {
	composable,
	isComposable,
	isPrinted,
	printed,
	readOptions,
	reads_i18n,
	resolverOf
} from './reader.ts';
import {
	checkStrictRootBounds,
	computeFetchTake,
	finalizePagedRows,
	validateCursorForQuery
} from './cursor.kernel.ts';
import { selectReadVisibilityMode } from '../write/prospective.kernel.ts';
const jsonArray = (value: Json | undefined): value is readonly Json[] => Array.isArray(value);
/** A `search.indexes` entry's bodies, run in the guest: `probe` picks the vector, `rerank` re-measures a page. */
export type IndexBodies = {
	probe(
		input: Json,
		custom: readonly DecodedCustom[]
	): Effect.Effect<{ vector: readonly number[]; where?: Json }, EngineError>;
	rerank?: (
		input: Json,
		rows: readonly RowData[]
	) => Effect.Effect<readonly (number | undefined)[], EngineError>;
};
type ReadEngineConfig = {
	/** Native write planning only: qualified prospective model sources. Never supplied by a guest. */
	querySources?: { readonly sources?: ReadonlyMap<string, string> };
	db: TenantDb;
	manifest: EngineManifest;
	/** Models open approval requests held when the engine started (`$approval` beyond today's grants). */
	held?: ReadonlySet<string>;
	/** What must settle before a read reads `held`. */
	ready?: Effect.Effect<void, DbError>;
	index?: (model: string, name: string, bindings: Bindings) => IndexBodies | undefined;
	/** Reads another area answers: the agent's, the runs' and the approvals'. */
	delegate?: Partial<
		Record<
			'transcript' | 'inbox' | 'conversations' | 'runs' | 'approvals',
			(
				read: ReadIR,
				reader: Reader,
				bindings: Bindings,
				from: Entry
			) => Effect.Effect<Json, EngineError>
		>
	>;
	/** The byte cap of an `all` read: 8 MiB on `/q` (the default), 4 MiB per guest crossing. */
	allBytes?: number;
	/** `search.semantic`'s probe: one text embedded on the model's model class; absent → `/semantic` and `similar({ to: text })` are `unavailable`. */
	embed?: (model: string, text: string) => Effect.Effect<readonly number[], EngineError>;
	/** Where a caller's read of a query it does not hold leaves its `read.refused` line. */
	logs?: LogsShape;
};
const checkedRead = <A>(read: () => A) =>
	Effect.try({
		try: read,
		catch: (error) =>
			error instanceof FuselageError
				? error
				: FuselageError.make(
						'bad_answer',
						'decode',
						error instanceof Error ? error.message : String(error),
						error
					)
	});
const too_large = (message: string) => FuselageError.make('too_large', 'deliver', message);
/** While provided, every read this engine runs adds the models it touched, so a view re-runs on exactly those. */
export const ReadDeps = Context.Reference<Set<string> | undefined>('fuselage/ReadDeps', {
	defaultValue: () => undefined
});
/** Models a related sort key reads (`account.name` → accounts): the row image cannot place rows by their values. */
export function sortTargets(
	cat: Catalog,
	model: string,
	order: Order | undefined,
	out = new Set<string>()
): Set<string> {
	for (const { field } of order ?? []) {
		let m = model;
		for (const s of field.split('.').slice(0, -1))
			out.add((m = cat.models.get(m)?.one.get(s)?.targets[0] ?? m));
	}
	return out;
}
/**
 * The models one read touches: its own, each one its `where`, search links, aggregate paths, selection (every layer)
 * and order cross, and those the caller's read arms on each of them cross. A read request touches what each of its
 * roots' reads does.
 */
export function readTargets(cat: Catalog, ir: ReadIR, authority?: Authority): ReadonlySet<string> {
	if (ir.kind === 'request')
		return new Set(
			ir.roots.flatMap((r) =>
				('read' in r ? [r.read] : r.as_of).flatMap((x: ReadIR) => [
					...readTargets(cat, x, authority)
				])
			)
		);
	const out = new Set<string>();
	const searchTargets = (model: string, via: readonly string[] = []): void => {
		const info = cat.models.get(model);
		if (info === undefined || info.search.length === 0) return;
		const nextVia = [...via, model];
		for (const f of info.search) {
			const rel = info.one.get(f);
			if (rel === undefined) continue;
			for (const target of rel.targets) {
				if (nextVia.includes(target)) continue;
				const targetInfo = cat.models.get(target);
				if (targetInfo === undefined || targetInfo.search.length === 0) continue;
				add(target);
				searchTargets(target, nextVia);
			}
		}
	};
	const pathTargets = (model: string, fieldPath: string): void => {
		const info = cat.models.get(model);
		if (info === undefined) return;
		const [head = '', ...tail] = fieldPath.split('.');
		if (tail.length === 0 || info.fields.get(fieldPath) !== undefined) return;
		const rel = info.one.get(head);
		const [target] = rel?.targets ?? [];
		if (rel === undefined || rel.targets.length > 1 || target === undefined) return;
		add(target);
		pathTargets(target, tail.join('.'));
	};
	const measuresTargets = (model: string, m: NonNullable<RelSelectIR['aggregate']>): void => {
		for (const bucket of m.by) pathTargets(model, bucket.field);
		for (const fn of ['sum', 'avg', 'min', 'max'] as const) {
			for (const name of m[fn] ?? []) pathTargets(model, name);
		}
	};
	const pred = (p: Pred | undefined, currentModel: string): void => {
		if (p === undefined) return;
		if (p.t === 'and' || p.t === 'or') p.of.forEach((child) => pred(child, currentModel));
		else if (p.t === 'not') pred(p.of, currentModel);
		else if (p.t === 'arm' || p.t === 'each') pred(p.pred, currentModel);
		else if (p.t === 'one' || p.t === 'many') {
			add(p.target);
			pred(p.pred, p.target);
		} else if (p.t === 'count' || p.t === 'agg') add(p.target);
		else if (p.t === 'search') searchTargets(currentModel, p.via ?? []);
		else if (p.t === 'sync') add('sys_outbox');
	};
	const select = (s: SelectIR): void => {
		for (const r of Object.values(s.relations))
			for (const target of r.targets ?? [r.target]) {
				add(target);
				pred(r.where, target);
				if (r.aggregate !== undefined) measuresTargets(target, r.aggregate);
				for (const t of sortTargets(cat, target, r.order)) add(t);
				select(r.targetSelects?.[target] ?? r.select);
			}
	};
	function add(model: string): void {
		if (out.has(model)) return;
		out.add(model);
		const info = cat.models.get(model);
		for (const target of info?.label_link?.targets ?? []) add(target);
		if (info?.record_label?.stored === false)
			for (const path of info.record_label.paths) {
				const [field = path, leaf] = path.split('.');
				if (leaf !== undefined)
					for (const target of info.one.get(field)?.targets ?? []) add(target);
			}
		const grant = authority === undefined || authority.admin ? undefined : authority.models[model];
		for (const arm of Object.values(grant?.read ?? {}).flatMap((paths) =>
			Object.values(paths).flat()
		))
			pred(arm.where, model);
	}
	add(ir.model);
	if (ir.kind === 'transcript') add('sys_conversation');
	if (ir.kind === 'runs') add('sys_user');
	if (ir.kind === 'conversations') {
		add('sys_message');
		add('sys_user');
		add('sys_envoy');
	}
	if (ir.kind === 'inbox' && ir.requests) {
		add('fus_approvals');
		add('sys_user');
	}
	if ('where' in ir) pred(ir.where, ir.model);
	if (ir.kind === 'read' && ir.search !== undefined) searchTargets(ir.model);
	if (ir.kind === 'aggregate') measuresTargets(ir.model, ir);
	if ('select' in ir && ir.select !== undefined) select(ir.select);
	if (ir.kind === 'read') for (const t of sortTargets(cat, ir.model, ir.order)) add(t);
	return out;
}
type CompiledPlan = {
	readonly _tag: 'compiled';
	readonly compiled: Compiled;
	readonly similar?: {
		readonly bodies: IndexBodies;
		readonly input: Json;
		readonly limit: number;
		readonly keep?: ReadonlySet<string>;
	};
};
type Plan =
	| { readonly _tag: 'answer'; readonly answer: Effect.Effect<Json, EngineError> }
	| CompiledPlan
	| { readonly _tag: 'merged'; readonly at: { readonly s: number; readonly n: number } };
const decodeSemanticInput = Schema.decodeUnknownEffect(
	Schema.Union([Schema.String, Schema.Struct({ record: Schema.Struct({ id: Schema.String }) })])
);
const isRow = (v: Json): v is { readonly [k: string]: Json } =>
	typeof v === 'object' && v !== null && !Array.isArray(v);
const decodeCursorKey = Schema.decodeUnknownEffect(Schema.Array(Schema.NullOr(Schema.String)));
/** The rows grouped gets found (`compile_gets`), each its own `id`. */
const decodeFoundRows = Schema.decodeUnknownEffect(
	Schema.Array(
		Schema.Struct({
			j: Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [
				Schema.Record(Schema.String, Schema.Json)
			])
		})
	)
);
const decodeComposedRow = Schema.decodeUnknownEffect(
	Schema.Struct({
		m: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
		j: Schema.fromJsonString(Schema.Array(Schema.Json))
	})
);
/** A printed row (`printed`): its one JSON text, parsed. */
const decodePrintedRows = Schema.decodeUnknownEffect(
	Schema.Array(Schema.Struct({ j: Schema.NullOr(Schema.fromJsonString(Schema.Json)) }))
);
const decodeRecords = Schema.decodeUnknownEffect(
	Schema.Array(Schema.Record(Schema.String, Schema.Json))
);
const decodeProbeOutput = Schema.decodeUnknownEffect(
	Schema.Struct({
		vector: Schema.Array(Schema.Number),
		where: Schema.optionalKey(Schema.Json)
	})
);

/** Compiled read plan templates one `read_engine` keeps in bounded LRU order. */
const COMPILED_ENTRIES = 512;

type PlanTemplate = {
	readonly compiled: Compiled;
	readonly specs: readonly ParamSpec[];
};
type GetsTemplate = {
	readonly text: string;
	readonly specs: readonly ParamSpec[];
};
type ShapeExtract = {
	readonly irValues: Json[];
	readonly predSlots: Map<Pred, number>;
	cacheable: boolean;
};

function predShape(p: Pred | undefined, ctx: ShapeExtract): unknown {
	if (p === undefined) return null;
	switch (p.t) {
		case 'and':
		case 'or':
			return [p.t, p.of.map((child) => predShape(child, ctx))];
		case 'not':
			return ['not', predShape(p.of, ctx)];
		case 'cmp':
			if (p.arg._tag === 'Lit') {
				const v = p.arg.value;
				if (v === null) return ['cmp', p.field, p.op, 'Lit', 'null'];
				const slot = ctx.irValues.length;
				ctx.irValues.push(v);
				ctx.predSlots.set(p, slot);
				return ['cmp', p.field, p.op, 'Lit', Array.isArray(v) ? 'arr' : 'val'];
			}
			return ['cmp', p.field, p.op, p.arg._tag, p.arg._tag === 'Field' ? p.arg.field : p.arg.text];
		case 'like': {
			const slot = ctx.irValues.length;
			ctx.irValues.push(p.pattern);
			ctx.predSlots.set(p, slot);
			return ['like', p.field];
		}
		case 'text': {
			const slot = ctx.irValues.length;
			ctx.irValues.push(p.value);
			ctx.predSlots.set(p, slot);
			return ['text', p.field, p.mode];
		}
		case 'in':
			if (argument_list(p.args)) {
				if (p.args.length === 0) return ['in', p.field, p.negated, 'empty'];
				const slot = ctx.irValues.length;
				ctx.irValues.push(p.args);
				ctx.predSlots.set(p, slot);
				return ['in', p.field, p.negated, 'list'];
			}
			return [
				'in',
				p.field,
				p.negated,
				p.args._tag,
				p.args._tag === 'Var'
					? p.args.text
					: p.args._tag === 'Member'
						? [p.args.member, p.args.field]
						: p.args.field
			];
		case 'has': {
			const slot = ctx.irValues.length;
			ctx.irValues.push(p.arg);
			ctx.predSlots.set(p, slot);
			return ['has', p.field];
		}
		case 'search': {
			const slot = ctx.irValues.length;
			ctx.irValues.push(p.text);
			ctx.predSlots.set(p, slot);
			return ['search', p.via ?? null];
		}
		case 'similar':
			ctx.cacheable = false;
			return ['similar'];
		case 'period':
			if (p.op !== 'contains' && (p.lo._tag !== 'Lit' || p.hi._tag !== 'Lit')) {
				ctx.cacheable = false;
				return ['period_dynamic'];
			}
			return ['period', p];
		case 'arm':
			return ['arm', p.field, p.path, p.arm, predShape(p.pred, ctx)];
		case 'each':
			return ['each', p.field, p.path, p.q, predShape(p.pred, ctx)];
		case 'one':
			return ['one', p.rel, p.target, predShape(p.pred, ctx)];
		case 'many':
			return ['many', p.rel, p.target, p.q, predShape(p.pred, ctx)];
		default:
			return ['raw', p];
	}
}
function relSelectShape(r: RelSelectIR, ctx: ShapeExtract): unknown {
	return {
		target: r.target,
		targets: r.targets,
		many: r.many,
		order: r.order,
		page: r.page,
		aggregate: r.aggregate,
		where: predShape(r.where, ctx),
		select: selectShape(r.select, ctx),
		targetSelects:
			r.targetSelects === undefined
				? undefined
				: Object.fromEntries(
						Object.entries(r.targetSelects).map(([k, v]) => [k, selectShape(v, ctx)])
					)
	};
}
function selectShape(s: SelectIR, ctx: ShapeExtract): unknown {
	return {
		fields: s.fields,
		whole: s.whole,
		relations: Object.fromEntries(
			Object.entries(s.relations).map(([k, r]) => [k, relSelectShape(r, ctx)])
		)
	};
}
/** The `actor.*` and `today` values a predicate names. */
export const collectPredVars = (p: Pred | undefined, out: Set<string>): void => {
	if (p === undefined) return;
	if (p.t === 'and' || p.t === 'or') {
		for (const part of p.of) collectPredVars(part, out);
	} else if (p.t === 'not') {
		collectPredVars(p.of, out);
	} else if (p.t === 'one' || p.t === 'many' || p.t === 'arm' || p.t === 'each') {
		collectPredVars(p.pred, out);
	} else if (p.t === 'cmp') {
		if (p.arg._tag === 'Var') out.add(p.arg.text);
	} else if (p.t === 'in') {
		if (!argument_list(p.args) && p.args._tag === 'Var') out.add(p.args.text);
	} else if (p.t === 'period') {
		if (p.op === 'contains') {
			if (p.arg._tag === 'Var') out.add(p.arg.text);
		} else {
			if (p.lo._tag === 'Var') out.add(p.lo.text);
			if (p.hi._tag === 'Var') out.add(p.hi.text);
		}
	}
};
/** Read arms as a scope key holds them: a digest equal wherever their predicates are, and the values those name. */
export type ScopeArms = { readonly digest: string; readonly vars: ReadonlySet<string> };
const scopes = new WeakMap<Authority['models'], Map<string, ScopeArms>>();
/**
 * A caller's read arms of a model, for a scope key: those of one query, those of it that reach history, or every
 * query's. Told once for each grant: an authority's grants are compiled once and never altered.
 */
export function scopeArms(
	authority: Authority,
	of: 'query' | 'history' | 'every',
	model: string,
	query: string = DEFAULT_QUERY
): ScopeArms {
	let held = scopes.get(authority.models);
	if (held === undefined) scopes.set(authority.models, (held = new Map()));
	const name = of === 'every' ? `every:${model}` : `${of}:${model}:${query}`;
	const known = held.get(name);
	if (known !== undefined) return known;
	const read = authority.models[model]?.read,
		vars = new Set<string>();
	const where = (arms: readonly Arm[]) =>
		arms.map((arm) => {
			collectPredVars(arm.where, vars);
			return arm.where;
		});
	const paths = (granted: { readonly [path: string]: readonly Arm[] } | undefined) =>
		granted === undefined
			? null
			: Object.fromEntries(Object.entries(granted).map(([path, arms]) => [path, where(arms)]));
	const all =
		of === 'history'
			? where(historyArms(authority, model, query))
			: of === 'query'
				? paths(read?.[query])
				: read === undefined
					? null
					: Object.fromEntries(Object.entries(read).map(([own, granted]) => [own, paths(granted)]));
	const told: ScopeArms = { digest: all === null ? 'none' : sha256_hex(canonical(all)), vars };
	held.set(name, told);
	return told;
}
function scopeSignature(
	cat: Catalog,
	model: string,
	query: string,
	targets: ReadonlySet<string>,
	reader: Reader
): string {
	if (reader.as === 'workspace') return 'workspace';
	if (reader.authority.admin) return 'admin';
	const auth = reader.authority;
	const labelTargets = new Set<string>();
	for (const target of cat.models.get(model)?.label_link?.targets ?? []) labelTargets.add(target);
	for (const m of targets) {
		for (const target of cat.models.get(m)?.label_link?.targets ?? []) labelTargets.add(target);
	}
	let signature = `scoped:root:${model}:${query}=${scopeArms(auth, 'query', model, query).digest}`;
	for (const m of [...targets].sort()) {
		if (labelTargets.has(m)) signature += `,all:${m}=${scopeArms(auth, 'every', m).digest}`;
		else if (m !== model || query !== DEFAULT_QUERY)
			signature += `,def:${m}=${scopeArms(auth, 'query', m).digest}`;
	}
	return signature;
}
export function read_engine(config: ReadEngineConfig): ReadEngine & {
	catalog: Catalog;
	cacheStats: () => { readonly hits: number; readonly misses: number };
} {
	const options = (reader: Reader, bindings: Bindings) =>
		readOptions(reader, bindings, { sources: config.querySources?.sources, approvals, allBytes });
	const sourcesKey =
		config.querySources?.sources === undefined || config.querySources.sources.size === 0
			? ''
			: [...config.querySources.sources.entries()]
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.map(([k, v]) => `${k}=${v}`)
					.join(',');
	// Parameterized SQL plan templates shared across calls and callers that share an effective read policy scope.
	const compiled = new BoundedLru<string, PlanTemplate>(COMPILED_ENTRIES);
	const compiledGets = new BoundedLru<string, GetsTemplate>(COMPILED_ENTRIES);
	let cacheHits = 0,
		cacheMisses = 0;
	// the store refuses a query of a root its caller holds no arm of: the refusal names what the caller holds, logged once
	const unheld = (model: string, query: string, reader: Reader) => (error: FuselageError) => {
		if (
			error.code !== 'forbidden' ||
			reader.as !== 'caller' ||
			reader.authority.admin ||
			grantedArms(reader.authority, model, query) !== undefined
		)
			return Effect.fail(error);
		const logs = config.logs;
		const holds = queriesOf(config.manifest, model).filter(
			(o) => grantedArms(reader.authority, model, o) !== undefined
		);
		const refused = FuselageError.make(
			'forbidden',
			error.phase,
			`${error.message}; the caller holds ${holds.length === 0 ? 'none' : holds.map((o) => `'${o}'`).join(', ')}`,
			error
		);
		if (logs === undefined) return Effect.fail(refused);
		return logs
			.write({
				severity: 'warn',
				event: 'read.refused',
				attributes: { model, output: query, holds }
			})
			.pipe(madeByCaller(reader.authority, uuidv7()), Effect.andThen(Effect.fail(refused)));
	};
	const compile = (cat: Catalog, ir: ReadIR, reader: Reader, bindings: Bindings, probe?: Probe) => {
		if (ir.kind !== 'read' && ir.kind !== 'get' && ir.kind !== 'aggregate' && ir.kind !== 'similar')
			return Effect.fail(
				FuselageError.make('invalid', 'decode', `'${ir.kind}' is not a statement read`)
			);
		const query = ir.query ?? DEFAULT_QUERY;
		const ctx: ShapeExtract = {
			irValues: [],
			predSlots: new Map(),
			cacheable: probe === undefined && ir.kind !== 'similar'
		};
		let shapeObj: unknown = null;
		let computedHash = '';
		let computedLimit: number | 'all' | null = null;
		let cursorValues: readonly (string | null)[] | undefined;
		let rebindInput: RebindInput = {};
		const authority = reader.as === 'caller' ? reader.authority : null;
		const resolve = resolverOf(bindings, authority);
		if (ctx.cacheable) {
			if (ir.kind === 'get') {
				const idField = cat.models.get(ir.model)?.fields.get('id');
				if (idField === undefined || (idField.pg === 'uuid' && !UUID_PATTERN.test(ir.id))) {
					ctx.cacheable = false;
				} else {
					shapeObj = { kind: 'get', select: selectShape(ir.select, ctx), cte: ir.cte ?? null };
					rebindInput = { getId: ir.id, irValues: ctx.irValues, resolve };
				}
			} else if (ir.kind === 'read') {
				if (ir.search !== undefined && /^\/semantic(\s|$)/.test(ir.search)) {
					ctx.cacheable = false;
				} else {
					const { page, total: _total, select: _select, ...rest } = ir;
					computedHash = query_hash(rest);
					let cursorMask: string | null = null;
					if (page._tag === 'Limit' && page.after !== undefined) {
						const checked = validateCursorForQuery(decode_cursor_payload(page.after), computedHash);
						if (!checked.valid) {
							ctx.cacheable = false;
						} else {
							cursorValues = checked.keys;
							cursorMask = checked.nullMask;
						}
					}
					const fetch = computeFetchTake(page, LIMITS.page.all);
					computedLimit = fetch.limit;
					const take = fetch.take;
					shapeObj = {
						kind: 'read',
						select: selectShape(ir.select, ctx),
						where: predShape(ir.where, ctx),
						order: ir.order ?? [],
						first_per: ir.first_per ?? [],
						search: ir.search !== undefined,
						total: ir.total === true,
						pageTag: page._tag,
						cursorMask,
						cte: ir.cte ?? null
					};
					rebindInput = {
						take,
						search: ir.search,
						cursor: cursorValues,
						irValues: ctx.irValues,
						resolve
					};
				}
			} else if (ir.kind === 'aggregate') {
				const grouped = ir.by.length > 0 && ir.page !== undefined;
				let cursorMask: string | null = null;
				let take: number | undefined;
				if (grouped && ir.page !== undefined) {
					const { page, ...rest } = ir;
					computedHash = query_hash(rest);
					if (page._tag === 'Limit' && page.after !== undefined) {
						const checked = validateCursorForQuery(decode_cursor_payload(page.after), computedHash);
						if (!checked.valid) {
							ctx.cacheable = false;
						} else {
							cursorValues = checked.keys;
							cursorMask = checked.nullMask;
						}
					}
					const fetch = computeFetchTake(page, LIMITS.page.all);
					computedLimit = fetch.limit;
					take = fetch.take;
				}
				shapeObj = {
					kind: 'aggregate',
					by: ir.by,
					count: ir.count === true,
					sum: ir.sum ?? [],
					avg: ir.avg ?? [],
					min: ir.min ?? [],
					max: ir.max ?? [],
					where: predShape(ir.where, ctx),
					pageTag: grouped ? (ir.page?._tag ?? null) : null,
					cursorMask
				};
				rebindInput = { take, cursor: cursorValues, irValues: ctx.irValues, resolve };
			}
		}
		if (!ctx.cacheable) {
			cacheMisses++;
			return compileSource(cat, ir, options(reader, bindings), probe).pipe(
				Effect.mapError(from_store),
				Effect.catch(unheld(ir.model, query, reader))
			);
		}
		const targets = readTargets(cat, ir, authority ?? undefined);
		const scopeSig = scopeSignature(cat, ir.model, query, targets, reader);
		const key = `${scopeSig}\u0000${ir.model}\u0000${query}\u0000${bindings.tz}\u0000${approvals.has(ir.model) ? '1' : '0'}\u0000${sourcesKey}\u0000${allBytes}\u0000${reads_i18n(reader) ? '1' : '0'}\u0000${canonical(shapeObj)}`;
		const memo = compiled.get(key);
		if (
			memo !== undefined &&
			(cursorValues === undefined || cursorValues.length === memo.compiled.keys)
		) {
			return rebind_params(memo.specs, rebindInput).pipe(
				Effect.mapError(from_store),
				Effect.flatMap((params) => {
					if (params !== undefined) {
						cacheHits++;
						const rebound: Compiled = {
							...memo.compiled,
							limit: ir.kind === 'get' ? null : computedLimit,
							hash: ir.kind === 'get' ? '' : computedHash,
							sql: { text: memo.compiled.sql.text, params }
						};
						return Effect.succeed(rebound);
					}
					cacheMisses++;
					return compileSource(cat, ir, options(reader, bindings), probe).pipe(
						Effect.mapError(from_store),
						Effect.catch(unheld(ir.model, query, reader))
					);
				})
			);
		}
		cacheMisses++;
		const specs: ParamSpec[] = [];
		let usable = true;
		return compileSource(
			cat,
			ir,
			{
				...options(reader, bindings),
				template: {
					slotOf: (p) => ctx.predSlots.get(p),
					record: (spec) => {
						specs.push(spec);
					},
					unusable: () => {
						usable = false;
					}
				}
			},
			probe
		).pipe(
			Effect.mapError(from_store),
			Effect.catch(unheld(ir.model, query, reader)),
			Effect.tap((statement) =>
				Effect.sync(() => {
					if (usable) compiled.set(key, { compiled: statement, specs });
				})
			)
		);
	};
	const compileGets = (
		cat: Catalog,
		model: string,
		ids: readonly string[],
		select: SelectIR,
		query: string,
		reader: Reader,
		bindings: Bindings
	) => {
		const ctx: ShapeExtract = { irValues: [], predSlots: new Map(), cacheable: true };
		const selShape = selectShape(select, ctx);
		const authority = reader.as === 'caller' ? reader.authority : null;
		const resolve = resolverOf(bindings, authority);
		const targets = readTargets(
			cat,
			{ kind: 'get', model, id: '', select, query },
			authority ?? undefined
		);
		const scopeSig = scopeSignature(cat, model, query, targets, reader);
		const key = `${scopeSig}\u0000${model}\u0000${query}\u0000${bindings.tz}\u0000${approvals.has(model) ? '1' : '0'}\u0000${sourcesKey}\u0000${reads_i18n(reader) ? '1' : '0'}\u0000${canonical(selShape)}`;
		const memo = ctx.cacheable ? compiledGets.get(key) : undefined;
		if (memo !== undefined) {
			return rebind_params(memo.specs, { getsIds: ids, irValues: ctx.irValues, resolve }).pipe(
				Effect.mapError(from_store),
				Effect.flatMap((params) => {
					if (params !== undefined) {
						cacheHits++;
						return Effect.succeed<Sql>({ text: memo.text, params });
					}
					cacheMisses++;
					return compileSourceGets(cat, model, ids, select, options(reader, bindings), query).pipe(
						Effect.mapError(from_store),
						Effect.catch(unheld(model, query, reader))
					);
				})
			);
		}
		cacheMisses++;
		const specs: ParamSpec[] = [];
		let usable = ctx.cacheable;
		return compileSourceGets(
			cat,
			model,
			ids,
			select,
			{
				...options(reader, bindings),
				template: {
					slotOf: (p) => ctx.predSlots.get(p),
					record: (spec) => {
						specs.push(spec);
					},
					unusable: () => {
						usable = false;
					}
				}
			},
			query
		).pipe(
			Effect.mapError(from_store),
			Effect.catch(unheld(model, query, reader)),
			Effect.tap((statement) =>
				Effect.sync(() => {
					if (usable) compiledGets.set(key, { text: statement.text, specs });
				})
			)
		);
	};
	const cat = catalog_of(config.manifest);
	// a request opens only on a model today's grants route, or one an earlier release's request still holds
	const approvals = new Set(approvable(config.manifest, cat));
	const allBytes = config.allBytes ?? LIMITS.page.allBytes;
	const plan = Effect.fn('Fuselage.plan')(function* (
		ir: ReadIR,
		reader: Reader,
		bindings: Bindings,
		from: Entry
	): Effect.fn.Return<Plan, EngineError> {
		if (config.ready !== undefined) yield* config.ready;
		for (const model of config.held ?? []) approvals.add(model);
		if (ir.kind === 'request' || ir.kind === 'history')
			return yield* FuselageError.make(
				'internal',
				'decode',
				ir.kind === 'request'
					? 'a read request is answered by its roots'
					: 'history reads are answered together'
			);
		if (
			ir.kind === 'transcript' ||
			ir.kind === 'inbox' ||
			ir.kind === 'conversations' ||
			ir.kind === 'runs' ||
			ir.kind === 'approvals'
		) {
			const d = config.delegate?.[ir.kind];
			if (d === undefined)
				return yield* FuselageError.make(
					'unsupported',
					'decode',
					`this host answers no '${ir.kind}' read`
				);
			return { _tag: 'answer', answer: d(ir, reader, bindings, from) };
		}
		if (
			(ir.kind === 'read' && computeFetchTake(ir.page, LIMITS.page.all).emptyShortCircuit) ||
			(ir.kind === 'similar' && ir.limit === 0)
		)
			return { _tag: 'answer', answer: Effect.succeed({ rows: [], next: null }) };
		// `$similar` in a predicate: every distinct (model, text) embedded once, together, before the statement
		if (
			(ir.kind === 'read' || ir.kind === 'aggregate' || ir.kind === 'similar') &&
			ir.where !== undefined &&
			JSON.stringify(ir.where).includes('"t":"similar"')
		) {
			const embed = config.embed;
			if (embed === undefined)
				return yield* FuselageError.make(
					'unavailable',
					'facility',
					'this host embeds no text: $similar is unavailable'
				);
			const probes = new Map<string, Effect.Effect<readonly number[], EngineError>>();
			const walk = (p: Pred, c: string): void => {
				if (p.t === 'and' || p.t === 'or') p.of.forEach((x) => walk(x, c));
				else if (p.t === 'not') walk(p.of, c);
				else if (p.t === 'one' || p.t === 'many') walk(p.pred, p.target);
				else if (p.t === 'similar' && !probes.has(`${c}\n${p.to}`))
					probes.set(`${c}\n${p.to}`, embed(c, p.to));
			};
			walk(ir.where, ir.model);
			const vectors = new Map(
				yield* Effect.all(
					[...probes].map(
						Effect.fnUntraced(function* ([k, v]: [
							string,
							Effect.Effect<readonly number[], EngineError>
						]) {
							return [k, yield* v] as const;
						})
					),
					{ concurrency: 'unbounded' }
				)
			);
			const put = (p: Pred, c: string): Pred => {
				if (p.t === 'and' || p.t === 'or') return { ...p, of: p.of.map((x) => put(x, c)) };
				if (p.t === 'not') return { ...p, of: put(p.of, c) };
				if (p.t === 'one' || p.t === 'many') return { ...p, pred: put(p.pred, p.target) };
				if (p.t !== 'similar') return p;
				const vector = vectors.get(`${c}\n${p.to}`);
				if (vector === undefined)
					throw FuselageError.make(
						'corrupt',
						'decode',
						'The similarity predicate has no embedding.'
					);
				return { ...p, vector };
			};
			const predicate = ir.where,
				model = ir.model;
			const where = yield* Effect.try({
				try: () => put(predicate, model),
				catch: (error) =>
					error instanceof FuselageError
						? error
						: FuselageError.make(
								'corrupt',
								'decode',
								'The similarity predicate did not assemble.',
								error
							)
			});
			ir = { ...ir, where };
		}
		// `/semantic <text>` and `similar(c, { to })` over `search.semantic`
		const embed = Effect.fnUntraced(function* (text: string) {
			if (
				(yield* exposure_of(cat, ir.model).pipe(Effect.mapError(from_store))).model.semantic ===
				undefined
			)
				return yield* FuselageError.make(
					'invalid',
					'decode',
					`'${ir.model}' declares no search.semantic`
				);
			if (config.embed === undefined)
				return yield* FuselageError.make(
					'unavailable',
					'facility',
					'this host embeds no text: semantic search is unavailable'
				);
			return yield* config.embed(ir.model, text);
		});
		if (ir.kind === 'read' && ir.search !== undefined && /^\/semantic(\s|$)/.test(ir.search)) {
			const text = ir.search.replace(/^\/semantic\s*/, '');
			if (text === '')
				return yield* FuselageError.make(
					'invalid',
					'decode',
					'/semantic needs something to search for'
				);
			return {
				_tag: 'compiled',
				compiled: yield* compile(cat, ir, reader, bindings, {
					field: SEMANTIC,
					vector: yield* embed(text),
					take: 0
				})
			};
		}
		if (ir.kind === 'similar' && ir.index === SEMANTIC) {
			const to = yield* decodeSemanticInput(ir.input).pipe(
				Effect.mapError(() =>
					FuselageError.make(
						'invalid_input',
						'decode',
						'search.semantic takes text or { record: { id } }'
					)
				)
			);
			return {
				_tag: 'compiled',
				compiled: yield* compile(
					cat,
					ir,
					reader,
					bindings,
					typeof to === 'string'
						? { field: SEMANTIC, vector: yield* embed(to), take: ir.limit }
						: { field: SEMANTIC, vector: [], from: to.record.id, take: ir.limit }
				)
			};
		}
		if (ir.kind !== 'similar')
			return { _tag: 'compiled', compiled: yield* compile(cat, ir, reader, bindings) };
		const bodies = config.index?.(ir.model, ir.index, bindings);
		const spec = config.manifest.models[ir.model]?.search?.indexes?.[ir.index];
		if (bodies === undefined || spec === undefined)
			return yield* FuselageError.make(
				'invalid',
				'decode',
				`'${ir.model}' has no search index '${ir.index}'`
			);
		const decoded = decodeInput(spec.input, ir.input, config.manifest.custom_fields ?? {});
		if (!decoded.ok)
			return yield* FuselageError.make(
				'invalid_input',
				'decode',
				decoded.problems.map((problem) => `${problem.path}: ${problem.message}`).join('; ')
			);
		const input = decoded.value;
		const probe = yield* bodies.probe(input, decoded.custom ?? []);
		const candidates =
			bodies.rerank === undefined
				? 1
				: ((yield* exposure_of(cat, ir.model).pipe(Effect.mapError(from_store))).model.indexes[
						ir.index
					]?.candidates ?? 4);
		const take = ir.limit * candidates;
		if (take > LIMITS.page.max)
			return yield* too_large(
				`the search asks the index for ${take} rows (limit × candidates ≤ ${LIMITS.page.max})`
			);
		const w: Pred | undefined =
			probe.where === undefined
				? undefined
				: yield* read_where(cat, ir.model, probe.where).pipe(Effect.mapError(from_store));
		// a rerank measures the row as its query shows it: a narrowed select is widened for it and narrowed back after
		const selected = bodies.rerank === undefined ? undefined : ir.select;
		const want = selected?.fields ?? null;
		const c = yield* exposure_of(cat, ir.model).pipe(Effect.mapError(from_store));
		const wide =
			selected === undefined || want === null
				? ir
				: {
						...ir,
						select: {
							...selected,
							fields: [
								...new Set([
									...want,
									...(reader.as === 'caller'
										? query_fields(query_of(cat, ir.model, ir.query ?? DEFAULT_QUERY)?.root ?? c)
										: stored_fields(c.model))
								])
							]
						}
					};
		return {
			_tag: 'compiled',
			compiled: yield* compile(cat, wide, reader, bindings, {
				field: ir.index,
				vector: probe.vector,
				...(w === undefined ? {} : { where: w }),
				take
			}),
			similar: {
				bodies,
				input,
				limit: ir.limit,
				...(selected === undefined || want === null
					? {}
					: {
							keep: new Set([
								'id',
								'$distance',
								'$approval',
								'$i18n',
								...want,
								...Object.keys(selected.relations)
							])
						})
			}
		};
	});
	const finish = Effect.fn('Fuselage.finish')(function* (
		p: CompiledPlan,
		ir: ReadIR,
		rows: readonly {
			readonly [c: string]: Json;
		}[]
	) {
		const c = p.compiled;
		const counted = total_of(rows.map((r) => r['j'] ?? null));
		const total = counted.total === undefined ? {} : { total: counted.total };
		const answered = counted.rows.filter(isRow);
		// the database stopped at the read's byte budget (`budgeted`): the marker is no row
		const over = answered.at(-1)?.[OVER] === true;
		const js = over ? answered.slice(0, -1) : answered;
		const of = 'model' in ir ? ` of ${String(ir.model)}` : '';
		yield* checkedRead(() => armsFit(ir, js));
		if (c.kind === 'one' || c.kind === 'agg') return js[0] ?? null;
		if (ir.kind === 'similar' && over)
			return yield* too_large(`the search${of} is larger than ${allBytes} bytes`);
		if (ir.kind === 'similar' && p.similar === undefined) return { rows: js, next: null }; // search.semantic: nearest first, already limited
		if (p.similar !== undefined) {
			const { bodies, input, limit, keep } = p.similar;
			if (bodies.rerank === undefined) return { rows: js.slice(0, limit), next: null };
			const scores = yield* bodies.rerank(input, js);
			// scored rows ascending; an `undefined` score keeps index order behind them (stable sort)
			const order = js
				.map((row, i) => ({ row, s: scores[i] ?? Infinity }))
				.sort((x, y) => x.s - y.s);
			const ranked = order
				.slice(0, limit)
				.map((x) =>
					keep === undefined
						? x.row
						: Object.fromEntries(Object.entries(x.row).filter(([k]) => keep.has(k)))
				);
			return { rows: ranked, next: null };
		}
		if (c.limit === null)
			return yield* FuselageError.make('corrupt', 'decode', 'The paged read has no limit.');
		const finalized = finalizePagedRows({
			limit: c.limit,
			rowCount: js.length,
			overBudget: over,
			allCap: LIMITS.page.all
		});
		if (finalized.kind === 'error_all_rows')
			return yield* too_large(`the read${of} matches more than ${LIMITS.page.all} rows; page it`);
		if (finalized.kind === 'error_all_bytes')
			return yield* too_large(`the read${of} is larger than ${allBytes} bytes; page it`);
		if (finalized.kind === 'error_single_row_too_large')
			return yield* too_large(
				`a row${of} is larger than ${LIMITS.crossingBytes} bytes; \`omit\` the fields it does not need`
			);
		if (c.limit === 'all') return { rows: js, next: null, ...total };
		const page = js.slice(0, finalized.emitCount);
		const last = page.at(-1);
		const next =
			finalized.emitCursor && last !== undefined
				? encode_cursor(
						c.hash,
						yield* decodeCursorKey(last['$k']).pipe(
							Effect.mapError(() =>
								FuselageError.make('corrupt', 'decode', 'A paged row has no cursor key.')
							)
						)
					)
				: null;
		return { rows: page.map(({ $k: _, ...row }) => row), next, ...total };
	});
	/** This engine over the stored rows without what waits for approval; `undefined` when nothing does. */
	const withoutHeld = Effect.fnUntraced(function* () {
		const held = [...(yield* heldModels(config.db))].filter((model) => cat.models.has(model));
		if (held.length === 0) return undefined;
		const named = held.map((model, index) => [model, `__fuselage_approved_${index}`] as const);
		const ctes = named.map(([model, source]) => approved_source(cat, model, source));
		// Apply the CTEs ahead of `config.db.read` so `SqlReadCapture` records self-contained SQL for read-guard re-digests.
		return read_engine({
			...config,
			querySources: { sources: new Map([...(config.querySources?.sources ?? []), ...named]) },
			db: {
				...config.db,
				read: (statements) =>
					config.db.read(statements.map((statement) => with_ctes(statement, ctes)))
			}
		});
	});
	const run: ReadEngine['run'] = Effect.fn('Fuselage.read')(function* (
		batch: readonly ReadIR[],
		reader: Reader,
		bindings: Bindings,
		from: Entry = 'Client'
	) {
		// a read request is its roots' reads, all in this one round trip, answered keyed by root
		if (batch.some((ir) => ir.kind === 'request')) {
			const act = batch
				.flatMap((ir) => (ir.kind === 'request' ? ir.roots : []))
				.find(
					(r) =>
						selectReadVisibilityMode({
							prospective: 'read' in r && r.prospective === true,
							approved: 'read' in r && r.approved === true,
							inWriteCallback: false,
							hasHeldModels: false
						}) === 'invalid_prospective_outside_callback'
				);
			if (act !== undefined)
				return yield* FuselageError.make(
					'invalid',
					'decode',
					`'${act.root}': as_of 'write' reads only in a write callback`
				);
			type Part = { readonly ir: ReadIR; readonly approved: boolean };
			const asked = batch.flatMap((ir): readonly Part[] =>
				ir.kind === 'request'
					? ir.roots.flatMap((r): readonly Part[] =>
							'read' in r
								? [{ ir: r.read, approved: r.approved === true }]
								: r.as_of.map((fold) => ({ ir: fold, approved: false }))
						)
					: [{ ir, approved: false }]
			);
			const asksApproved = asked.some(({ approved }) => approved);
			const settled = asksApproved ? yield* withoutHeld() : undefined;
			const settles = (part: Part) =>
				selectReadVisibilityMode({
					prospective: false,
					approved: part.approved,
					inWriteCallback: false,
					hasHeldModels: settled !== undefined
				}) === 'approved';
			const [stored, approved] = yield* Effect.all(
				[
					run(
						asked.flatMap((part) => (settles(part) ? [] : [part.ir])),
						reader,
						bindings,
						from
					),
					settled === undefined
						? Effect.succeed<readonly Json[]>([])
						: settled
								.run(
									asked.flatMap((part) => (settles(part) ? [part.ir] : [])),
									reader,
									bindings,
									from
								)
								// a snapshot is kept by its read, and the same read of the stored rows keeps its own
								.pipe(Effect.provideService(ReadSnapshots, undefined))
				],
				{ concurrency: 'unbounded' }
			);
			let storedAt = 0,
				approvedAt = 0;
			const values = asked.map((part) =>
				settles(part) ? approved[approvedAt++] : stored[storedAt++]
			);
			let at = 0;
			const next = (): Json => {
				const value = values[at++];
				if (value === undefined)
					throw FuselageError.make(
						'corrupt',
						'decode',
						'The read request returned no root answer.'
					);
				return value;
			};
			return yield* Effect.try({
				try: () =>
					batch.map((ir): Json => {
						if (ir.kind !== 'request') return next();
						const answers = ir.roots.map((r): readonly [string, Json] => {
							if ('read' in r) {
								const value = next();
								if (
									Predicate.isObject(value) &&
									checkStrictRootBounds({
										strict: r.strict === true,
										total: typeof value['total'] === 'number' ? value['total'] : undefined,
										hasNext: value['next'] !== null && value['next'] !== undefined,
										maxPageLimit: LIMITS.page.max
									})
								)
									throw too_large(
										`'${r.root}' matches more than ${LIMITS.page.max} rows or exceeds the single-read byte cap; specify limit or use batched ctx.query.<model>(read, onBatch)`
									);
								return [r.root, value];
							}
							const keep = r.fields === undefined ? undefined : new Set(['id', ...r.fields]);
							const rows = r.as_of.flatMap((): Json[] => {
								const row = next();
								if (!Predicate.isObject(row)) return [];
								return [
									keep === undefined
										? row
										: Object.fromEntries(Object.entries(row).filter(([k]) => keep.has(k)))
								];
							});
							return [r.root, { rows, next: null, total: rows.length }];
						});
						const [only] = answers;
						return ir.one === true && only !== undefined ? only[1] : Object.fromEntries(answers);
					}),
				catch: (error) =>
					error instanceof FuselageError
						? error
						: FuselageError.make('corrupt', 'decode', 'The read request did not assemble.', error)
			});
		}
		if (config.ready !== undefined) yield* config.ready;
		for (const model of config.held ?? []) approvals.add(model);
		const deps = yield* ReadDeps;
		if (deps !== undefined)
			for (const ir of batch)
				for (const model of readTargets(
					cat,
					ir,
					reader.as === 'caller' ? reader.authority : undefined
				))
					deps.add(model);
		const distinct = new Map<string, ReadIR>();
		const keys = batch.map((ir) => {
			const key = JSON.stringify(ir);
			if (!distinct.has(key)) distinct.set(key, ir);
			return key;
		});
		const unique = [...distinct.keys()];
		const irs = [...distinct.values()];
		// `get`s of one shape merge into one lateral statement
		const merged = new Map<
			number,
			{
				s: number;
				n: number;
			}
		>();
		const mergedSql: Sql[] = [];
		const gets = irs.flatMap((ir, i) =>
			ir.kind === 'get' && ir.cte === undefined ? [[ir, i] as const] : []
		);
		for (const g of Map.groupBy(gets, ([ir]) =>
			JSON.stringify([ir.model, ir.select, ir.query])
		).values()) {
			const first = g[0];
			if (g.length < 2 || first === undefined) continue;
			mergedSql.push(
				composable(
					printed(
						yield* compileGets(
							cat,
							first[0].model,
							g.map(([ir]) => ir.id),
							first[0].select,
							first[0].query ?? DEFAULT_QUERY,
							reader,
							bindings
						)
					)
				)
			);
			g.forEach(([, i], n) => merged.set(i, { s: mergedSql.length - 1, n }));
		}
		// history reads of one model, query and fold are one read of every record they name
		const histories = new Map<number, Effect.Effect<Json, EngineError>>();
		for (const g of Map.groupBy(
			irs.flatMap((ir, i) => (ir.kind === 'history' ? [[ir, i] as const] : [])),
			([ir]) => JSON.stringify([ir.model, ir.query, ir.full, ir.view])
		).values()) {
			const first = g[0];
			if (first === undefined) continue;
			const { model, query, full, view } = first[0];
			const folded = yield* Effect.cached(
				read_histories(
					config.db,
					config.manifest,
					{ model, query, full, view, records: g.map(([ir]) => ({ id: ir.id, at: ir.at })) },
					reader,
					bindings
				)
			);
			g.forEach(([, i], n) =>
				histories.set(
					i,
					Effect.flatMap(folded, (answers) => {
						const answer = answers[n];
						return answer === undefined
							? Effect.fail(
									FuselageError.make('corrupt', 'decode', 'The history read answered no record.')
								)
							: Effect.succeed(answer);
					})
				)
			);
		}
		// probes first (they may cross into the guest), then one round trip for every statement
		const plans = yield* Effect.all(
			irs.map((ir, k): Effect.Effect<Plan, EngineError> => {
				const at = merged.get(k),
					history = histories.get(k);
				return at !== undefined
					? Effect.succeed<Plan>({ _tag: 'merged', at })
					: history !== undefined
						? Effect.succeed<Plan>({ _tag: 'answer', answer: history })
						: plan(ir, reader, bindings, from);
			}),
			{ concurrency: 'unbounded' }
		);
		const statements: Sql[] = plans.flatMap((p) =>
			p._tag === 'compiled' ? [composable(printed(p.compiled.sql))] : []
		);
		const ctes = plans.flatMap((p, k) =>
			p._tag === 'compiled'
				? [((ir) => (ir !== undefined && 'cte' in ir ? ir.cte : undefined))(irs[k])]
				: []
		);
		const base = statements.length;
		statements.push(...mergedSql);
		const snapshots = yield* ReadSnapshots;
		const snapshotIndex =
			snapshots !== undefined && statements.length > 0 ? statements.length : undefined;
		if (snapshotIndex !== undefined)
			statements.push({ text: 'SELECT pg_current_snapshot()::text AS snapshot', params: [] });
		const results =
			statements.length === 0 ? [] : yield* read_composed(config.db, statements, ctes);
		if (snapshotIndex !== undefined && snapshots !== undefined) {
			const result = results[snapshotIndex];
			if (result === undefined)
				return yield* FuselageError.make(
					'corrupt',
					'decode',
					'The read batch returned no snapshot.'
				);
			const value = yield* decodeValue(Schema.String, result);
			const snapshot = yield* Effect.try({
				try: () => readSnapshot(value),
				catch: (error) =>
					error instanceof FuselageError
						? error
						: FuselageError.make('corrupt', 'decode', 'The read snapshot did not decode.', error)
			});
			for (const [index, ir] of irs.entries()) {
				const p = plans[index];
				if (p !== undefined && (p._tag === 'compiled' || p._tag === 'merged'))
					snapshots.set(JSON.stringify(ir), snapshot);
			}
		}
		let i = 0;
		// each grouped statement's rows by id: a get of an id it did not find reads `null`
		const found = yield* Effect.forEach(mergedSql.keys(), (s) => {
			const result = results[base + s];
			return result === undefined
				? Effect.fail(
						FuselageError.make('corrupt', 'decode', 'The grouped get returned no answer.')
					)
				: decodeFoundRows(result.rows).pipe(
						Effect.map((rows) => new Map(rows.map(({ j }) => [j.id, j] as const))),
						Effect.mapError((error) =>
							FuselageError.make(
								'corrupt',
								'decode',
								'The grouped get returned an invalid row.',
								error
							)
						)
					);
		});
		const answers = yield* Effect.all(
			plans.map(
				Effect.fnUntraced(function* (p: Plan, k: number) {
					const ir = irs[k];
					if (ir === undefined)
						return yield* FuselageError.make('corrupt', 'decode', 'The read plan has no source.');
					return yield* Effect.gen(function* () {
						if (p._tag === 'answer') return yield* p.answer;
						if (p._tag === 'compiled') {
							const result = results[i++];
							if (result === undefined)
								return yield* FuselageError.make(
									'corrupt',
									'decode',
									'The read returned no statement answer.'
								);
							return yield* finish(p, ir, result.rows);
						}
						if (ir.kind !== 'get')
							return yield* FuselageError.make('corrupt', 'decode', 'A grouped read is no get.');
						const j = found[p.at.s]?.get(ir.id) ?? null;
						yield* checkedRead(() => armsFit(ir, j === null ? [] : [j]));
						return j;
					}).pipe(
						Effect.catch((e) =>
							Effect.gen(function* () {
								// a keyed read's member names itself in its cap (`ctx.read({ … })`)
								const member =
									'member' in ir && typeof ir.member === 'string' ? ir.member : undefined;
								return yield* Effect.fail(
									member === undefined || !(e instanceof FuselageError)
										? e
										: FuselageError.make(e.code, e.phase, `member '${member}': ${e.message}`, e)
								);
							})
						)
					);
				})
			),
			{ concurrency: 'unbounded' }
		);
		// every reader's root rows carry `$sync` and the open request holding them as `$approval`
		const rowsOf = (ir: ReadIR | undefined, answer: Json | undefined): readonly Json[] =>
			ir === undefined ||
			answer === undefined ||
			answer === null ||
			(ir.kind !== 'get' && ir.kind !== 'read' && ir.kind !== 'similar')
				? []
				: ir.kind === 'get'
					? [answer]
					: Predicate.isObject(answer) && jsonArray(answer['rows'])
						? answer['rows']
						: [];
		const records = (rows: readonly Json[]) =>
			rows.filter((row) => Predicate.isObject(row)).filter((row) => typeof row['id'] === 'string');
		// `$sync` summarizes each sync's latest state per connection: failure before pending before acknowledged; the
		// batch's records in one statement. Delivery status is advisory: read outside any read guard, so a delivery never
		// invalidates a business read.
		const states = yield* syncState(
			config.manifest,
			config.db,
			new Map(
				Array.from(
					Map.groupBy(
						answers.flatMap((answer, index) => {
							const ir = irs[index];
							return ir === undefined ||
								(ir.kind !== 'get' && ir.kind !== 'read' && ir.kind !== 'similar')
								? []
								: records(rowsOf(ir, answer)).map((row) => ({
										model: ir.model,
										id: String(row['id'])
									}));
						}),
						(record) => record.model
					),
					([model, own]) => [model, own.map((record) => record.id)] as const
				)
			)
		).pipe(Effect.provideService(SqlReadCapture, undefined));
		const exposed = yield* Effect.all(
			answers.map(
				Effect.fnUntraced(function* (answer: Json, index: number) {
					const ir = irs[index];
					if (ir === undefined)
						return yield* FuselageError.make('corrupt', 'decode', 'The answer has no source read.');
					if ((ir.kind !== 'get' && ir.kind !== 'read' && ir.kind !== 'similar') || answer === null)
						return answer;
					const rows = rowsOf(ir, answer);
					const synced = states.get(ir.model);
					// the statement read the open request holding each row as a raw `$approval` (sql.ts `root`)
					const named = approvals.has(ir.model);
					if (synced === undefined && !named) return answer;
					const held = new Map<string, RowApproval>();
					if (named)
						for (const row of records(rows))
							if (row['$approval'] != null)
								held.set(String(row['id']), yield* rowApproval(row['$approval']));
					const attach = (row: Json): Json => {
						if (!Predicate.isObject(row) || typeof row['id'] !== 'string') return row;
						const { $approval: _, ...rest } = row;
						const approval = held.get(row['id']);
						return {
							...rest,
							...(synced === undefined ? {} : { $sync: synced.get(row['id']) ?? {} }),
							...(approval === undefined ? {} : { $approval: approval })
						};
					};
					return ir.kind === 'get'
						? attach(answer)
						: Predicate.isObject(answer)
							? { ...answer, rows: rows.map(attach) }
							: answer;
				})
			),
			{ concurrency: 'unbounded' }
		);
		const out: Json[] = [];
		for (const key of keys) {
			const answer = exposed[unique.indexOf(key)];
			if (answer === undefined)
				return yield* FuselageError.make('corrupt', 'decode', 'The read batch returned no answer.');
			out.push(answer);
		}
		return out;
	});
	return {
		catalog: cat,
		run,
		cacheStats: () => ({ hits: cacheHits, misses: cacheMisses })
	};
}
/**
 * A batch's composable statements as one statement. Each one's rows fold into one JSON array text beside its ordinal: a
 * printed read's rows (`printed`, each one JSON text) joined as they are, any other's each row as its `to_jsonb`; so N
 * reads cost one statement and one snapshot, and every answer is parsed once, here. Any other statement rides the same
 * round trip as itself. Placeholders are renumbered into one parameter list (compiled reads bind only `$n`
 * placeholders; their literals hold no `$<digit>`); past the bind cap or the sub-select cap the batch continues in a
 * further statement of the same round trip. A keyed read's members (`ctes`) are named CTEs, so a later member's `MemberRef` reads an earlier one
 * inside the statement.
 */
export const read_composed = Effect.fn('Fuselage.read_composed')(function* (
	db: TenantDb,
	statements: readonly Sql[],
	ctes: readonly (string | undefined)[] = []
) {
	const corrupt = (message: string) => Effect.fail(DbError.make('22P02', message));
	/** A printed read's rows, each its JSON parsed: the answer decoded as one value. */
	const parsed = (rows: readonly unknown[]) =>
		decodePrintedRows(rows).pipe(
			Effect.mapError((error) =>
				DbError.make('22P02', `A read row is not its JSON: ${error.message}`)
			)
		);
	const named = ctes.some((name) => name !== undefined);
	const folded = statements.flatMap((s, i) =>
		isComposable(s) || ctes[i] !== undefined ? [i] : []
	);
	if (folded.length < 2 && !named) {
		const result = yield* db.read(statements);
		if (result.length !== statements.length || result.some((row) => row === undefined))
			return yield* corrupt('The read batch returned an incomplete answer.');
		const answers: Rows[] = [];
		for (const [index, rows] of result.entries()) {
			const statement = statements[index];
			answers.push(
				statement !== undefined && isPrinted(statement)
					? { rows: yield* parsed(rows.rows), affected: rows.affected }
					: rows
			);
		}
		return answers;
	}
	const composed: Sql[] = [];
	let withs: string[] = [],
		parts: string[] = [],
		params: Json[] = [],
		selects = 0;
	const flush = () => {
		if (parts.length > 0)
			composed.push(
				composable({
					text: `${withs.length === 0 ? '' : `WITH ${withs.join(',\n')}\n`}${parts.join('\nUNION ALL\n')}`,
					params
				})
			);
		withs = [];
		parts = [];
		params = [];
		selects = 0;
	};
	for (const m of folded) {
		const s = statements[m];
		if (s === undefined) return yield* corrupt('The composed read has no source statement.');
		// one statement while any member is named: a reference never straddles two
		const weight = s.text.split('(SELECT ').length - 1;
		if (
			!named &&
			parts.length > 0 &&
			(params.length + s.params.length > LIMITS.statement.params ||
				selects + weight > LIMITS.statement.selects)
		)
			flush();
		selects += weight;
		const offset = params.length;
		const text =
			offset === 0
				? s.text
				: s.text.replace(/\$(\d+)/g, (_, n: string) => `$${Number(n) + offset}`);
		const name = ctes[m];
		if (name !== undefined) withs.push(`${q(name)} AS (${text})`);
		const from = name === undefined ? `(${text})` : q(name);
		parts.push(
			`SELECT ${m} AS m, (SELECT ${isPrinted(s) ? `'[' || coalesce(string_agg(coalesce(s.j, 'null'), ', '), '') || ']'` : `coalesce(jsonb_agg(to_jsonb(s)), '[]'::jsonb)::text`} FROM ${from} s) AS j`
		);
		params.push(...s.params);
	}
	flush();
	const others = statements.flatMap((s, i) => (folded.includes(i) ? [] : [[i, s] as const]));
	const res = yield* db.read([...composed, ...others.map(([, s]) => s)]);
	if (res.length !== composed.length + others.length)
		return yield* corrupt('The composed read returned the wrong number of answers.');
	const out: Rows[] = [];
	for (const result of res.slice(0, composed.length)) {
		if (result === undefined)
			return yield* corrupt('The composed read returned no statement answer.');
		for (const row of result.rows) {
			const decoded = yield* decodeComposedRow(row).pipe(
				Effect.mapError((error) =>
					DbError.make('22P02', `The composed read answer is invalid: ${error.message}`)
				)
			);
			const statement = statements[decoded.m];
			if (statement === undefined)
				return yield* corrupt('The composed read answer is out of bounds.');
			if (out[decoded.m] !== undefined)
				return yield* corrupt('The composed read returned a duplicate answer.');
			const rows = isPrinted(statement)
				? decoded.j.map((j) => ({ j }))
				: yield* decodeRecords(decoded.j).pipe(
						Effect.mapError((error) =>
							DbError.make('22P02', `A composed row is no record: ${error.message}`)
						)
					);
			out[decoded.m] = { rows, affected: rows.length };
		}
	}
	for (const [n, [i, statement]] of others.entries()) {
		const result = res[composed.length + n];
		if (result === undefined) return yield* corrupt('The read returned no statement answer.');
		out[i] = isPrinted(statement)
			? { rows: yield* parsed(result.rows), affected: result.affected }
			: result;
	}
	const answers: Rows[] = [];
	for (const index of statements.keys()) {
		const result = out[index];
		if (result === undefined)
			return yield* corrupt('The composed read omitted a statement answer.');
		answers.push(result);
	}
	return answers;
});
/** This allocation belongs to one act; cache failures as well as successful first answers. */
export const memo_reads = Effect.fn('Fuselage.memo_reads')(function* (db: TenantDb) {
	const statements = new Map<string, Sql>();
	const cache = yield* Cache.make({
		capacity: Infinity,
		lookup: (key: string) => {
			const statement = statements.get(key);
			if (statement === undefined) return Effect.die('memo_reads: missing registered statement');
			return Effect.gen(function* () {
				const rows = yield* db.read([statement]);
				const row = rows[0];
				if (rows.length !== 1 || row === undefined)
					return yield* Effect.fail(
						DbError.make('22P02', 'The memoized read returned no statement answer.')
					);
				return row;
			});
		}
	});
	// only the read path is memoized: every other member stays the caller's own (same function identity)
	return {
		...db,
		read: (batch: readonly Sql[]) =>
			Effect.forEach(
				batch,
				(statement) => {
					const key = JSON.stringify([statement.text, statement.params]);
					if (!statements.has(key)) statements.set(key, statement);
					return Cache.get(cache, key);
				},
				{ concurrency: 'unbounded' }
			)
	};
});
class CoalescedRead extends Request.Class<
	{
		statements: readonly Sql[];
	},
	readonly Rows[],
	DbError
> {}
/**
 * Same-macrotask reads cross once; participants synchronize concurrent act steps, each ending its part with `done`.
 * `join` counts the participants of a next part, once every part before it is done.
 */
export const coalescing = Effect.fn('Fuselage.coalescing')(function* (
	db: TenantDb,
	participants?: number
) {
	const ready = yield* Latch.make();
	let active = participants ?? 0;
	let waiting: ReadonlySet<Request.Entry<CoalescedRead>> | undefined;
	const resolver = RequestResolver.makeWith<CoalescedRead>({
		batchKey: () => undefined,
		delay:
			participants === undefined
				? Effect.callback<void>((resume) => {
						const scheduled = setTimeout(() => resume(Effect.void), 0);
						return Effect.sync(() => clearTimeout(scheduled));
					})
				: ready.await,
		collectWhile: (entries) => {
			waiting = entries;
			return participants === undefined || entries.size < active;
		},
		runAll: Effect.fn('Fuselage.coalescedRead')(function* (
			entries: readonly [Request.Entry<CoalescedRead>, ...Request.Entry<CoalescedRead>[]]
		) {
			waiting = undefined;
			yield* ready.close;
			const rows = yield* read_composed(
				db,
				entries.flatMap((entry) => entry.request.statements)
			);
			let at = 0;
			for (const entry of entries)
				yield* Request.succeed(entry, rows.slice(at, (at += entry.request.statements.length)));
		})
	});
	const memoized = {
		...db,
		read: (statements: readonly Sql[]) =>
			statements.length === 0
				? Effect.succeed([])
				: Effect.request(new CoalescedRead({ statements }), resolver)
	};
	return {
		...memoized,
		done: Effect.gen(function* () {
			active--;
			if (waiting !== undefined && waiting.size >= active) yield* ready.open;
		}),
		join: (count: number) =>
			Effect.sync(() => {
				active += count;
			})
	};
});
/** A many-relation arm asked for `all` holds at most `LIMITS.page.relationArm` rows, at any depth. */
function armsFit(
	ir: ReadIR,
	rows: readonly {
		[k: string]: Json;
	}[]
): void {
	const select =
		ir.kind === 'read' || ir.kind === 'get' || ir.kind === 'similar' ? ir.select : undefined;
	if (select === undefined) return;
	const walk = (
		sel: SelectIR,
		rs: readonly {
			[k: string]: Json;
		}[]
	) => {
		for (const [rel, r] of Object.entries(sel.relations))
			for (const row of rs) {
				const v = row[rel];
				const list = (
					r.many ? (jsonArray(v) ? v : []) : v === null || v === undefined ? [] : [v]
				).filter((value) => Predicate.isObject(value));
				if (
					r.many &&
					r.page !== undefined &&
					r.page._tag === 'All' &&
					list.length > LIMITS.page.relationArm
				)
					throw too_large(
						`relation '${rel}' holds more than ${LIMITS.page.relationArm} rows; state a limit`
					);
				for (const item of list) {
					const target = typeof item.model === 'string' ? item.model : r.target;
					walk(r.targetSelects?.[target] ?? r.select, [item]);
				}
			}
	};
	walk(select, rows);
}
/** The host's one wire edge: every decode refusal is `invalid`. */
export const lower_read = Effect.fn('Fuselage.lower_read')(function* (
	m: EngineManifest,
	member: string,
	args: readonly Json[]
): Effect.fn.Return<ReadIR, FuselageError> {
	if (!storable(args))
		return yield* FuselageError.make(
			'invalid',
			'decode',
			'A read holds a character no stored value can: a NUL or an unpaired surrogate.'
		);
	return yield* decodeRead(catalog_of(m), member, args).pipe(
		Effect.mapError((error) => FuselageError.make('invalid', 'decode', error.message, error))
	);
});

/**
 * Records as the caller's generic views read them, in `refs` order, every one in one crossing: each through the first
 * query it holds that reads the row, its view query (`default` when held) first. `null` for a record no such query
 * reads, of a model the caller reads no query of, or that no read can name (an unknown model, a malformed id).
 */
export const viewRows =
	(read: ReadsShape['run'], m: EngineManifest, authority: Authority, b: Bindings) =>
	(
		refs: readonly (readonly [model: string, id: string])[]
	): Effect.Effect<readonly (RowData | null)[], EngineError> =>
		Effect.gen(function* () {
			const asked = yield* Effect.forEach(refs, ([model, id]) => {
				const queries = recordQueries(m, authority, model);
				return queries.length === 0
					? Effect.succeed<readonly ReadIR[]>([])
					: lower_read(m, 'get', [model, id]).pipe(
							Effect.map((ir): readonly ReadIR[] =>
								ir.kind === 'get' ? queries.map((query) => ({ ...ir, query })) : [ir]
							),
							// a ref no read can name is no record the caller reads
							Effect.catchIf(
								(error) => error.code === 'invalid',
								() => Effect.succeed<readonly ReadIR[]>([])
							)
						);
			});
			const batch = asked.flat();
			const rows = batch.length === 0 ? [] : yield* read(batch, { as: 'caller', authority }, b);
			let from = 0;
			return asked.map(({ length }): RowData | null => {
				const row = rows.slice(from, (from += length)).find((row) => row !== null);
				return Predicate.isObject(row) ? row : null;
			});
		});
/** Whether the caller may read each record, as an approval's reader asks: `viewRows` answers a row. */
export const readableBy =
	(read: ReadsShape['run'], m: EngineManifest, authority: Authority, b: Bindings): Readable =>
	(refs) =>
		viewRows(
			read,
			m,
			authority,
			b
		)(refs).pipe(Effect.map((rows) => rows.map((row) => row !== null)));

/** No acquired Callables/Agents dependency: search bodies run in the guest. */
export const ReadsLive = Layer.effect(
	Reads,
	Effect.gen(function* () {
		const manifest = yield* Manifest;
		const db = yield* TenantDbService;
		const guest = yield* Guest;
		const ai = yield* Ai;
		const logs = yield* Logs;
		const crypto = yield* SecureRandom.SecureRandom;
		const newId = crypto.uuidV7();
		const held = new Set<string>();
		db.owe(
			heldModels(db).pipe(
				Effect.map((models) => {
					for (const model of models) held.add(model);
				}),
				Effect.mapError((error) =>
					error instanceof DbError ? error : DbError.make('XX000', error.message)
				)
			)
		);
		/** A pure search body (`probe`, `rerank`): 0 crossings, run as the platform. */
		const invoke = Effect.fn('Fuselage.searchBody')(function* (
			kind: 'probe' | 'rerank' | 'validation',
			target: string,
			input: Json,
			bindings: Bindings
		) {
			const id = yield* newId;
			const outcome = yield* guest.invoke(
				{
					id,
					kind,
					target,
					input,
					ctx: {
						actor: { kind: 'system', run: id, by: { platform: 'search' } },
						now: bindings.now,
						today: bindings.today,
						tz: bindings.tz,
						seed: id
					},
					budget: { crossings: 0, readBytes: LIMITS.readBytes }
				},
				{
					cross: (calls) =>
						Effect.succeed(
							calls.map((): CrossAnswer => ({
								ok: false,
								error: {
									kind: 'fuselage',
									code: 'forbidden',
									message: 'A search body reads nothing.'
								}
							}))
						)
				}
			);
			if (outcome.kind === 'failed') return yield* Effect.fail(outcome.error);
			if (outcome.kind === 'refused')
				return yield* FuselageError.make('forbidden', 'guest', outcome.message);
			return outcome.output;
		});
		const make = (over: TenantDb): ReadEngine => {
			const requests = approvalList(manifest, over);
			const engine: ReadEngine = read_engine({
				db: over,
				manifest,
				logs,
				held,
				ready: db.ready,
				delegate: {
					approvals: (read, who, bindings) =>
						read.kind !== 'approvals' || who.as !== 'caller'
							? Effect.fail(
									FuselageError.make('invalid', 'decode', 'Expected a caller approvals read.')
								)
							: requests(
									read.filter,
									who.authority,
									readableBy(engine.run, manifest, who.authority, bindings)
								),
					transcript: (read, who) => agentRead(over, manifest, read, who),
					inbox: (read, who) => agentRead(over, manifest, read, who),
					conversations: (read, who) => agentRead(over, manifest, read, who),
					runs: (read, who) =>
						read.kind !== 'runs' || who.as !== 'caller'
							? Effect.fail(FuselageError.make('invalid', 'decode', 'Expected a caller runs read.'))
							: runList(over, who.authority, read)
				},
				index: (model, name, bindings) => {
					const index = manifest.models[model]?.search?.indexes?.[name];
					if (index === undefined) return undefined;
					const target = `${model}.${name}`;
					const probe: IndexBodies['probe'] = Effect.fnUntraced(function* (input, custom) {
						for (const [name, values] of Map.groupBy(custom, (value) => value.name)) {
							const checked = yield* invoke(
								'validation',
								name,
								values.map((value) => value.value),
								bindings
							).pipe(
								Effect.flatMap(decodeCursorKey),
								Effect.mapError((error) =>
									error instanceof FuselageError
										? error
										: FuselageError.make('bad_answer', 'guest', error.message, error)
								)
							);
							if (checked.length !== values.length)
								return yield* FuselageError.make(
									'bad_answer',
									'guest',
									'A custom validation returns one result per value.'
								);
							const bad = checked.findIndex((message) => message !== null);
							const value = values[bad];
							if (value !== undefined)
								return yield* FuselageError.make(
									'invalid_input',
									'decode',
									`${value.path}: ${checked[bad]}`
								);
						}
						return yield* invoke('probe', target, input, bindings).pipe(
							Effect.flatMap(decodeProbeOutput),
							Effect.mapError((error) =>
								error instanceof FuselageError
									? error
									: FuselageError.make('bad_answer', 'guest', error.message, error)
							)
						);
					});
					const rerank = (input: Json, rows: readonly RowData[]) =>
						invoke('rerank', target, [input, rows], bindings).pipe(
							Effect.map((scores) => {
								const values = jsonArray(scores) ? scores : [];
								return rows.map((_, at) => {
									const score = values[at];
									return typeof score === 'number' ? score : undefined;
								});
							})
						);
					return index.rerank === true ? { probe, rerank } : { probe };
				},
				embed: (model, text) => {
					const semantic = manifest.models[model]?.search?.semantic;
					if (semantic === undefined)
						return Effect.fail(
							FuselageError.make('invalid', 'decode', `'${model}' declares no search.semantic`)
						);
					return ai.embed([text], semantic.model, semantic.dim).pipe(
						Effect.mapError((error) =>
							FuselageError.make(
								error._tag === 'Unavailable' ? 'unavailable' : error.kind,
								'facility',
								error._tag === 'Unavailable' ? error.reason : error.message,
								error
							)
						),
						Effect.flatMap((vectors) =>
							vectors.length === 1 && vectors[0]?.length === semantic.dim
								? Effect.succeed(vectors[0])
								: Effect.fail(
										FuselageError.make(
											'bad_answer',
											'facility',
											'The embedding width differs from its declared dimension.'
										)
									)
						)
					);
				}
			});
			return engine;
		};
		const { run } = make(db);
		return {
			// a page says only that its read broke: why is told here, by a read asked alone, as a live batch that fails asks each
			run: (batch, reader, bindings, from) =>
				run(batch, reader, bindings, from).pipe(
					Effect.tapError((error) => {
						const [read] = batch;
						const broke =
							error._tag === 'DbError' ||
							(error._tag === 'FuselageError' && CODE[error.code].status >= 500);
						if (!broke || read === undefined || batch.length > 1 || reader.as !== 'caller')
							return Effect.void;
						const model =
							read.kind === 'request' ? read.roots.map(({ root }) => root).join(', ') : read.model;
						return logs
							.write({
								event: 'read.failed',
								severity: is_transient(error) ? 'warn' : 'error',
								attributes: { model, message: error.message.slice(0, 500) }
							})
							.pipe(madeByCaller(reader.authority, uuidv7()));
					})
				)
		};
	})
);
