import { Effect, Stream } from 'effect';
import { input_schema } from '@norbital-ai/store/kind';

import { Schema } from 'effect';
// Seed mode: a restore. Stored values go in as given (kept ids of any uuid version, non-initial states,
// `seq` values, sealed rows) in relationship order, one statement per model per ≤ 1 MiB chunk, each chunk a step
// of its own (`restorer`) in one statement; the database's constraints apply; roll-ups are derived a page of parents at a
// time and compared with any given value (`seed_drift`); each `seq` counter is raised to the highest seeded value. No
// transform, trigger, run, outbox row, approval route or rate limit.
import type { Json } from '../../decl/values.ts';
import { DbError, type Sql } from '@norbital-ai/host-api';
import { LIMITS, utf8Bytes, type RowData } from '../contracts.ts';
import type { EngineManifest } from '../manifest.ts';
import type { TenantDbShape as TenantDb } from '../db/tenant-db.ts';
import { SYSTEM } from '../../system/index.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { catalog_of, toOwnSql } from '../access/pred.ts';
import { null_row_sql, q } from '@norbital-ai/store';
import { literal } from '@norbital-ai/store';
import { constraintIndex } from '../schema/plan.ts';
import { history_piece, rollups, seqParts, seqScope } from './commit.ts';
import { cells, database_value } from '@norbital-ai/store';
import { decided, Chain } from './sql.ts';
import { decodeInput } from '../callables/decode.ts';
/** Sync checkpoint system models a cutover seed may carry through the bounded chunk restorer (never secrets or envoys). */
export const SYNC_SEED = ['sys_sync', 'sys_sync_row'] as const;
const isSyncSeed = (c: string): c is (typeof SYNC_SEED)[number] => SYNC_SEED.some((s) => s === c);
const modelDecl = (m: EngineManifest, c: string) =>
	Object.hasOwn(m.models, c) ? m.models[c] : isSyncSeed(c) ? SYSTEM.models[c] : undefined;
/** Rows per model, as a seed pack's `seed/<model>.json` holds them. */
export type SeedPack = {
	readonly [model: string]: readonly RowData[];
};
/** Seed decode: throws `seed_decode` on the first bad row. `fuselage check` runs it at build. */
export function decode_seed(m: EngineManifest, pack: SeedPack): void {
	const cat = catalog_of(m);
	for (const [c, rows] of Object.entries(pack))
		rows.forEach((row, i) => decodeSeedRow(m, cat, c, row, i));
	for (const c of Object.keys(pack)) decodeSeedRow(m, cat, c, undefined, 0);
}
/** One row (or, without one, its model): every key a stored field, FK or system column; computed values are the database's (GENERATED). */
function decodeSeedRow(
	m: EngineManifest,
	cat: ReturnType<typeof catalog_of>,
	c: string,
	row: RowData | undefined,
	i: number
): void {
	const model = cat.models.get(c);
	const declaration = modelDecl(m, c);
	if (model === undefined || declaration === undefined)
		throw FuselageError.make('seed_decode', 'decode', `seed: unknown model '${c}'`);
	if (row === undefined) return;
	if (typeof row['id'] !== 'string')
		throw FuselageError.make('seed_decode', 'decode', `seed ${c}[${i}]: every row carries its id`);
	for (const [f, v] of Object.entries(row)) {
		const info = model.fields.get(f);
		if (info === undefined || info.computed)
			throw FuselageError.make('seed_decode', 'decode', `seed ${c}[${i}].${f}: not a stored field`);
		const k = declaration.fields[f];
		if (k?.kind === 'state' && !Object.hasOwn(k.states, String(v)))
			throw FuselageError.make(
				'seed_decode',
				'decode',
				`seed ${c}[${i}].${f}: '${String(v)}' is not a state`
			);
	}
}
/** A seed's models, each streamed only when it is restored, from row `from` on: no model is ever in memory whole. */
export type RestoreSource = {
	readonly models: readonly string[];
	readonly rows: (model: string, from: number) => Stream.Stream<RowData, FuselageError>;
};
export const restore_source = (pack: SeedPack): RestoreSource => ({
	models: Object.keys(pack),
	rows: (model, from) => Stream.fromIterable((pack[model] ?? []).slice(from))
});
const decodeFailure = (error: unknown) =>
	error instanceof FuselageError
		? error
		: FuselageError.make('seed_decode', 'decode', String(error));
