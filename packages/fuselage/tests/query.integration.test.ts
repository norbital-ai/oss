import type { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from '@effect/vitest';
import { Context, Layer, Effect, Predicate, Schema } from 'effect';
import { PgliteDb } from '@norbital-ai/host-api/node';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { db_error, type LogEvent } from '@norbital-ai/host-api';
import { Logs } from '../src/engine/ports.ts';
import { TenantDb, type TenantDbShape } from '../src/engine/db/tenant-db.ts';
import type { Json } from '../src/decl/values.ts';
import type { Authority, Reader, RowData } from '../src/engine/contracts.ts';
import {
	aggregate,
	catalog_for,
	decode_view,
	where,
	where_sql,
	type FieldInfo,
	type Pred
} from '@norbital-ai/store';
import { get, read, type ReadIR } from '../src/protocol/reads.ts';
import { from_store } from '../src/protocol/errors.ts';
import { readOptions } from '../src/engine/query/reader.ts';
import { lower_read, read_engine, readTargets } from '../src/engine/query/engine.ts';
import { transformBridge } from '../src/engine/write/act.ts';
import { LIMITS } from '../src/engine/contracts.ts';
import { evaluate } from '../src/engine/query/eval.ts';
import { viewCatalog } from '../../ui/src/filter/catalog.ts';
import { exposure } from '../src/engine/access/exposure.ts';
import { DDL, bindings, clerk, manifest, rep } from './query.fixture.ts';

const present = <A>(value: A | null | undefined): A => {
	if (value === null || value === undefined) throw new Error('Missing fixture value');
	return value;
};
// ── a PGlite TenantDb: `read` runs its statements in order inside one call ──
let pg: PGlite;
let reads = 0,
	statementCount = 0;
let native: TenantDbShape;
const db = TenantDb.typed({
	read: (statements) =>
		Effect.suspend(() => {
			reads++;
			statementCount += statements.length;
			return native.read(statements);
		}),
	write: (statement, lock) => native.write(statement, lock),
	transaction: (batch) => native.transaction(batch)
});
const exec = (text: string) => Effect.tryPromise({ try: () => pg.exec(text), catch: db_error });
const query = (text: string, params: readonly Json[] = []) => native.write({ text, params });
let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const pick = <T>(xs: readonly T[]): T => {
	const i = Math.floor(rnd() * xs.length);
	for (const [j, x] of xs.entries()) if (j === i) return x;
	throw new Error('Missing fixture value');
};
const id = (kind: number, n: number) =>
	`00000000-0000-4000-8${kind}00-${n.toString(16).padStart(12, '0')}`;
const ACCOUNTS = [
	'alpha acme',
	'beta supplies',
	'acme north',
	'gamma',
	'delta acme works',
	'epsilon'
].map((name, i) => ({
	id: id(1, i),
	name,
	region: ['north', 'south', 'north', null, 'north', 'south'][i] ?? null
}));
const ORDERS = Array.from({ length: 40 }, (_, i) => {
	const d = 1 + Math.floor(rnd() * 28);
	return {
		id: id(2, i),
		account: pick(ACCOUNTS).id,
		status: pick(['open', 'closed', 'held']),
		total: (Math.floor(rnd() * 100000) / 100).toFixed(2),
		qty: Math.floor(rnd() * 5),
		email: pick(['a@x.io', 'A@X.IO', 'b@y.io', null]),
		placed: `2026-09-${String(d).padStart(2, '0')}`,
		at: new Date(
			Date.parse('2026-09-20T00:00:00Z') + Math.floor(rnd() * 10 * 86400000)
		).toISOString(),
		tags: ['a', 'b', 'c'].filter(() => rnd() < 0.4),
		note: pick(['blue box', 'red', 'rose', null]),
		span:
			rnd() < 0.3
				? null
				: {
						from: `2026-09-${String(d).padStart(2, '0')}`,
						to:
							rnd() < 0.3
								? null
								: `2026-09-${String(Math.min(28, d + Math.floor(rnd() * 10))).padStart(2, '0')}`
					},
		color: rnd() < 0.2 ? null : [rnd(), rnd(), rnd()].map((x) => Math.round(x * 100) / 100),
		spot: rnd() < 0.3 ? null : { lat: 3 + rnd(), lng: 101 + rnd() }
	};
});
const SLOT_AT = (i: number) => new Date(Date.UTC(2026, 8, 1 + (i % 9), 16)).toISOString();
const LINES = Array.from({ length: 60 }, (_, i) => ({
	id: id(3, i),
	order: pick(ORDERS).id,
	sku: pick(['s1', 's2', 's3']),
	amount: (Math.floor(rnd() * 10000) / 100).toFixed(2),
	// (none, open, or two hours)
	slot:
		i % 5 === 0
			? null
			: {
					start: SLOT_AT(i),
					end: i % 5 === 1 ? null : new Date(Date.parse(SLOT_AT(i)) + 7_200_000).toISOString()
				}
}));
const NOTES = Array.from({ length: 20 }, (_, i) => ({
	id: id(4, i),
	about:
		rnd() < 0.5
			? { model: 'accounts', id: pick(ACCOUNTS).id }
			: { model: 'orders', id: pick(ORDERS).id },
	body: pick(['call back', 'paid', 'late'])
}));
const engine = read_engine({
	db,
	manifest,
	allBytes: 8 * 1024 * 1024,
	index: (c, name) =>
		c === 'orders' && name === 'hue'
			? {
					probe: Effect.fnUntraced(function* () {
						return { vector: [0, 0, 0], where: { status: { ne: 'held' } } };
					}),
					// the exact metric is not the index's: distance of the first channel from 0.5
					rerank: Effect.fnUntraced(function* (_input, rows) {
						reranked = rows.length;
						return rows.map((row) =>
							Math.abs(
								present(Schema.decodeUnknownSync(Schema.Array(Schema.Number))(row['color'])[0]) -
									0.5
							)
						);
					})
				}
			: undefined
});
let reranked = 0;
const cat = engine.catalog;
const caller: Reader = { as: 'caller', authority: rep };
const workspace: Reader = { as: 'workspace' };
const run = (reader: Reader, ...batch: ReadIR[]) => engine.run(batch, reader, bindings);
const JsonRow = Schema.Record(Schema.String, Schema.Json);
const Page = Schema.Struct({ rows: Schema.Array(JsonRow), next: Schema.NullOr(Schema.String) });
const fill = Effect.fnUntraced(function* (fresh: PGlite) {
	pg = fresh;
	native = TenantDb.typed(PgliteDb.make(pg));
	yield* exec(DDL);
	for (const a of ACCOUNTS)
		yield* query('insert into accounts (id, name, region, secret) values ($1, $2, $3, $4)', [
			a.id,
			a.name,
			a.region,
			'shh'
		]);
	for (const o of ORDERS)
		yield* query(
			`insert into orders (id, account, status, total, qty, email, placed, at, tags, note, span, doc, color, spot)
		values ($1, $2, $3, $4, $5, $6, $7, $8, ARRAY(SELECT jsonb_array_elements_text($9::jsonb)), $10, case when $11::text is null then null else daterange($11::date, $12::date, '[]') end, $13, $14::vector, $15::point)`,
			[
				o.id,
				o.account,
				o.status,
				o.total,
				o.qty,
				o.email,
				o.placed,
				o.at,
				o.tags,
				o.note,
				o.span?.from ?? null,
				o.span?.to ?? null,
				{ big: o.id },
				o.color === null ? null : `[${o.color.join(',')}]`,
				o.spot === null ? null : `(${o.spot.lng},${o.spot.lat})`
			]
		);
	for (const l of LINES)
		yield* query(
			`insert into lines (id, "order", sku, amount, slot)
			values ($1, $2, $3, $4, case when $5::text is null then null else tstzrange($5::timestamptz, $6::timestamptz, '[)') end)`,
			[l.id, l.order, l.sku, l.amount, l.slot?.start ?? null, l.slot?.end ?? null]
		);
	for (const n of NOTES)
		yield* query(
			'insert into notes (id, about__accounts, about__orders, body) values ($1, $2, $3, $4)',
			[
				n.id,
				n.about.model === 'accounts' ? n.about.id : null,
				n.about.model === 'orders' ? n.about.id : null,
				n.body
			]
		);
});
const setup = Effect.fnUntraced(function* () {
	pg = yield* TestDb.prepared('query.integration', fill);
	native = TenantDb.typed(PgliteDb.make(pg));
});
describe('next query engine (PGlite)', () => {
	it.live(
		'a write callback crossing preserves keyed read dependencies, answer positions and binding groups',
		() =>
			Effect.gen(function* () {
				yield* setup();
				const bridge = transformBridge(manifest, db, {
					id: 'callback-read-batch',
					kind: 'create',
					target: 'orders',
					input: [],
					ctx: {
						actor: { kind: 'system', run: 'callback-read-batch', by: { platform: 'test' } },
						now: bindings.now,
						today: bindings.today,
						tz: bindings.tz,
						seed: 'batch'
					},
					budget: {
						crossings: LIMITS.crossings.write,
						readBytes: LIMITS.readBytes
					}
				});
				const accounts = yield* read(cat, 'accounts', {
					all: true,
					where: { region: { eq: 'north' } },
					select: { name: true }
				});
				const orders = yield* read(cat, 'orders', {
					all: true,
					where: { account: { in: { member: '1:accounts', field: 'id' } } },
					select: { account: true }
				});
				if (accounts.kind !== 'read' || orders.kind !== 'read')
					throw new Error('The fixture declares native row reads.');
				const before = statementCount;
				const answers = yield* bridge.cross([
					{
						_tag: 'read',
						read: {
							...accounts,
							member: 'accounts',
							cte: '1:accounts'
						}
					},
					{ _tag: 'notify', notices: null },
					{
						_tag: 'read',
						read: {
							...orders,
							member: 'orders',
							cte: '1:orders'
						}
					},
					{
						_tag: 'read',
						read: yield* read(cat, 'notes', { all: true, select: { body: true } })
					}
				]);
				expect(statementCount - before).toBe(2);
				expect(answers).toHaveLength(4);
				expect(answers[1]).toEqual({
					ok: false,
					error: {
						kind: 'fuselage',
						code: 'unsupported',
						message: 'a write callback cannot notify'
					}
				});
				const page = Schema.Struct({
					rows: Schema.Array(Schema.Struct({ id: Schema.String })),
					next: Schema.NullOr(Schema.String)
				});
				const rows = [0, 2, 3].map((index) => {
					const answer = answers[index];
					expect(answer?.ok).toBe(true);
					if (answer === undefined || !answer.ok)
						throw new Error('The native batch must answer every read.');
					return Schema.decodeUnknownSync(page)(answer.value)
						.rows.map((row) => row.id)
						.sort();
				});
				const north = ACCOUNTS.filter((account) => account.region === 'north').map(
					(account) => account.id
				);
				expect(rows[0]).toEqual([...north].sort());
				expect(rows[1]).toEqual(
					ORDERS.filter((order) => north.includes(order.account))
						.map((order) => order.id)
						.sort()
				);
				expect(rows[2]).toEqual(NOTES.map((note) => note.id).sort());
				expect(bridge.tables().toSorted()).toEqual(['accounts', 'notes', 'orders']);
				expect(bridge.fingerprints()).toHaveLength(2);
				const notes = yield* read(cat, 'notes', { all: true });
				if (notes.kind !== 'read') throw new Error('The fixture declares a native row read.');
				const independent = yield* bridge.cross([
					{
						_tag: 'read',
						read: { ...notes, model: 'absent' }
					},
					{
						_tag: 'read',
						read: yield* read(cat, 'notes', { all: true, select: { body: true } })
					}
				]);
				expect(independent[0]?.ok).toBe(false);
				expect(independent[1]?.ok).toBe(true);
			})
	);
	it.effect(
		"a read request's targets are its roots, its layers and every model its filters hop into",
		() =>
			Effect.gen(function* () {
				const request = yield* lower_read(manifest, 'view', [
					{
						orders: {
							where: { lines: { some: { sku: { eq: 's1' } } } },
							fields: ['status'],
							account: { fields: ['name'] }
						},
						notes: { fields: ['body'] }
					}
				]);
				expect(request.kind).toBe('request');
				expect([...readTargets(cat, request)].sort()).toEqual([
					'accounts',
					'lines',
					'notes',
					'orders'
				]);
			})
	);
	it.live(
		"a read request's first page counts every row the reader may see and the filter matches; a later page counts nothing",
		() =>
			Effect.gen(function* () {
				yield* setup();
				const counted = Schema.Struct({
					orders: Schema.Struct({
						rows: Schema.Array(Schema.Struct({ id: Schema.String })),
						next: Schema.NullOr(Schema.String),
						total: Schema.optionalKey(Schema.Number)
					})
				});
				const page = Effect.fnUntraced(function* (reader: Reader, after?: string) {
					const [answer] = yield* run(
						reader,
						yield* lower_read(manifest, 'view', [
							{
								orders: {
									where: { status: { ne: 'held' } },
									fields: ['status'],
									limit: 2,
									...(after === undefined ? {} : { after })
								}
							}
						])
					);
					return Schema.decodeUnknownSync(counted)(answer).orders;
				});
				for (const reader of [caller, workspace]) {
					const visible = Schema.decodeUnknownSync(Page)(
						(yield* run(
							reader,
							yield* read(cat, 'orders', { all: true, where: { status: { ne: 'held' } } })
						))[0]
					).rows.length;
					const first = yield* page(reader);
					expect(first.rows).toHaveLength(2);
					expect(first.total).toBe(visible);
					// a later page reads the same rows past its cursor: the first page's count stands, and it counts nothing
					const later = yield* page(reader, first.next ?? undefined);
					expect(later.rows.length).toBeGreaterThan(0);
					expect(later.total).toBeUndefined();
				}
				// the policy scopes the count exactly as it scopes the rows
				expect((yield* page(caller)).total).toBeLessThan((yield* page(workspace)).total ?? 0);
				// a bucketed count, as a board's lanes read it, adds up to the same scope
				for (const reader of [caller, workspace]) {
					const [lanes] = yield* run(
						reader,
						yield* lower_read(manifest, 'aggregate', [
							'orders',
							{ count: true, by: ['status'], all: true, where: { status: { ne: 'held' } } }
						])
					);
					const buckets = Schema.decodeUnknownSync(
						Schema.Struct({ rows: Schema.Array(Schema.Struct({ count: Schema.Number })) })
					)(lanes).rows;
					expect(buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(
						(yield* page(reader)).total
					);
				}
			})
	);
	it.live(
		'grammar-generated predicates decode, round-trip, and agree in SQL and JS for the workspace and a scoped caller; a corrupted clause is invalid',
		() =>
			Effect.gen(function* () {
				yield* setup();
				const all = Effect.fnUntraced(function* (c: string, reader: Reader, select?: object) {
					return Schema.decodeUnknownSync(Page)(
						(yield* run(
							reader,
							yield* read(cat, c, { all: true, ...(select === undefined ? {} : { select }) })
						))[0]
					).rows;
				});
				const everything = {
					status: true,
					total: true,
					qty: true,
					email: true,
					placed: true,
					at: true,
					tags: true,
					note: true,
					span: true,
					spot: true,
					account: true,
					doc: true
				};
				const rows: Readonly<Record<string, readonly RowData[]>> = {
					accounts: yield* all('accounts', workspace, { name: true, region: true, secret: true }),
					orders: yield* all('orders', workspace, everything),
					lines: yield* all('lines', workspace),
					notes: yield* all('notes', workspace)
				};
				// a relation is decided only in SQL (one scoping rule): the in-memory oracle checks the rest
				const relational = (p: Pred): boolean =>
					p.t === 'one' || p.t === 'many' || p.t === 'count' || p.t === 'agg'
						? true
						: p.t === 'and' || p.t === 'or'
							? p.of.some(relational)
							: p.t === 'not'
								? relational(p.of)
								: false;
				// the where grammar over the catalogue: a field, an operator its kind admits, an operand its kind admits, a
				// literal from the column's own values; relations by their quantifiers; combinators; to depth 4
				const untag = (value: unknown): Json => Schema.decodeUnknownSync(Schema.Json)(value);
				const pool = (m: string, f: string): Json[] =>
					[
						...new Set(
							present(rows[m]).flatMap((row) =>
								row[f] === undefined || row[f] === null ? [] : [JSON.stringify(untag(row[f]))]
							)
						)
					].map((value) => Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(value));
				const EXPOSED: {
					[m: string]: readonly string[];
				} = { notes: ['body'] };
				type Opts = {
					actor: boolean;
					text: boolean;
				};
				const cmp = () => pick(['eq', 'ne', 'lt', 'lte', 'gt', 'gte']);
				const dayBoundary = () =>
					pick(['2026-08-31', '2026-09-01', '2026-09-21', '2026-10-01', '2027-01-01']);
				const instantBoundary = () => new Date(`${dayBoundary()}T00:00:00+08:00`).toISOString();
				function leaf(m: string, f: FieldInfo, o: Opts): object {
					const vals = pool(m, f.name),
						v = () => pick(vals);
					const list = () => vals.filter(() => rnd() < 0.4);
					switch (f.kind) {
						case 'enum':
							return pick([
								{ [cmp().slice(0, 2) === 'eq' ? 'eq' : 'ne']: pick(present(f.values)) },
								{ in: present(f.values).filter(() => rnd() < 0.5) }
							]);
						case 'decimal':
						case 'int': {
							const nums = FIELDS(m).filter(
								(g) => g.name !== f.name && (g.kind === 'decimal' || g.kind === 'int')
							);
							return pick([
								{ [cmp()]: v() },
								{ [cmp()]: v() },
								{ in: list() },
								...nums.map((g) => ({ [cmp()]: { field: g.name } }))
							]);
						}
						case 'date':
							return pick([
								{ [cmp()]: v() },
								{ gte: pick(['2026-09-20', '2026-09-25', '2026-09-28']) },
								{ [pick(['gte', 'lt'])]: dayBoundary() }
							]);
						case 'instant':
							return pick([
								{ [cmp()]: v() },
								{
									gt: new Date(Date.parse(bindings.now) + pick([-100, 100]) * 3600000).toISOString()
								},
								{ [pick(['gte', 'lt'])]: instantBoundary() }
							]);
						case 'period':
							if (f.period_of === 'instant') {
								const ends = vals.flatMap((slot) => {
									const { start, end } = Schema.decodeUnknownSync(
										Schema.Struct({ start: Schema.String, end: Schema.NullOr(Schema.String) })
									)(slot);
									return end === null ? [start] : [start, end];
								});
								return pick([
									{
										[pick(['start', 'end'])]: pick([
											{ [cmp()]: pick([...ends, instantBoundary()]) },
											{ gte: pick(ends), lt: instantBoundary() },
											{ in: ends.filter(() => rnd() < 0.2) },
											{ is_null: rnd() < 0.5 }
										])
									},
									{ start: { gte: pick(ends) }, end: { lte: pick(ends) } },
									{ is_null: rnd() < 0.5 }
								]);
							}
							return pick([
								{
									contains: pick([
										Schema.decodeUnknownSync(Schema.Struct({ from: Schema.String }))(v()).from,
										'2026-09-15',
										dayBoundary()
									])
								},
								{
									[pick(['overlaps', 'contained_by', 'starts_within', 'ends_within'])]: {
										from: pick(['2026-08-31', '2026-09-01']),
										to: pick([null, '2026-09-12', bindings.today, '2026-10-01'])
									}
								},
								{
									[pick(['from', 'to'])]: pick([
										{ [cmp()]: pick(['2026-08-31', '2026-09-01', '2026-09-12', dayBoundary()]) },
										{ gte: '2026-09-01', lt: pick(['2026-09-12', '2026-10-01']) },
										{ in: ['2026-09-01', '2026-09-12'] },
										{ is_null: rnd() < 0.5 }
									])
								},
								{ is_null: rnd() < 0.5 }
							]);
						case 'point':
							return pick([
								{ near: [{ lat: 3.5, lng: 101.5 }, pick([10000, 40000])] },
								{
									within: {
										bbox: [
											{ lat: 3, lng: 101 },
											{ lat: 3.5, lng: 101.5 }
										]
									}
								},
								{
									within: {
										polygon: [
											{ lat: 3, lng: 101 },
											{ lat: 4, lng: 101 },
											{ lat: 3.5, lng: 102 }
										]
									}
								},
								{ is_null: true }
							]);
						case 'json':
							return pick([
								{ contains: { big: pick(present(rows.orders)).id } },
								{ contains: {} },
								{ is_null: false }
							]);
						case 'text': {
							const s = vals.length === 0 ? 'x' : String(v());
							const like = pick([
								`%${s.slice(1, 3)}%`,
								`${s.slice(0, 1).toUpperCase()}%`,
								`%${s.slice(-1)}`,
								`_${s.slice(1)}`,
								'%\\%%'
							]);
							const texts = FIELDS(m).filter(
								(g) => g.name !== f.name && g.kind === 'text' && !g.many
							);
							return pick([
								{ eq: s },
								{ ne: s },
								{ in: list() },
								{ like },
								{ is_null: rnd() < 0.5 },
								...texts.map((g) => ({ [pick(['eq', 'ne'])]: { field: g.name } })),
								...(f.email && o.actor
									? [{ eq: { var: 'actor.email' } }, { eq: { var: 'actor.email' } }]
									: []),
								...(o.text ? [{ [pick(['lt', 'gte'])]: s }] : [])
							]);
						}
						default:
							return { is_null: rnd() < 0.5 };
					}
				}
				const FIELDS = (m: string) =>
					[...present(cat.models.get(m)).fields.values()].filter(
						(f) =>
							!f.name.includes('.') &&
							!['id', 'revision', 'created_by', 'updated_by', 'created_at', 'updated_at'].includes(
								f.name
							) &&
							!['vector', 'file', 'custom', 'ref', 'id'].includes(f.kind) &&
							!f.computed &&
							(EXPOSED[m] ?? [f.name]).includes(f.name)
					);
				// a relation only through the layers its query declares: a read filters across no other
				function gen(m: string, depth: number, o: Opts, path = m): object {
					const info = present(cat.models.get(m));
					const r = rnd();
					if (depth < 4 && r < 0.12)
						return { and: [gen(m, depth + 1, o, path), gen(m, depth + 1, o, path)] };
					if (depth < 4 && r < 0.24)
						return { or: [gen(m, depth + 1, o, path), gen(m, depth + 1, o, path)] };
					if (depth < 4 && r < 0.3) return { not: gen(m, depth + 1, o, path) };
					const rels = [...info.one.keys(), ...info.many.keys()].filter((x) =>
						cat.layers.has(`${path}.${x}`)
					);
					if (depth < 4 && r < 0.5 && rels.length > 0) {
						const rel = pick(rels);
						const one = info.one.get(rel);
						if (one !== undefined) {
							const t = pick(one.targets);
							const body =
								rnd() < 0.7
									? { is: gen(t, depth + 1, o, `${path}.${rel}`) }
									: pick([
											{ eq: pick(present(rows[t])).id },
											{
												in: present(rows[t])
													.filter(() => rnd() < 0.3)
													.map((x) => x.id)
											},
											{ is_null: rnd() < 0.5 }
										]);
							return { [rel]: one.targets.length > 1 ? { [t]: body } : body };
						}
						const child = present(info.many.get(rel)).child;
						const amounts = pool(child, 'amount');
						return {
							[rel]: pick([
								{ [pick(['some', 'none', 'every'])]: gen(child, depth + 1, o, `${path}.${rel}`) },
								{ count: { [cmp()]: pick([0, 1, 2]) } },
								...(child === 'lines'
									? [
											{
												[pick(['sum', 'min', 'max', 'avg'])]: {
													of: 'amount',
													[cmp()]: pick([...amounts, 0, '50'])
												}
											}
										]
									: [])
							])
						};
					}
					const f = pick(FIELDS(m));
					if (f.many) {
						const any = ['a', 'b', 'c'].filter(() => rnd() < 0.5);
						const all = ['a', 'b'].filter(() => rnd() < 0.7);
						return pick([
							{ [f.name]: { has: pick(['a', 'b', 'c']) } },
							{ or: any.map((value) => ({ [f.name]: { has: value } })) },
							{ and: all.map((value) => ({ [f.name]: { has: value } })) },
							{ [f.name]: { [rnd() < 0.5 ? 'eq' : 'ne']: [] } }
						]);
					}
					const predicate = { [f.name]: leaf(m, f, o) };
					return rnd() < 0.2 ? { not: predicate } : predicate;
				}
				// the mutation step: one operator object or relation body becomes a shape every kind refuses
				const BAD = [{}, { nope: 1 }, { eq: null }, { is_null: 'yes' }, { eq: { now: '+-1d' } }];
				function corrupt(m: string, w: object): object {
					const spots: { obj: Record<string, unknown>; key: string; rel: boolean }[] = [];
					const record = (value: unknown): Record<string, unknown> => {
						if (!Predicate.isObject(value) || Array.isArray(value))
							throw new Error('Expected a generated predicate object');
						return value;
					};
					const walk = (mm: string, value: unknown) => {
						const node = record(value),
							info = present(cat.models.get(mm));
						for (const [k, v] of Object.entries(node)) {
							if (k === 'and' || k === 'or') {
								if (!Array.isArray(v)) throw new Error('Expected generated predicate children');
								if (v.length === 0) spots.push({ obj: node, key: k, rel: false });
								v.forEach((child) => walk(mm, child));
							} else if (k === 'not') walk(mm, v);
							else if (info.many.has(k)) {
								spots.push({ obj: node, key: k, rel: true });
								for (const [q, child] of Object.entries(record(v)))
									if (q === 'some' || q === 'none' || q === 'every')
										walk(present(info.many.get(k)).child, child);
							} else if (info.one.has(k)) {
								spots.push({ obj: node, key: k, rel: true });
								const one = present(info.one.get(k)),
									arms = record(v);
								const body = record(one.targets.length > 1 ? Object.values(arms)[0] : v);
								if (body.is !== undefined)
									walk(
										one.targets.length > 1
											? present(Object.keys(arms)[0])
											: present(one.targets[0]),
										body.is
									);
							} else spots.push({ obj: node, key: k, rel: false });
						}
					};
					const copy = Schema.decodeUnknownSync(Schema.fromJsonString(JsonRow))(JSON.stringify(w));
					walk(m, copy);
					const spot = pick(spots);
					spot.obj[spot.key] = spot.rel ? pick([{}, { bogus: {} }]) : pick(BAD);
					return copy;
				}
				// the workspace (unscoped) and a scoped caller; an admin reads as the workspace does
				const readers: readonly (readonly [Reader, Authority | null])[] = [
					[workspace, null],
					[caller, rep]
				];
				for (const [reader, authority] of readers) {
					const o = { actor: authority !== null, text: false };
					const wheres = Array.from({ length: 12 }, () => gen('orders', 0, o));
					const browser =
						authority === null ? cat : viewCatalog(yield* exposure(manifest, authority));
					const preds: Pred[] = [];
					for (const w of wheres) {
						const p = yield* where(cat, 'orders', w);
						expect(yield* where(cat, 'orders', JSON.parse(JSON.stringify(w)))).toEqual(p);
						expect((yield* decode_view(browser, 'orders', { where: w })).dropped).toEqual([]);
						expect(yield* Effect.flip(where(cat, 'orders', corrupt('orders', w)))).toMatchObject({
							code: 'invalid'
						});
						preds.push(p);
					}
					const results = yield* db.read(
						yield* Effect.forEach(preds, (p) =>
							where_sql(cat, 'orders', p, readOptions(reader, bindings))
						)
					);
					const env = { cat, bindings, authority };
					// the reader's scope may be relational, which only SQL decides: the rows an always-true read admits
					const [all] = yield* db.read([
						yield* where_sql(
							cat,
							'orders',
							{ t: 'const', value: true },
							readOptions(reader, bindings)
						)
					]);
					const admitted = new Set(present(all).rows.map((r) => r.id));
					const inScope = (r: RowData) => admitted.has(r.id);
					let telling = 0,
						compared = 0;
					const scoped = present(rows.orders).filter(inScope).length;
					preds.forEach((p, i) => {
						if (relational(p)) return;
						compared++;
						const js = present(rows.orders)
							.filter((r) => inScope(r) && evaluate(env, 'orders', p, r))
							.map((r) => r.id)
							.sort();
						expect({
							w: JSON.stringify(wheres[i]),
							ids: present(results[i]).rows.map((r) => r.id)
						}).toEqual({ w: JSON.stringify(wheres[i]), ids: js });
						if (js.length > 0 && js.length < scoped) telling++;
					});
					// most predicates split the rows: an all-empty or all-full run would prove nothing
					expect(telling).toBeGreaterThan(compared / 3);
					// text ordering follows the database collation, which the JS evaluator does not model: SQL only
					const text = Array.from({ length: 3 }, () => gen('orders', 0, { ...o, text: true }));
					yield* db.read(
						yield* Effect.forEach(text, (w) =>
							where(cat, 'orders', w).pipe(
								Effect.flatMap((p) => where_sql(cat, 'orders', p, readOptions(reader, bindings)))
							)
						)
					);
				}
			})
	);
	it.live(
		'explicit pages walk every row once in order_by-then-id order; a cursor is bound to its query',
		() =>
			Effect.gen(function* () {
				yield* setup();
				for (const order_by of [{ note: 'asc' }, [{ status: 'asc' }, { note: 'desc' }]]) {
					const seen: string[] = [];
					let after: string | undefined;
					do {
						const page = Schema.decodeUnknownSync(Page)(
							(yield* run(
								workspace,
								yield* read(cat, 'orders', {
									order_by,
									limit: 7,
									...(after === undefined ? {} : { after }),
									select: { total: true, note: true, status: true }
								})
							))[0]
						);
						expect(page.rows.length).toBeLessThanOrEqual(7);
						seen.push(...page.rows.map((r) => Schema.decodeUnknownSync(Schema.String)(r.id)));
						after = page.next ?? undefined;
					} while (after !== undefined);
					const all = Schema.decodeUnknownSync(Page)(
						(yield* run(
							workspace,
							yield* read(cat, 'orders', { order_by, all: true, select: { total: true } })
						))[0]
					).rows.map((r) => r.id);
					expect(seen).toEqual(all);
					expect(new Set(seen).size).toBe(ORDERS.length);
				}
				const byTotal = Schema.decodeUnknownSync(Page)(
					(yield* run(
						workspace,
						yield* read(cat, 'orders', {
							order_by: { total: 'desc' },
							all: true,
							select: { total: true }
						})
					))[0]
				).rows;
				const totals = byTotal.map((r) => Number(Schema.decodeUnknownSync(Schema.String)(r.total)));
				expect(totals).toEqual([...totals].sort((a, b) => b - a));
				const first = Schema.decodeUnknownSync(Page)(
					(yield* run(workspace, yield* read(cat, 'orders', { limit: 3 })))[0]
				);
				expect(
					yield* Effect.flip(
						run(
							workspace,
							yield* read(cat, 'orders', {
								limit: 3,
								after: present(first.next),
								where: { qty: { gt: 0 } }
							})
						)
					)
				).toMatchObject({ code: 'bad_cursor' });
				// (the same rows in the same order, whatever is read of each)
				const further = Schema.decodeUnknownSync(Page)(
					(yield* run(
						workspace,
						yield* read(cat, 'orders', {
							limit: 3,
							after: present(first.next),
							select: { id: true }
						})
					))[0]
				);
				const second = Schema.decodeUnknownSync(Page)(
					(yield* run(
						workspace,
						yield* read(cat, 'orders', { limit: 3, after: present(first.next) })
					))[0]
				);
				expect(further.rows.map(({ id }) => id)).toEqual(second.rows.map(({ id }) => id));
				expect((yield* run(workspace, yield* read(cat, 'orders', { limit: 0 })))[0]).toEqual({
					rows: [],
					next: null
				});
			})
	);
	it.live(
		'nearest first: a point orders by great-circle distance from a point, pages by cursor, rows without a point last',
		() =>
			Effect.gen(function* () {
				yield* setup();
				const at = { lat: 3.5, lng: 101.5 };
				const rad = (d: number) => (d * Math.PI) / 180;
				const metres = (p: { lat: number; lng: number }) =>
					6371008.8 *
					2 *
					Math.asin(
						Math.sqrt(
							Math.sin(rad(p.lat - at.lat) / 2) ** 2 +
								Math.cos(rad(at.lat)) *
									Math.cos(rad(p.lat)) *
									Math.sin(rad(p.lng - at.lng) / 2) ** 2
						)
					);
				const want = [...ORDERS]
					.sort((x, y) =>
						x.spot === null
							? y.spot === null
								? x.id.localeCompare(y.id)
								: 1
							: y.spot === null
								? -1
								: metres(x.spot) - metres(y.spot) || x.id.localeCompare(y.id)
					)
					.map((o) => o.id);
				const order_by = { spot: { near: at } };
				const seen: string[] = [];
				let after: string | undefined;
				do {
					const page = Schema.decodeUnknownSync(Page)(
						(yield* run(
							workspace,
							yield* read(cat, 'orders', {
								order_by,
								limit: 7,
								...(after === undefined ? {} : { after }),
								select: { spot: true }
							})
						))[0]
					);
					seen.push(...page.rows.map((r) => Schema.decodeUnknownSync(Schema.String)(r.id)));
					after = page.next ?? undefined;
				} while (after !== undefined);
				expect(seen).toEqual(want);
				// through a one-relation's point is the same key shape; a non-point field is refused
				expect(
					(yield* Effect.flip(read(cat, 'orders', { order_by: { total: { near: at } }, limit: 5 })))
						.message
				).toMatch(/not a point/);
				yield* read(cat, 'orders', { order_by: { spot: { near: { lat: 99, lng: 1 } } }, limit: 5 }); // the grammar checks shape, not range
			})
	);
	it.live(
		'a related sort key orders by the target field, pages through it by cursor, and needs the target in the query',
		() =>
			Effect.gen(function* () {
				yield* setup();
				const acc = new Map(ACCOUNTS.map((a) => [a.id, a]));
				const ord = new Map(ORDERS.map((o) => [o.id, o]));
				const by_id = (
					x: {
						id: string;
					},
					y: {
						id: string;
					}
				) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
				const walk = Effect.fnUntraced(function* (
					reader: Reader,
					model: string,
					order_by: Json,
					limit: number
				) {
					const seen: string[] = [];
					let after: string | undefined;
					do {
						const page = Schema.decodeUnknownSync(Page)(
							(yield* run(
								reader,
								yield* read(cat, model, {
									order_by,
									limit,
									...(after === undefined ? {} : { after })
								})
							))[0]
						);
						seen.push(...page.rows.map((r) => Schema.decodeUnknownSync(Schema.String)(r.id)));
						after = page.next ?? undefined;
					} while (after !== undefined);
					return seen;
				});
				// one hop: account name ascending (distinct first letters: the database collation and JS agree), then id
				const byName = [...ORDERS]
					.sort(
						(x, y) =>
							present(acc.get(x.account)).name.localeCompare(present(acc.get(y.account)).name) ||
							by_id(x, y)
					)
					.map((o) => o.id);
				expect(
					Schema.decodeUnknownSync(Page)(
						(yield* run(
							workspace,
							yield* read(cat, 'orders', { order_by: { account: { name: 'asc' } }, all: true })
						))[0]
					).rows.map((r) => r.id)
				).toEqual(byName);
				expect(yield* walk(workspace, 'orders', { account: { name: 'asc' } }, 7)).toEqual(byName);
				// two hops, descending
				const byOrderAccount = [...LINES]
					.sort(
						(x, y) =>
							present(acc.get(present(ord.get(y.order)).account)).name.localeCompare(
								present(acc.get(present(ord.get(x.order)).account)).name
							) || by_id(x, y)
					)
					.map((l) => l.id);
				expect(
					yield* walk(workspace, 'lines', { order: { account: { name: 'desc' } } }, 9)
				).toEqual(byOrderAccount);
				// a nullable target field: nulls first descending, as an own field; then an own key; every row once across pages
				const mixed: Json = [{ account: { region: 'desc' } }, { total: 'asc' }];
				const all = Schema.decodeUnknownSync(Page)(
					(yield* run(workspace, yield* read(cat, 'orders', { order_by: mixed, all: true })))[0]
				).rows.map((r) => Schema.decodeUnknownSync(Schema.String)(r.id));
				const region = (id: string) => present(acc.get(present(ord.get(id)).account)).region;
				expect(
					all
						.slice(0, all.filter((id) => region(id) === null).length)
						.every((id) => region(id) === null)
				).toBe(true);
				expect(yield* walk(workspace, 'orders', mixed, 5)).toEqual(all);
				expect(new Set(all).size).toBe(ORDERS.length);
				// a caller: in scope only, same order; a cursor is bound to its related key
				const scoped = byName.filter(
					(id) => present(acc.get(present(ord.get(id)).account)).region === 'north'
				);
				expect(yield* walk(caller, 'orders', { account: { name: 'asc' } }, 4)).toEqual(scoped);
				const first = Schema.decodeUnknownSync(Page)(
					(yield* run(
						caller,
						yield* read(cat, 'orders', { order_by: { account: { name: 'asc' } }, limit: 3 })
					))[0]
				);
				expect(
					yield* Effect.flip(
						run(
							caller,
							yield* read(cat, 'orders', {
								order_by: { account: { region: 'asc' } },
								limit: 3,
								after: present(first.next)
							})
						)
					)
				).toMatchObject({ code: 'bad_cursor' });
				// a target field the query's layer omits and an unread target refuse; the workspace sorts by any of them
				const brief = yield* catalog_for(cat, 'orders', 'brief');
				const asClerk = (order_by: Json) =>
					read(brief, 'orders', { order_by, limit: 5 }).pipe(
						Effect.flatMap((ir) => run(clerkReads, as_brief(ir)))
					);
				const clerkReads: Reader = { as: 'caller', authority: clerk };
				expect(yield* Effect.flip(asClerk({ account: { secret: 'asc' } }))).toMatchObject({
					code: 'invalid_input'
				});
				expect(
					Schema.decodeUnknownSync(Page)(
						(yield* asClerk({ account: { name: 'asc' } }))[0]
					).rows.map((r) => r.id)
				).toEqual(scoped.slice(0, 5));
				// unread: neither the accounts grant nor the orders grant's account layer
				const { accounts: _accounts, ...withoutAccounts } = rep.models;
				const { 'orders.account': _layer, ...ordersRead } = present(
					present(rep.models.orders).read['default']
				);
				const noAccounts: Reader = {
					as: 'caller',
					authority: {
						...rep,
						models: {
							...withoutAccounts,
							orders: { ...present(rep.models.orders), read: { default: ordersRead } }
						}
					}
				};
				expect(
					yield* Effect.flip(
						run(
							noAccounts,
							yield* read(cat, 'orders', { order_by: { account: { name: 'asc' } }, limit: 5 })
						)
					)
				).toMatchObject({ code: 'invalid_input' });
				expect(
					Schema.decodeUnknownSync(Page)(
						(yield* run(
							workspace,
							yield* read(cat, 'orders', { order_by: { account: { secret: 'asc' } }, limit: 5 })
						))[0]
					).rows
				).toHaveLength(5);
				// the grammar: an arc is not a hop, three hops and a dotted key are invalid
				expect(
					(yield* Effect.flip(
						read(cat, 'notes', { order_by: { about: { name: 'asc' } }, limit: 5 })
					)).message
				).toMatch(/not a one-relation/);
				expect(
					(yield* Effect.flip(
						read(cat, 'lines', {
							order_by: { order: { account: { name: { x: 'asc' } } } },
							limit: 5
						})
					)).message
				).toMatch(/at most 2 relations/);
				expect(
					(yield* Effect.flip(
						read(cat, 'orders', { order_by: { 'account.name': 'asc' }, limit: 5 })
					)).message
				).toMatch(/one \{ field/);
			})
	);
	it.live('one batch is one round trip; identical reads run once', () =>
		Effect.gen(function* () {
			yield* setup();
			const before = reads;
			const a = yield* read(cat, 'accounts', { limit: 2 });
			const out = yield* run(
				workspace,
				a,
				yield* get(cat, 'orders', present(ORDERS[0]).id),
				a,
				yield* aggregate(cat, 'orders', { count: true }).pipe(Effect.mapError(from_store))
			);
			expect(reads - before).toBe(1);
			expect(out[0]).toEqual(out[2]);
			expect(Schema.decodeUnknownSync(JsonRow)(out[1]).id).toBe(present(ORDERS[0]).id);
			expect(out[3]).toEqual({ count: 40 });
		})
	);
	it.live(
		"a batch of N reads is one statement, each read answered as if alone, under the caller's policies",
		() =>
			Effect.gen(function* () {
				yield* setup();
				const batch = [
					yield* read(cat, 'accounts', { all: true, select: { name: true } }),
					yield* read(cat, 'orders', { limit: 3, order_by: { placed: 'desc' } }),
					yield* get(cat, 'orders', present(ORDERS[1]).id),
					yield* get(cat, 'orders', present(ORDERS[2]).id),
					yield* aggregate(cat, 'orders', { count: true, where: { status: { eq: 'open' } } }).pipe(
						Effect.mapError(from_store)
					),
					yield* read(cat, 'lines', {
						all: true,
						where: { sku: { eq: 's1' } },
						select: { amount: true }
					}),
					yield* read(cat, 'notes', { limit: 0 })
				];
				for (const reader of [workspace, caller]) {
					const alone = [];
					for (const one of batch) alone.push((yield* run(reader, one))[0]);
					const [r0, s0] = [reads, statementCount];
					expect(yield* run(reader, ...batch)).toEqual(alone);
					expect([reads - r0, statementCount - s0]).toEqual([1, 1]);
				}
				// the caller sees only its scope in every member: rep reads the north accounts' orders
				const north = new Set(ACCOUNTS.filter((a) => a.region === 'north').map((a) => a.id));
				const [accounts, far] = yield* run(
					caller,
					yield* read(cat, 'accounts', { all: true }),
					yield* get(cat, 'orders', present(ORDERS.find((o) => !north.has(o.account))).id)
				);
				expect(
					Schema.decodeUnknownSync(Page)(accounts)
						.rows.map((r) => r.id)
						.sort()
				).toEqual([...north].sort());
				expect(far).toBeNull();
			})
	);
	/** A list or aggregate read of the `brief` query. */
	const as_brief = (read: ReadIR): ReadIR => {
		if (read.kind !== 'read' && read.kind !== 'aggregate')
			throw new Error('Only a list or aggregate names one query');
		return { ...read, query: 'brief' };
	};
	/** A batch read labelled as a keyed query's member. */
	const member = (read: ReadIR, key: string, cte?: string): ReadIR => {
		if (read.kind !== 'read' && read.kind !== 'get')
			throw new Error('Only native row reads can be keyed members');
		return { ...read, member: key, ...(cte === undefined ? {} : { cte }) };
	};
	it.live(
		"a keyed member reads an earlier member's values inside the one statement, under that member's scope",
		() =>
			Effect.gen(function* () {
				yield* setup();
				const ref = (where: object, cte: string) =>
					read(cat, 'orders', { all: true, where, select: { account: true } }).pipe(
						Effect.map((ir) => member(ir, 'orders', cte))
					);
				const north = ACCOUNTS.filter((a) => a.region === 'north').map((a) => a.id);
				for (const reader of [workspace, caller]) {
					const s0 = statementCount;
					const [accounts, orders] = Schema.decodeUnknownSync(Schema.Tuple([Page, Page]))(
						yield* run(
							reader,
							member(
								yield* read(cat, 'accounts', {
									all: true,
									where: { region: { eq: 'north' } },
									select: { name: true }
								}),
								'accounts',
								'1:accounts'
							),
							yield* ref({ account: { in: { member: '1:accounts', field: 'id' } } }, '1:orders')
						)
					);
					expect(statementCount - s0).toBe(1);
					expect(accounts.rows.map((r) => r.id).sort()).toEqual([...north].sort());
					const expected = ORDERS.filter((o) => north.includes(o.account))
						.map((o) => o.id)
						.sort();
					expect(orders.rows.map((r) => r.id).sort()).toEqual(expected);
				}
				// the referenced rows are the earlier member's as its reader sees them: the rep's accounts are its north ones
				const [, scoped] = Schema.decodeUnknownSync(Schema.Tuple([Page, Page]))(
					yield* run(
						caller,
						member(yield* read(cat, 'accounts', { all: true }), 'accounts', '2:accounts'),
						yield* ref(
							{ not: { account: { in: { member: '2:accounts', field: 'id' } } } },
							'2:orders'
						)
					)
				);
				expect(scoped.rows).toEqual([]);
			})
	);
	it.live(
		"a member reference walks the earlier member's relation arms (a path, through a many arm)",
		() =>
			Effect.gen(function* () {
				yield* setup();
				const north = ACCOUNTS.filter((a) => a.region === 'north').map((a) => a.id);
				const orders = new Set(ORDERS.filter((o) => north.includes(o.account)).map((o) => o.id));
				const s0 = statementCount;
				const [, lines] = Schema.decodeUnknownSync(Schema.Tuple([Page, Page]))(
					yield* run(
						workspace,
						member(
							yield* read(cat, 'accounts', {
								all: true,
								where: { region: { eq: 'north' } },
								select: { name: true, orders: { select: { status: true }, all: true } }
							}),
							'accounts',
							'3:accounts'
						),
						member(
							yield* read(cat, 'lines', {
								all: true,
								where: { order: { in: { member: '3:accounts', field: 'orders.id' } } },
								select: { order: true }
							}),
							'lines',
							'3:lines'
						)
					)
				);
				expect(statementCount - s0).toBe(1);
				expect(lines.rows.map((r) => r.id).sort()).toEqual(
					LINES.filter((l) => orders.has(l.order))
						.map((l) => l.id)
						.sort()
				);
			})
	);
	it.live(
		'an export arm `{ all: true }` returns every related row (no 21-row display cap), in one statement',
		() =>
			Effect.gen(function* () {
				yield* setup();
				const account = present(ACCOUNTS[0]).id;
				for (let i = 0; i < 30; i++)
					yield* query(
						'insert into orders (id, account, status, total, qty, placed, at) values ($1, $2, $3, $4, $5, $6, $7)',
						[id(5, i), account, 'open', '1.00', 1, '2026-09-01', '2026-09-01T00:00:00Z']
					);
				const s0 = statementCount;
				const [page] = Schema.decodeUnknownSync(Schema.Tuple([Page]))(
					yield* run(
						workspace,
						yield* read(cat, 'accounts', {
							all: true,
							select: { name: true, orders: { select: { status: true }, all: true } }
						})
					)
				);
				expect(statementCount - s0).toBe(1);
				const held = page.rows.find((r) => r.id === account)?.orders;
				expect(Array.isArray(held) ? held.length : -1).toBe(
					30 + ORDERS.filter((o) => o.account === account).length
				);
			})
	);
	it.live(
		'a keyed read member past its cap names itself; the rest of the batch is still one statement',
		() =>
			Effect.gen(function* () {
				yield* setup();
				const small = read_engine({ db, manifest, allBytes: 200 });
				const s0 = statementCount;
				expect(
					yield* Effect.flip(
						small.run(
							[
								member(yield* read(cat, 'accounts', { limit: 1 }), 'one'),
								member(yield* read(cat, 'orders', { all: true }), 'every')
							],
							workspace,
							bindings
						)
					)
				).toMatchObject({
					code: 'too_large',
					message: "member 'every': the read of orders is larger than 200 bytes; page it"
				});
				expect(statementCount - s0).toBe(1);
			})
	);
	it.live(
		"each level is scoped by its root's arms for that path, never the layer model's own grants; a layer out of scope is null (a ref) or absent (a list), its root stays",
		() =>
			Effect.gen(function* () {
				yield* setup();
				const north = new Set(ACCOUNTS.filter((a) => a.region === 'north').map((a) => a.id));
				const [accounts, orders, lines, far] = Schema.decodeUnknownSync(
					Schema.Tuple([Page, Page, Page, Schema.Json])
				)(
					yield* run(
						caller,
						yield* read(cat, 'accounts', {
							all: true,
							select: { name: true, orders: { select: { status: true }, all: true } }
						}),
						yield* read(cat, 'orders', {
							all: true,
							select: { account: { select: { name: true } } }
						}),
						yield* read(cat, 'lines', {
							all: true,
							select: { order: { select: { status: true } } }
						}),
						yield* get(cat, 'orders', present(ORDERS.find((o) => !north.has(o.account))).id)
					)
				);
				expect(accounts.rows.map((r) => r.id).sort()).toEqual([...north].sort());
				expect(
					accounts.rows.flatMap((r) => Schema.decodeUnknownSync(Schema.Array(JsonRow))(r.orders))
						.length
				).toBe(ORDERS.filter((o) => north.has(o.account)).length);
				expect(orders.rows.every((r) => r.account !== null)).toBe(true);
				expect(orders.rows.length).toBe(ORDERS.filter((o) => north.has(o.account)).length);
				expect(lines.rows.length).toBe(LINES.length);
				// lines' policy reads every order through `lines.order`: the orders grant is never consulted
				expect(lines.rows.every((r) => r.order !== null)).toBe(true);
				expect(far).toBeNull();
				// a `where` on the layer narrows that layer only: a line of a southern order keeps its row, its order nulls
				const northern: Pred = {
					t: 'one',
					rel: 'account',
					target: 'accounts',
					pred: { t: 'cmp', field: 'region', op: 'eq', arg: { _tag: 'Lit', value: 'north' } }
				};
				const narrowed: Reader = {
					as: 'caller',
					authority: {
						...rep,
						key: 'narrowed',
						models: {
							...rep.models,
							lines: {
								...present(rep.models['lines']),
								read: {
									default: {
										lines: [{ policy: 'rep', where: { t: 'const', value: true } }],
										'lines.order': [{ policy: 'rep', where: northern }]
									}
								}
							}
						}
					}
				};
				const [narrow] = Schema.decodeUnknownSync(Schema.Tuple([Page]))(
					yield* run(
						narrowed,
						yield* read(cat, 'lines', {
							all: true,
							select: { order: { select: { status: true } } }
						})
					)
				);
				expect(narrow.rows.length).toBe(LINES.length);
				expect(narrow.rows.filter((r) => r.order === null).length).toBe(
					LINES.filter((l) => !north.has(present(ORDERS.find((o) => o.id === l.order)).account))
						.length
				);
			})
	);
	it.live(
		"a query is its fields: one it omits neither filters, orders, selects nor aggregates; its rows are its grant's; an ungranted query is forbidden",
		() =>
			Effect.gen(function* () {
				yield* setup();
				const brief = yield* catalog_for(cat, 'orders', 'brief');
				const clerkReads: Reader = { as: 'caller', authority: clerk };
				const asBrief = (q: { [k: string]: Json }) =>
					read(brief, 'orders', q).pipe(Effect.flatMap((ir) => run(clerkReads, as_brief(ir))));
				const north = new Set(ACCOUNTS.filter((a) => a.region === 'north').map((a) => a.id));
				const [page] = Schema.decodeUnknownSync(Schema.Tuple([Page]))(
					yield* asBrief({
						all: true,
						select: { status: true, account: { select: { name: true } } }
					})
				);
				expect(page.rows.map((r) => r.id).sort()).toEqual(
					ORDERS.filter((o) => north.has(o.account))
						.map((o) => o.id)
						.sort()
				);
				expect(page.rows.every((r) => r.account !== null && !('total' in r))).toBe(true);
				for (const q of [
					{ all: true, where: { total: { gt: '500' } } },
					{ all: true, order_by: { total: 'asc' } },
					{ all: true, select: { total: true } },
					{ all: true, select: { account: { select: { secret: true } } } }
				])
					expect(yield* Effect.flip(asBrief(q))).toMatchObject({
						code: expect.stringMatching(/^invalid/)
					});
				const max = yield* aggregate(brief, 'orders', { max: ['total'] }).pipe(
					Effect.mapError(from_store)
				);
				expect(yield* Effect.flip(run(clerkReads, { ...max, query: 'brief' }))).toMatchObject({
					code: expect.stringMatching(/^invalid/)
				});
				// the clerk holds no `default` query of orders
				expect(
					yield* Effect.flip(run(clerkReads, yield* read(cat, 'orders', { all: true })))
				).toMatchObject({ code: 'forbidden' });
			})
	);
	it.effect(
		'a read of a query its caller does not hold logs one warn line naming the asked and held queries',
		() =>
			Effect.gen(function* () {
				const lines: LogEvent[] = [];
				const logged = read_engine({
					db,
					manifest,
					logs: Context.get(
						yield* Layer.build(
							Logs.fromAbi({ write: (event) => void lines.push(event), query: async () => [] })
						),
						Logs
					)
				});
				const clerkReads: Reader = { as: 'caller', authority: clerk };
				expect(
					yield* Effect.flip(
						logged.run([yield* read(cat, 'orders', { all: true })], clerkReads, bindings)
					)
				).toMatchObject({
					code: 'forbidden',
					message:
						"no held policy grants reading 'orders' as its 'default' query; the caller holds 'brief'"
				});
				expect(lines).toMatchObject([
					{
						severity: 'warn',
						event: 'read.refused',
						run: null,
						attributes: {
							by: 'person',
							person: 'u1',
							model: 'orders',
							output: 'default',
							holds: ['brief']
						}
					}
				]);
			})
	);
	it.live(
		'concurrent gets keep the query they name: a caller holding only that query is answered',
		() =>
			Effect.gen(function* () {
				// its own database: one a finished test released may be closed or handed on by the pool
				yield* setup();
				const brief = (id: string) =>
					get(cat, 'orders', id).pipe(
						Effect.map((ir): ReadIR => (ir.kind === 'get' ? { ...ir, query: 'brief' } : ir))
					);
				const gets = [yield* brief(present(ORDERS[0]).id), yield* brief(present(ORDERS[1]).id)];
				const answers = yield* run({ as: 'caller', authority: clerk }, ...gets);
				expect(answers).toHaveLength(2);
			})
	);
	it.live(
		'a workspace row is its stored and computed fields; a caller default row omits json; an explicit select returns it',
		() =>
			Effect.gen(function* () {
				yield* setup();
				const [ws, call] = Schema.decodeUnknownSync(
					Schema.Tuple([Schema.Tuple([JsonRow]), Schema.Tuple([JsonRow])])
				)(
					yield* Effect.all(
						[
							run(workspace, yield* get(cat, 'accounts', present(ACCOUNTS[0]).id)),
							run(caller, yield* get(cat, 'accounts', present(ACCOUNTS[0]).id))
						],
						{ concurrency: 'unbounded' }
					)
				);
				expect(ws[0]).toMatchObject({
					name: 'alpha acme',
					secret: 'shh',
					revision: 1,
					shout: 'ALPHA ACME'
				});
				expect(call[0]).toMatchObject({ shout: 'ALPHA ACME', secret: 'shh' });
				const [dflt, explicit] = Schema.decodeUnknownSync(Schema.Tuple([Page, Page]))(
					yield* run(
						workspace,
						yield* read(cat, 'orders', { limit: 1 }),
						yield* read(cat, 'orders', { limit: 1, select: { doc: true, span: true, color: true } })
					)
				);
				expect(ws[0]).toHaveProperty('created_at');
				const cdefault = Schema.decodeUnknownSync(Page)(
					(yield* run(caller, yield* read(cat, 'orders', { limit: 1 })))[0]
				);
				expect(cdefault.rows[0]).not.toHaveProperty('doc');
				expect(dflt.rows[0]).toHaveProperty('doc');
				expect(present(explicit.rows[0]).doc).toEqual({ big: present(explicit.rows[0]).id });
				expect(Object.keys(present(explicit.rows[0])).sort()).toEqual([
					'color',
					'doc',
					'id',
					'span'
				]);
			})
	);
	it.live(
		'a named search ranks by the index, re-ranks limit × candidates exactly, and returns a page',
		() =>
			Effect.gen(function* () {
				yield* setup();
				const [answer] = yield* run(
					caller,
					yield* lower_read(manifest, 'view', [
						{ orders: { search: { hue: {} }, fields: ['color'], limit: 2 } }
					])
				);
				const { orders: page } = yield* Schema.decodeUnknownEffect(
					Schema.Struct({
						orders: Schema.Struct({
							rows: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
							next: Schema.NullOr(Schema.String)
						})
					})
				)(answer);
				const out = page.rows;
				expect(page.next).toBeNull();
				const north = new Set(ACCOUNTS.filter((a) => a.region === 'north').map((a) => a.id));
				const pool = ORDERS.filter(
					(o) => o.color !== null && o.status !== 'held' && north.has(o.account)
				)
					.map((o) => ({ o, d: Math.hypot(...present(o.color)) }))
					.sort((a, b) => a.d - b.d || a.o.id.localeCompare(b.o.id))
					.slice(0, 6);
				expect(reranked).toBe(Math.min(6, pool.length));
				const expected = pool
					.sort(
						(a, b) =>
							Math.abs(present(present(a.o.color)[0]) - 0.5) -
							Math.abs(present(present(b.o.color)[0]) - 0.5)
					)
					.slice(0, 2)
					.map((x) => x.o.id);
				expect(out.map((r) => r.id)).toEqual(expected);
				expect(typeof present(out[0]).$distance).toBe('number');
			})
	);
	it.live(
		'search: rows matching every word rank first; a model without searchable fields refuses',
		() =>
			Effect.gen(function* () {
				yield* setup();
				const page = Schema.decodeUnknownSync(Page)(
					(yield* run(
						workspace,
						yield* read(cat, 'accounts', { search: 'acme alp', limit: 10, select: { name: true } })
					))[0]
				);
				expect(page.rows.map((r) => r.name)).toEqual(
					expect.arrayContaining(['alpha acme', 'acme north', 'delta acme works'])
				);
				expect(present(page.rows[0]).name).toBe('alpha acme');
				expect(page.rows).toHaveLength(3);
				// a sorted read ranks nothing, so it keeps only the rows matching every word
				const sorted = Schema.decodeUnknownSync(Page)(
					(yield* run(
						workspace,
						yield* read(cat, 'accounts', {
							search: 'acme alp',
							order_by: { name: 'desc' },
							limit: 10,
							select: { name: true }
						})
					))[0]
				);
				expect(sorted.rows.map((r) => r.name)).toEqual(['alpha acme']);
				expect(
					yield* Effect.flip(run(workspace, yield* read(cat, 'lines', { search: 'x', limit: 1 })))
				).toMatchObject({ code: 'invalid' });
			})
	);
	it.live('aggregate: buckets by month and through a one-relation, exact decimal sums, paged', () =>
		Effect.gen(function* () {
			yield* setup();
			const out = Schema.decodeUnknownSync(Page)(
				(yield* run(
					workspace,
					yield* aggregate(cat, 'orders', {
						by: ['account.region', { month: 'placed' }],
						count: true,
						sum: ['total'],
						all: true
					}).pipe(Effect.mapError(from_store))
				))[0]
			);
			const region = (o: (typeof ORDERS)[number]) =>
				present(ACCOUNTS.find((a) => a.id === o.account)).region;
			expect(out.rows.length).toBeGreaterThan(2);
			for (const g of out.rows) {
				const key = Schema.decodeUnknownSync(JsonRow)(g.key);
				const members = ORDERS.filter(
					(o) => region(o) === key['account.region'] && key.placed === '2026-09-01'
				);
				expect(g.count).toBe(members.length);
				const total = Schema.decodeUnknownSync(Schema.Struct({ total: Schema.String }))(
					g.sum
				).total;
				expect(Math.round(Number(total) * 100)).toBe(
					members.reduce((s, o) => s + Math.round(Number(o.total) * 100), 0)
				);
			}
			const p1 = Schema.decodeUnknownSync(Page)(
				(yield* run(
					workspace,
					yield* aggregate(cat, 'orders', { by: ['status'], limit: 2 }).pipe(
						Effect.mapError(from_store)
					)
				))[0]
			);
			// grouped: each bucket counts its rows without `count: true`
			for (const g of p1.rows)
				expect(g.count).toBe(
					ORDERS.filter(
						(o) =>
							o.status ===
							Schema.decodeUnknownSync(Schema.Struct({ status: Schema.String }))(g.key).status
					).length
				);
			const p2 = Schema.decodeUnknownSync(Page)(
				(yield* run(
					workspace,
					yield* aggregate(cat, 'orders', {
						by: ['status'],
						count: true,
						limit: 2,
						after: p1.next
					}).pipe(Effect.mapError(from_store))
				))[0]
			);
			expect(
				[...p1.rows, ...p2.rows].map(
					(r) => Schema.decodeUnknownSync(Schema.Struct({ status: Schema.String }))(r.key).status
				)
			).toEqual(['closed', 'held', 'open']);
			expect(p2.next).toBeNull();
		})
	);
	it.live(
		'`all` past its cap is too_large, never clamped; a relation arm with a limit is cut to it',
		() =>
			Effect.gen(function* () {
				yield* setup();
				// the row caps (10,000 / 50,000) take the same refusal as the byte cap: proving them is a benchmark, not a test
				const small = read_engine({ db, manifest, allBytes: 1000 });
				expect(
					yield* Effect.flip(
						small.run([yield* read(cat, 'orders', { all: true })], workspace, bindings)
					)
				).toMatchObject({ code: 'too_large' });
				const limited = Schema.decodeUnknownSync(Schema.Struct({ lines: Schema.Array(JsonRow) }))(
					(yield* run(
						workspace,
						yield* get(cat, 'orders', present(LINES[0]).order, { select: { lines: { limit: 1 } } })
					))[0]
				);
				expect(limited.lines).toHaveLength(1);
			})
	);
	it.live(
		'a nested layer with no limit answers every row of each parent or is refused past the cap, never cut; with a limit it answers that many',
		() =>
			Effect.gen(function* () {
				yield* setup();
				const account = present(ACCOUNTS[0]).id;
				const ask = (orders: { limit?: number }) =>
					lower_read(manifest, 'view', [
						{
							accounts: {
								where: { id: { eq: account } },
								fields: ['name'],
								orders: { fields: ['status'], ...orders }
							}
						}
					]);
				const held = Effect.fnUntraced(function* (orders: { limit?: number }) {
					const [answer] = yield* run(workspace, yield* ask(orders));
					return Schema.decodeUnknownSync(
						Schema.Struct({
							accounts: Schema.Struct({
								rows: Schema.Tuple([Schema.Struct({ orders: Schema.Array(JsonRow) })])
							})
						})
					)(answer).accounts.rows[0].orders.length;
				});
				expect(yield* held({})).toBe(ORDERS.filter((o) => o.account === account).length);
				expect(yield* held({ limit: 2 })).toBe(2);
				// the database answers a layer with no limit one row past the cap; that answer is made up here, not stored
				const over = JSON.stringify({
					id: account,
					orders: Array.from({ length: LIMITS.page.relationArm + 1 }, () => ({}))
				});
				const past = read_engine({
					manifest,
					db: TenantDb.typed({
						...db,
						read: (statements) =>
							Effect.succeed(statements.map(() => ({ rows: [{ j: over }], affected: 0 })))
					})
				});
				expect(yield* Effect.flip(past.run([yield* ask({})], workspace, bindings))).toMatchObject({
					code: 'too_large',
					message: `relation 'orders' holds more than ${LIMITS.page.relationArm} rows; state a limit`
				});
			})
	);
	it.live(
		'a page ends at one crossing of row bytes, its cursor after the last row that fits; a row past it is too_large',
		() =>
			Effect.gen(function* () {
				yield* setup();
				const mib = 1024 * 1024;
				yield* exec(
					`insert into notes (id, about__accounts, body) select gen_random_uuid(), '${present(ACCOUNTS[0]).id}', repeat('x', ${mib}) from generate_series(1, 6)`
				);
				const seen: string[] = [];
				let after: string | undefined;
				let pages = 0;
				do {
					const page = Schema.decodeUnknownSync(Page)(
						(yield* run(
							workspace,
							yield* read(cat, 'notes', {
								limit: 50,
								...(after === undefined ? {} : { after }),
								select: { body: true }
							})
						))[0]
					);
					// the database stopped the page: no more than one crossing ever reached the engine
					expect(JSON.stringify(page.rows).length).toBeLessThanOrEqual(LIMITS.crossingBytes);
					seen.push(...page.rows.map((r) => Schema.decodeUnknownSync(Schema.String)(r.id)));
					after = page.next ?? undefined;
					pages++;
				} while (after !== undefined);
				expect(pages).toBe(2);
				expect(new Set(seen).size).toBe(NOTES.length + 6);
				yield* exec(
					`update notes set body = repeat('x', ${5 * mib}) where id = '${present(NOTES[0]).id}'`
				);
				expect(
					yield* Effect.flip(
						run(
							workspace,
							yield* read(cat, 'notes', {
								where: { id: { eq: present(NOTES[0]).id } },
								limit: 1,
								select: { body: true }
							})
						)
					)
				).toMatchObject({
					code: 'too_large',
					message: `a row of notes is larger than ${LIMITS.crossingBytes} bytes; \`omit\` the fields it does not need`
				});
			})
	);
});