const Inserted = Schema.Struct({ n: Schema.Int });
const Paged = Schema.Struct({
	n: Schema.Int,
	seen: Schema.Int,
	last: Schema.NullOr(Schema.String)
});
const Drift = Schema.fromJsonString(
	Schema.Struct({
		model: Schema.String,
		field: Schema.String,
		id: Schema.String,
		value: Schema.NullOr(Schema.String)
	})
);
/** Parents whose roll-ups one step derives: a page stays well inside the database's call wall whatever the seed's size. */
const DERIVE_PAGE = 2000;
/**
 * A restore in bounded steps, each one unit of work ("Limits and liveness"): one model, or one
 * chunk within the shared seed byte budget, per step in relationship order; then the roll-ups, children first, a page of
 * parents per step; then one last step compares them with every given value the steps kept and raises the `seq` counters.
 * Each step is its own transaction, so a failed restore keeps the steps before it: a host restores into a branch it drops
 * on failure. `step` answers `true` while steps remain.
 */
export const restorer = Effect.fn('Fuselage.restorer')(function* (
	m: EngineManifest,
	db: TenantDb,
	source: RestoreSource,
	now: string
) {
	const cat = catalog_of(m);
	const order = yield* Effect.try({
		try: () => {
			for (const c of source.models) decodeSeedRow(m, cat, c, undefined, 0);
			return topological(m, source.models);
		},
		catch: decodeFailure
	});
	const constraints = yield* constraintIndex(m);
	/** The row the seed gave for a decoded value: its list or object fields as the wire holds them. */
	const normalized = (model: string, row: RowData) =>
		Effect.gen(function* () {
			const values: Record<string, Json> = { ...row };
			for (const [field, value] of Object.entries(row)) {
				const kind = modelDecl(m, model)?.fields[field];
				// a custom value is what a write of it admits (a union's tag included): the database holds it as any JSON,
				// and a value outside its shape would fail every read of the row
				if (value !== null && kind?.kind === 'custom') {
					const decoded = decodeInput({ [field]: kind }, { [field]: value }, m.custom_fields);
					if (!decoded.ok)
						return yield* FuselageError.make(
							'seed_decode',
							'decode',
							`seed ${model}.${field}: ${decoded.problems.map((p) => `${p.path}: ${p.message}`).join('; ')}`
						);
				}
				if (value === null || (kind?.many !== true && kind?.kind !== 'object')) continue;
				const decoded = yield* Schema.decodeUnknownEffect(input_schema(kind))(value).pipe(
					Effect.mapError((error) =>
						FuselageError.make(
							'seed_decode',
							'decode',
							`seed ${model}.${field}: ${error.message}`,
							error
						)
					)
				);
				values[field] = decoded;
			}
			return values;
		});
	let inserted = 0;
	let asyncWritten = false;
	/** Given roll-up values, kept across steps to compare with what the last step derives: by model and field. */
	const given = new Map<string, { id: Json; value: Json; at: number }[]>();
	const counters = new Map<
		string,
		{ model: string; field: string; scope: string; value: number }
	>();
	const insert = (c: string, chunk: readonly Record<string, Json>[]): readonly Sql[] => {
		// a key a row omits takes its column's default, never null: one recordset per key
		// shape, the shapes one statement
		const shapes = new Map<string, [Record<string, Json>, ...Record<string, Json>[]]>();
		for (const r of chunk) {
			const k = Object.keys(r).sort().join('\0');
			const list = shapes.get(k);
			if (list === undefined) shapes.set(k, [r]);
			else list.push(r);
		}
		const lists = [...shapes.values()];
		const chain = new Chain();
		const context = seedContext(chain);
		const inserts = lists.map((list, i) => {
			const cols = Object.keys(list[0]);
			return chain.cte(
				`ins${i}`,
				`INSERT INTO ${q(c)} (${cols.map(q).join(', ')})
                            SELECT ${cols.map((f) => `r.${q(f)}`).join(', ')} FROM jsonb_populate_recordset(${null_row_sql(c, cat.models.get(c)?.fields.keys() ?? [])}, ${chain.p(list)}::jsonb) r
                            WHERE EXISTS (SELECT 1 FROM ${context}) ON CONFLICT (id) DO NOTHING RETURNING *`
			);
		});
		chain.cte('ins', inserts.map((name) => `SELECT * FROM ${name}`).join(' UNION ALL '));
		if (cat.models.get(c)?.fields.has('revision'))
			seedHistory(chain, c, 'create', 'NULL::jsonb', 'to_jsonb(ins)', 'ins');
		return [chain.sql('(SELECT count(*)::int FROM ins) AS n')];
	};
	/** A seed statement's write context: trusted stamps for the row trigger, and its own history (no raw-SQL trigger). */
	const seedContext = (chain: Chain) =>
		chain.cte(
			'context',
			`SELECT set_config('store.write', jsonb_build_object('mode', 'seed', 'actor', NULL, 'at', ${chain.shared('now', now)}::timestamptz)::text, true),
	set_config('fuselage.write', statement_timestamp()::text, true),
	set_config('synchronous_commit', 'off', true)`
		);
	/** The history of a seed piece's rows, from its own RETURNING images. */
	const seedHistory = (
		chain: Chain,
		c: string,
		op: 'create' | 'update',
		o: string,
		n: string,
		rows: string
	) => {
		chain.cte(
			'seed_changes',
			`SELECT ${literal(c)}::text AS c, id::text AS id, revision, ${chain.shared('now', now)}::timestamptz AS at, 'system:seed'::text AS actor,
	'${op}'::text AS op, 'seed'::text AS cause, ${o} AS o, ${n} AS n FROM ${rows}`
		);
		history_piece(
			chain,
			'seed_changes',
			cat.models.get(c)?.fields.get('id')?.pg === 'uuid' ? { uuid: true } : {}
		);
	};
	/** Rows of `c` from row `from`, decoded within the shared byte budget: the next step's row, or `undefined` once `c`
	 * is in. A row past the budget is read again by the next step; one larger alone is its own chunk. */
	const chunkOf = (c: string, from: number) =>
		Effect.gen(function* () {
			const derived = isSyncSeed(c) ? [] : rollups(m, cat, c).map((r) => r.field);
			const model = cat.models.get(c),
				declaration = modelDecl(m, c);
			if (model === undefined || declaration === undefined)
				return yield* FuselageError.make('seed_decode', 'decode', `seed: unknown model '${c}'`);
			const fields = model.fields;
			const seqs = Object.entries(declaration.fields).filter(([, k]) => k.kind === 'seq');
			const chunk: Record<string, Json>[] = [];
			const pendingGiven: typeof given = new Map();
			const pendingCounters: typeof counters = new Map();
			let size = 0,
				at = from,
				full = false;
			yield* Stream.runForEachWhile(source.rows(c, from), (row) =>
				Effect.gen(function* () {
					yield* Effect.try({ try: () => decodeSeedRow(m, cat, c, row, at), catch: decodeFailure });
					const values = yield* normalized(c, row);
					const id = values['id'];
					if (typeof id !== 'string')
						return yield* FuselageError.make(
							'seed_decode',
							'decode',
							`seed ${c}[${at}]: every row carries its id`
						);
					const cell = Object.fromEntries(
						Object.entries(values)
							.filter(([f]) => !derived.includes(f))
							.flatMap(([f, v]) => cells(f, v, fields.get(f)))
					);
					const n = utf8Bytes(JSON.stringify(cell));
					if (size + n > LIMITS.seedChunkBytes && chunk.length > 0) {
						full = true;
						return false;
					}
					for (const field of derived) {
						const value = values[field];
						if (value !== undefined) {
							const key = `${c}\0${field}`;
							pendingGiven.set(key, [...(pendingGiven.get(key) ?? []), { id, value, at }]);
						}
					}
					for (const [field, k] of seqs) {
						if (k.kind !== 'seq') continue;
						const got = seqValue(k.pattern, values[field] ?? null);
						if (got === null) continue;
						const { pre, post } = seqParts(k.pattern, got.date);
						const scope = seqScope(
							pre,
							post,
							(k.per ?? []).map((p) => values[p] ?? null)
						);
						const key = JSON.stringify([c, field, scope]);
						if ((pendingCounters.get(key)?.value ?? counters.get(key)?.value ?? 0) < got.n)
							pendingCounters.set(key, { model: c, field, scope, value: got.n });
					}
					chunk.push(cell);
					size += n;
					at++;
					return true;
				})
			);
			return {
				statement: chunk.length === 0 ? undefined : insert(c, chunk),
				resume: full ? at : undefined,
				given: pendingGiven,
				counters: pendingCounters
			};
		});
	/** Each model with roll-ups, children first: a roll-up may sum another. */
	const rolled = yield* Effect.try({
		try: () =>
			[...order]
				.reverse()
				.flatMap((c) => (isSyncSeed(c) ? [] : [{ c, rollups: rollups(m, cat, c) }]))
				.filter(({ rollups }) => rollups.length > 0),
		catch: decodeFailure
	});
	/** One page of `c`'s parents after `after`, every roll-up derived in one write of each parent whose value moves. */
	const derivePage = (c: string, modelRollups: ReturnType<typeof rollups>, after: string | null) =>
		Effect.gen(function* () {
			const ch = new Chain();
			const id = cat.models.get(c)?.fields.get('id')?.pg === 'uuid' ? 'uuid' : 'text';
			const from = ch.p(after);
			const page = ch.cte(
				'page',
				`SELECT id FROM ${q(c)} WHERE ${from}::${id} IS NULL OR id > ${from}::${id} ORDER BY id LIMIT ${DERIVE_PAGE}`
			);
			const fields: string[] = [];
			const sums: string[] = [];
			for (const r of modelRollups) {
				const where =
					r.where === undefined ? 'true' : yield* toOwnSql(m, r.child, r.where, 'c', ch);
				const agg = r.kind === 'count' ? 'count(*)' : `coalesce(sum(c.${q(r.childField)}), 0)`;
				fields.push(q(r.field));
				sums.push(
					`(SELECT ${agg} FROM ${q(r.child)} c WHERE c.${q(r.fk)} = ${page}.id AND ${where}) AS ${q(r.field)}`
				);
			}
			const computed = ch.cte('computed', `SELECT ${page}.id, ${sums.join(', ')} FROM ${page}`);
			const context = seedContext(ch);
			ch.cte(
				'derived',
				`UPDATE ${q(c)} p SET ${fields.map((f) => `${f} = d.${f}`).join(', ')} FROM ${computed} d
				WHERE p.id = d.id AND ROW(${fields.map((f) => `p.${f}`).join(', ')}) IS DISTINCT FROM ROW(${fields.map((f) => `d.${f}`).join(', ')})
				AND EXISTS (SELECT 1 FROM ${context}) RETURNING new.id, new.revision, to_jsonb(old) AS o, to_jsonb(new) AS n`
			);
			seedHistory(ch, c, 'update', 'derived.o', 'derived.n', 'derived');
			const results = yield* db.transaction({
				statements: [
					ch.sql(
						`(SELECT count(*)::int FROM derived) AS n, (SELECT count(*)::int FROM ${page}) AS seen, (SELECT id::text FROM ${page} ORDER BY id DESC LIMIT 1) AS last`
					)
				]
			});
			asyncWritten = true;
			return yield* Schema.decodeUnknownEffect(Paged)(results[0]?.rows[0]).pipe(
				Effect.mapError((error) =>
					FuselageError.make('bad_answer', 'commit', `seed ${c} roll-ups: ${error.message}`, error)
				)
			);
		});
	const finish = Effect.fnUntraced(function* () {
		const statements: Sql[] = [];
		// every given roll-up value against the derived one; a mismatch aborts the counters with it
		for (const { c, rollups: modelRollups } of rolled)
			for (const r of modelRollups) {
				const values = given.get(`${c}\0${r.field}`) ?? [];
				if (values.length === 0) continue;
				statements.push({
					text: `SELECT fus_assert(false, 'seed_drift', jsonb_build_object('model', $2::text, 'field', $3::text, 'id', p.id::text, 'value', p.${q(r.field)}::text)::text)
					FROM ${q(c)} p JOIN jsonb_populate_recordset(${null_row_sql(c, cat.models.get(c)?.fields.keys() ?? [])}, $1::jsonb) g ON g.id = p.id
					WHERE p.${q(r.field)} IS DISTINCT FROM g.${q(r.field)} LIMIT 1`,
					params: [
						JSON.stringify(
							values.map(({ id, value }) => ({ id, [r.field]: database_value(value) }))
						),
						c,
						r.field
					]
				});
			}
		// Seeded rollup derivations bump parent revisions; keep seeded acked_revision aligned so already-synced rows do not backfill.
		if (order.includes('sys_sync_row')) {
			for (const { c } of rolled) {
				const syncNames = Object.keys(m.exposures[c]?.syncs ?? {}).map(
					(sync) => `${c}.sync.${sync}`
				);
				if (syncNames.length === 0) continue;
				statements.push({
					text: `UPDATE sys_sync_row r SET acked_revision = greatest(r.acked_revision, p.revision)
					FROM ${q(c)} p
					WHERE r.sync IN (SELECT jsonb_array_elements_text($1::jsonb)) AND r.record = p.id::text
					AND r.acked_revision IS NOT NULL AND r.acked_revision < p.revision`,
					params: [JSON.stringify(syncNames)]
				});
			}
		}
		// each `seq` counter to the highest seeded value of its period and scope
		if (counters.size > 0)
			statements.push({
				text: `INSERT INTO fus_seq (model, field, scope, value)
				SELECT v.model, v.field, v.scope, v.value FROM jsonb_to_recordset($1::jsonb) AS v(model text, field text, scope text, value int)
				ON CONFLICT (model, field, scope) DO UPDATE SET value = greatest(fus_seq.value, excluded.value)`,
				params: [JSON.stringify([...counters.values()])]
			});
		return statements;
	});
	/** The next step: model `next` of `order` from row `from`; at `order.length` the last step; past it, none. */
	let next = 0,
		from = 0,
		deriving = 0,
		after: string | null = null;
	const step = Effect.suspend(() =>
		Effect.gen(function* () {
			if (next > order.length) return false;
			const c = order[next];
			if (c === undefined) {
				const derive = rolled[deriving];
				if (derive !== undefined) {
					const { seen, last } = yield* derivePage(derive.c, derive.rollups, after);
					if (seen < DERIVE_PAGE) {
						deriving++;
						after = null;
					} else after = last;
					return true;
				}
				const statements = yield* finish();
				if (statements.length > 0 || asyncWritten) {
					yield* db.transaction({
						statements: [
							{
								text: "SELECT set_config('synchronous_commit', 'on', true), pg_current_xact_id()::text",
								params: []
							},
							...statements
						]
					});
					asyncWritten = false;
				}
				next++;
				return false;
			}
			// Source streaming, normalization and SQL construction finish before the transaction opens.
			const plan = yield* chunkOf(c, from);
			if (plan.statement !== undefined) {
				const results = yield* db.transaction({ statements: plan.statement });
				asyncWritten = true;
				const result = yield* Schema.decodeUnknownEffect(Inserted)(results[0]?.rows[0]).pipe(
					Effect.mapError((error) =>
						FuselageError.make('bad_answer', 'commit', `seed ${c}: ${error.message}`, error)
					)
				);
				inserted += result.n;
			}
			for (const [key, values] of plan.given)
				given.set(key, [...(given.get(key) ?? []), ...values]);
			for (const [key, value] of plan.counters) counters.set(key, value);
			if (plan.resume === undefined) {
				next++;
				from = 0;
			} else from = plan.resume;
			return true;
		})
	).pipe(
		Effect.catch((e) =>
			Effect.gen(function* () {
				if (!(e instanceof DbError)) return yield* Effect.fail(e);
				if (e.sqlstate === 'BA001' && e.message.startsWith('seed_drift ')) {
					const detail = yield* Schema.decodeUnknownEffect(Drift)(
						e.message.slice('seed_drift '.length)
					).pipe(
						Effect.mapError((error) =>
							FuselageError.make('bad_answer', 'derive', error.message, error)
						)
					);
					const row = given
						.get(`${detail.model}\0${detail.field}`)
						?.find((value) => value.id === detail.id);
					return yield* Effect.fail(
						FuselageError.make(
							'seed_drift',
							'derive',
							`seed ${detail.model}[${row?.at ?? -1}].${detail.field}: given ${JSON.stringify(row?.value)}, derived ${String(detail.value)}`
						)
					);
				}
				const d = yield* Effect.try({
					try: () => decided(e, constraints).outcome,
					catch: (error) =>
						error instanceof FuselageError
							? error
							: FuselageError.make('bug', 'commit', String(error), error)
				});
				return yield* Effect.fail(
					FuselageError.make(
						'seed_refused',
						'commit',
						`seed: ${'message' in d ? d.message : d.kind}`,
						e
					)
				);
			})
		)
	);
	return { step, inserted: () => inserted };
});
/** A whole restore, its steps one after another (test kits; a host runs each as its own entry). */
export const seed = Effect.fn('Fuselage.seed')(function* (
	m: EngineManifest,
	db: TenantDb,
	source: RestoreSource,
	now: string
) {
	const restore = yield* restorer(m, db, source, now);
	let more = true;
	while (more) more = yield* restore.step;
	return { inserted: restore.inserted() };
});
/** A seeded `seq` value → its counter and the period it was drawn in (`'PO-2026-0042'` under `'PO-{yyyy}-{0000}'`). */
function seqValue(
	pattern: string | undefined,
	v: Json
): {
	n: number;
	date: {
		yyyy: string;
		mm: string;
	};
} | null {
	if (v === null) return null;
	if (pattern === undefined)
		return typeof v === 'number' ? { n: v, date: { yyyy: '', mm: '' } } : null;
	const groups: string[] = [];
	const re = pattern.replace(
		/\{(yyyy|yy|mm|0+)\}|[.*+?^${}()|[\]\\]/g,
		(t, token: string | undefined) => {
			if (token === undefined) return `\\${t}`;
			groups.push(token);
			return token === 'yyyy'
				? '(\\d{4})'
				: token === 'yy' || token === 'mm'
					? '(\\d{2})'
					: '(\\d+)';
		}
	);
	const match = new RegExp(`^${re}$`).exec(String(v));
	if (match === null) return null;
	const at = (t: string) => {
		const i = groups.indexOf(t);
		return i < 0 ? undefined : match[i + 1];
	};
	const yyyy = at('yyyy') ?? (at('yy') === undefined ? '' : `20${at('yy')}`);
	return {
		n: Number(match[groups.findIndex((g) => /^0+$/.test(g)) + 1]),
		date: { yyyy, mm: at('mm') ?? '' }
	};
}
/** Relationship order: a model after every other model its required refs name (self-refs go in one statement). */
function topological(m: EngineManifest, models: readonly string[]): string[] {
	const tenant = models.filter((c) => !isSyncSeed(c));
	const syncModels = SYNC_SEED.filter((c) => models.includes(c));
	const out: string[] = [];
	const visit = (c: string, path: Set<string>) => {
		if (out.includes(c) || path.has(c)) return;
		path.add(c);
		for (const [key, rel] of Object.entries(m.relationships)) {
			const [from] = key.split('.');
			if (from !== c) continue;
			for (const t of typeof rel.to === 'string' ? [rel.to] : rel.to)
				if (t !== c && tenant.includes(t)) visit(t, path);
		}
		out.push(c);
	};
	for (const c of tenant) visit(c, new Set());
	return [...out, ...syncModels];
}
