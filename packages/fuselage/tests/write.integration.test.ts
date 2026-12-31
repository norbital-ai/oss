// engine/write on PGlite: one guarantee per test (45 hook, 70).
import type { Chain } from '../src/engine/write/sql.ts';
import type { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Layer, Schema, Stream } from 'effect';
import {
	TenantDb as TenantDbService,
	type TenantDbShape as TenantDb
} from '../src/engine/db/tenant-db.ts';
import { db_error, type Lock } from '@norbital-ai/host-api';
import type { Json } from '../src/decl/values.ts';
import type { ApprovalSnapshot } from '../src/protocol/approval-flow.ts';
import {
	LIMITS,
	type GuestOutcome,
	type Invocation,
	type Outcome
} from '../src/engine/contracts.ts';
import { PgliteDb, type PgliteClient } from '@norbital-ai/host-api/node';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { catalog_of } from '../src/engine/access/pred.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { type ApprovalHook, type WriteEngine } from '../src/engine/write/act.ts';
import { executeCommit, type Commit } from '../src/engine/write/commit.ts';
import { restorer, restore_source, seed } from '../src/engine/write/seed.ts';
import { aggregate, read } from '@norbital-ai/store';
import type { GuestShape } from '../src/engine/services.ts';
import { FuselageError, from_store } from '../src/protocol/errors.ts';
import { bridge_on, open } from './write-p2.fixture.ts';
import {
	admin,
	arm,
	authority,
	grants,
	manifest,
	member,
	NOW,
	TODAY,
	write_arm
} from './write-fixture.ts';
import { act_one, acts_on, type OneAct } from './support/act-one.ts';
import { with_each } from './support/guest-each.ts';
import { required } from './support/required.ts';

let pg: PGlite, db: TenantDb;
const count = { reads: 0, writes: 0 };
const native = { active: 0, batches: 0, streams: 0 };
let n = 0;
const fixtureFor = (schema: EngineManifest) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			pg = yield* TestDb.open(schema);
			const client: PgliteClient = {
				query: (text, params) => pg.query(text, params),
				exec: (text) => pg.exec(text),
				execProtocol: pg.execProtocol.bind(pg),
				parsers: pg.parsers,
				transaction: (body) => {
					let entered = false;
					return pg
						.transaction(async (tx) => {
							expect(native.streams).toBe(0);
							entered = true;
							native.active++;
							native.batches++;
							return await body(tx);
						})
						.finally(() => {
							if (entered) native.active--;
						});
				}
			};
			db = TenantDbService.typed(PgliteDb.make(client));
			const inner = db;
			db = TenantDbService.typed({
				read: (statements) => (count.reads++, inner.read(statements)),
				write: (statement, lock) => (count.writes++, inner.write(statement, lock)),
				transaction: (batch) => (count.writes++, inner.transaction(batch))
			});
			count.reads = 0;
			count.writes = 0;
		})
	);
/** The write workspace plus the models a few rules need: a ref onto `lines`, an arc, json shapes, checks, a sys_user ref. */
const ext = {
	...manifest,
	models: {
		...manifest.models,
		projects: {
			description: 'A project',
			record_label: 'record.title',
			fields: {
				title: { kind: 'text' },
				profile: {
					kind: 'json',
					optional: true,
					shape: {
						kind: 'object',
						fields: {
							grade: { kind: 'enum', values: ['a', 'b'] },
							weight: { kind: 'number', optional: true }
						}
					}
				},
				stock: { kind: 'int', default: 0 }
			},
			check: {
				stock_not_negative: { stock: { gte: 0 } },
				bare: { stock: { lte: 1000 } }
			}
		},
		quotes: {
			description: 'A quote',
			record_label: 'record.title',
			fields: { title: { kind: 'text' } }
		},
		activities: {
			description: 'An activity',
			record_label: 'record.subject',
			fields: { subject: { kind: 'text' } }
		},
		notes: {
			description: 'A note',
			record_label: 'record.body',
			fields: { body: { kind: 'text' } }
		}
	},
	relationships: {
		...manifest.relationships,
		'activities.regarding': { to: ['projects', 'quotes'], optional: true, inverse: 'activities' },
		'projects.owner': { to: 'sys_user', optional: true, default: { var: 'actor.id' } },
		'notes.line': { to: 'lines', inverse: 'notes' }
	},
	exposures: {
		...manifest.exposures,
		projects: {
			queries: { default: { projects: { fields: 'all' } } },
			create: { columns: { projects: ['title', 'profile', 'stock', 'owner'] } }
		},
		quotes: {
			queries: { default: { quotes: { fields: 'all' } } },
			create: { columns: { quotes: ['title'] } }
		},
		activities: {
			queries: { default: { activities: { fields: 'all' } } },
			create: { columns: { activities: ['subject', 'regarding'] } },
			update: { columns: { activities: ['regarding'] } }
		},
		notes: {
			queries: { default: { notes: { fields: 'all' } } },
			create: { columns: { notes: ['body', 'line'] } }
		}
	}
} satisfies EngineManifest;
// one schema for the file: `ext` holds every model `manifest` does, so plain acts run on it unchanged
const fixture = fixtureFor(ext);

/** Observe the actual source's pulls and finalizer, including a bounded chunk's early close. */
const outsideBatch = <A, E, R>(source: Stream.Stream<A, E, R>) =>
	Stream.unwrap(
		Effect.sync(() => {
			expect(native.active).toBe(0);
			native.streams++;
			return source.pipe(
				Stream.tap(() => Effect.sync(() => expect(native.active).toBe(0))),
				Stream.ensuring(
					Effect.sync(() => {
						expect(native.active).toBe(0);
						native.streams--;
					})
				)
			);
		})
	);

type Over = Partial<OneAct> & Pick<OneAct, 'verb' | 'input'>;
/**
 * A write engine whose guest answers each policy `check` (`kind: 'policy'`, `'<policy>.<model>.<op>'`) with the verdict
 * data `verdict` gives, recording every invocation; it runs no other body.
 */
const checking = (
	verdict: (inv: Invocation) => Json,
	calls: Invocation[] = []
): Partial<WriteEngine> => ({
	guest: with_each({
		invokeProgram: () =>
			Effect.die(new Error('This fixture does not execute supplied guest programs.')),
		invoke: (inv) =>
			Effect.sync((): GuestOutcome => {
				calls.push(inv);
				return { kind: 'ok', output: inv.kind === 'policy' ? verdict(inv) : null };
			})
	})
});
const orderColumns = manifest.exposures['orders']?.update?.columns ?? {};
const run = (over: Over, engine: Partial<WriteEngine> = {}) =>
	act_one(
		{ manifest, db, ...engine },
		{
			model: 'orders',
			key: `key-${n}`,
			issuedAt: NOW,
			authority: admin,
			bindings: { now: NOW, today: TODAY, tz: 'UTC' },
			invocationId: `inv-${n++}`,
			...over
		}
	);
const rows = (sql: string) =>
	Effect.tryPromise({ try: () => pg.query<Record<string, Json>>(sql), catch: db_error }).pipe(
		Effect.map((result) => result.rows)
	);
const one = (sql: string) => rows(sql).pipe(Effect.map((rows) => required(rows[0])));
const committed = (o: Outcome) => {
	if (o.kind !== 'committed' && o.kind !== 'pending_approval') throw new Error(JSON.stringify(o));
	return o;
};
const order = Effect.fn('Test.order')(function* (
	title = 'desk',
	lines: { label: string; amount: string }[] = []
) {
	const o = committed((yield* run({ verb: 'create', input: [{ title, lines }] })).outcome);
	return required(o.records.find((r) => r.model === 'orders')).id;
});

describe('engine/write: one statement per act', () => {
	it.effect('rejects an act whose UTF-8 input exceeds the byte limit before writing', () =>
		Effect.gen(function* () {
			const title = '界'.repeat(Math.ceil(LIMITS.act.inputBytes / 3));
			const { outcome } = yield* run({ verb: 'create', input: [{ title }] });
			expect(outcome).toMatchObject({ kind: 'refused', code: 'overflow' });
			expect(count.writes).toBe(0);
		})
	);

	it.effect('an update that changes nothing answers unchanged through the one batch pipeline', () =>
		Effect.gen(function* () {
			const id = yield* order('unchanged desk');
			const { outcome } = yield* run({
				verb: 'update',
				input: [{ target: id, set: { title: 'unchanged desk' } }]
			});
			expect(outcome).toMatchObject({ kind: 'committed', unchanged: [{ model: 'orders', id }] });
		}).pipe(Effect.provide(fixture))
	);

	it.effect(
		'a plain create commits in one write statement with its seq, roll-ups and history',
		() =>
			Effect.gen(function* () {
				const { outcome, captured } = yield* run({
					verb: 'create',
					input: [
						{
							title: 'desk',
							lines: [
								{ label: 'a', amount: '40' },
								{ label: 'b', amount: '110.50' }
							]
						}
					]
				});
				expect(count).toEqual({ reads: 0, writes: 1 });
				expect(committed(outcome).records).toHaveLength(3);
				expect(yield* one(`select number, total::text, big_lines, revision from orders`)).toEqual({
					number: 'PO-2026-0001',
					total: '150.50',
					big_lines: 1,
					revision: 1
				});
				expect(
					Number((yield* one(`select count(*) from fus_history where cause = 'direct'`))['count'])
				).toBe(3);
				expect(captured.map((c) => c.op)).toEqual(['create', 'create', 'create']);
			}).pipe(Effect.provide(fixture))
	);

	it.effect(
		'an unmarked replay writes nothing and returns the first outcome byte for byte; a new body is keyReuse',
		() =>
			Effect.gen(function* () {
				const first = yield* run({
					verb: 'create',
					input: [{ title: 'desk' }],
					key: 'same',
					invocationId: 'a'
				});
				const again = yield* run({
					verb: 'create',
					input: [{ title: 'desk' }],
					key: 'same',
					invocationId: 'b'
				});
				expect(JSON.stringify(again.outcome)).toBe(JSON.stringify(first.outcome));
				expect(again.captured).toEqual([]);
				expect(yield* one(`select count(*)::int n from orders`)).toEqual({ n: 1 });
				expect(yield* one(`select value from fus_seq`)).toEqual({ value: 1 });
				const marked = yield* run({
					verb: 'create',
					input: [{ title: 'desk' }],
					key: 'same',
					retry: true
				});
				expect(JSON.stringify(marked.outcome)).toBe(JSON.stringify(first.outcome));
				expect(
					(yield* run({ verb: 'create', input: [{ title: 'chair' }], key: 'same' })).outcome
				).toMatchObject({ kind: 'refused', code: 'key_reuse' });
			}).pipe(Effect.provide(fixture))
	);

	it.effect('rateLimited at the commit re-check is a failed commit and is never recorded', () =>
		Effect.gen(function* () {
			const rate = [{ rule: 'act', bucket: 'a', limit: 1, windowStart: NOW }];
			committed((yield* run({ verb: 'create', input: [{ title: 'a' }], rate })).outcome);
			expect(
				(yield* run({ verb: 'create', input: [{ title: 'b' }], rate, key: 'r2' })).outcome
			).toMatchObject({ kind: 'refused', code: 'rate_limited' });
			expect(
				yield* rows(
					`select 1 from fus_idem_outcome o join fus_idem i using (key) where i.key <> ''`
				)
			).toHaveLength(1);
		}).pipe(Effect.provide(fixture))
	);
});

describe('engine/write: rows', () => {
	it.effect('a native constraint failure rolls back every root and child in the batch', () =>
		Effect.gen(function* () {
			const result = yield* run({
				verb: 'create',
				input: [
					{ title: 'Duplicate', lines: [{ label: 'First child', amount: '12' }] },
					{ title: 'Duplicate', lines: [{ label: 'Second child', amount: '21' }] }
				]
			});
			expect(result.outcome).toMatchObject({ kind: 'refused', code: 'unique' });
			expect(yield* rows('select id from orders')).toEqual([]);
			expect(yield* rows('select id from lines')).toEqual([]);
			expect(
				yield* rows("select revision from fus_history where collection in ('orders', 'lines')")
			).toEqual([]);
		}).pipe(Effect.provide(fixture))
	);

	it.effect(
		'a child change moves its parent roll-up in one derived write; nothing is deleted by omission',
		() =>
			Effect.gen(function* () {
				const id = yield* order('desk', [
					{ label: 'a', amount: '40' },
					{ label: 'b', amount: '60' }
				]);
				const [a] = yield* rows(`select id::text from lines order by label`);
				committed(
					(yield* run({ verb: 'update', input: [{ target: id, set: { note: 'n', lines: {} } }] }))
						.outcome
				);
				expect(yield* one(`select count(*)::int n from lines`)).toEqual({ n: 2 });
				const { captured } = yield* run({
					verb: 'update',
					input: [
						{
							target: id,
							set: {
								note: 'm',
								lines: { update: [{ target: String(required(a)['id']), set: { amount: '140' } }] }
							}
						}
					]
				});
				expect(captured.filter((c) => c.model === 'orders').map((c) => c.cause)).toEqual([
					'direct'
				]);
				expect(yield* one(`select total::text, big_lines, revision from orders`)).toEqual({
					total: '200',
					big_lines: 1,
					revision: 3
				});
				committed(
					(yield* run({
						model: 'lines',
						verb: 'update',
						input: [{ target: String(required(a)['id']), set: { amount: '1' } }]
					})).outcome
				);
				expect(yield* one(`select total::text, big_lines, revision from orders`)).toEqual({
					total: '61',
					big_lines: 0,
					revision: 4
				});
				expect(
					yield* one(`select count(*)::int n from fus_history where cause = 'derived'`)
				).toEqual({ n: 1 });
			}).pipe(Effect.provide(fixture))
	);

	it.effect(
		'a moved revision is a conflict; a no-op update names what held its values; upsert matches by id, creates without one, and keep writes nothing',
		() =>
			Effect.gen(function* () {
				const id = yield* order('desk');
				committed(
					(yield* run({
						verb: 'update',
						input: [{ target: id, set: { note: 'x' } }],
						observed: { [id]: 1 }
					})).outcome
				);
				expect(
					(yield* run({
						verb: 'update',
						input: [{ target: id, set: { note: 'b' } }],
						observed: { [id]: 1 }
					})).outcome
				).toEqual({ kind: 'conflict', records: [{ model: 'orders', id }] });
				expect(
					(yield* run({ verb: 'update', input: [{ target: id, set: { note: 'x' } }] })).outcome
				).toEqual({
					kind: 'committed',
					output: [null],
					records: [],
					unchanged: [{ model: 'orders', id }]
				});
				const kept = committed(
					(yield* run({ verb: 'upsert', input: [{ id, note: 'y' }], on_conflict: 'keep' })).outcome
				);
				expect(kept).toMatchObject({ output: [[id]], records: [] });
				const updated = committed(
					(yield* run({ verb: 'upsert', input: [{ id, note: 'y' }], on_conflict: 'update' }))
						.outcome
				);
				expect(updated).toMatchObject({ output: [[id]], records: [{ id, revision: 3 }] });
				const made = (yield* run({
					verb: 'upsert',
					input: [{ title: 'chair' }],
					on_conflict: 'update'
				})).outcome;
				if (made.kind !== 'committed') throw new Error(JSON.stringify(made));
				expect(made.output).toEqual([[required(made.records[0]).id]]);
				expect(
					(yield* run({
						verb: 'upsert',
						input: [{ id: '0199a000-0000-7000-8000-0000000000aa', note: 'x' }],
						on_conflict: 'update'
					})).outcome
				).toMatchObject({ code: 'not_found', field: 'id' });
			}).pipe(Effect.provide(fixture))
	);
});

describe('engine/write: model rules', () => {
	it.effect(
		'state transitions respect grants and explicit model locks protect administrators, children and deletion',
		() =>
			Effect.gen(function* () {
				expect(
					(yield* run({ verb: 'create', input: [{ title: 'x', status: 'submitted' }] })).outcome
				).toMatchObject({ code: 'invalid_input', field: 'status' });
				const id = yield* order('desk', [{ label: 'a', amount: '1' }]);
				expect(
					(yield* run({
						verb: 'update',
						input: [{ target: id, set: { status: 'submitted' } }],
						authority: authority({ orders: grants('orders', { moves: {} }) })
					})).outcome
				).toMatchObject({ code: 'forbidden', field: 'status' });
				committed(
					(yield* run({ verb: 'update', input: [{ target: id, set: { status: 'submitted' } }] }))
						.outcome
				);
				expect(
					(yield* run({ verb: 'update', input: [{ target: id, set: { title: 'y' } }] })).outcome
				).toMatchObject({ code: 'locked', field: 'title' });
				committed(
					(yield* run({ verb: 'update', input: [{ target: id, set: { note: 'allowed' } }] }))
						.outcome
				);
				// the owned child re-tests its parent's state under FOR SHARE inside the statement: a recorded refusal
				const [line] = yield* rows(`select id::text from lines`);
				count.writes = 0;
				expect(
					(yield* run({
						model: 'lines',
						verb: 'update',
						input: [{ target: String(required(line)['id']), set: { amount: '2' } }]
					})).outcome
				).toMatchObject({ code: 'locked' });
				expect(count.writes).toBe(2);
				expect((yield* run({ verb: 'delete', input: [{ target: id }] })).outcome).toMatchObject({
					code: 'locked'
				});
				committed(
					(yield* run({ verb: 'update', input: [{ target: id, set: { status: 'draft' } }] }))
						.outcome
				);
				committed((yield* run({ verb: 'delete', input: [{ target: id }] })).outcome);
			}).pipe(Effect.provide(fixture))
	);
});

describe('engine/write: the caller', () => {
	it.effect(
		'out of read scope is notFound; a column outside `columns` is forbidden before any check; a denying check refuses',
		() =>
			Effect.gen(function* () {
				const id = yield* order('secret');
				const notMine = {
					t: 'cmp',
					field: 'title',
					op: 'ne',
					arg: { _tag: 'Lit', value: 'secret' }
				} as const;
				expect(
					(yield* run({
						verb: 'update',
						input: [{ target: id, set: { note: 'x' } }],
						authority: authority({
							orders: grants('orders', { read: { default: { orders: [arm(notMine)] } } })
						})
					})).outcome
				).toMatchObject({ code: 'not_found' });
				const calls: Invocation[] = [];
				const deny = checking(() => ({ kind: 'refuse', message: 'Not this order.' }), calls);
				expect(
					(yield* run(
						{
							verb: 'update',
							input: [{ target: id, set: { note: 'x' } }],
							authority: authority({
								orders: grants('orders', { update: [write_arm({ orders: ['title'] }, true)] })
							})
						},
						deny
					)).outcome
				).toMatchObject({ code: 'forbidden', field: 'note' });
				expect(calls).toEqual([]);
				expect(
					(yield* run(
						{
							verb: 'update',
							input: [{ target: id, set: { note: 'x' } }],
							authority: authority({
								orders: grants('orders', { update: [write_arm(orderColumns, true)] })
							})
						},
						deny
					)).outcome
				).toMatchObject({
					kind: 'refused',
					code: 'refused',
					message: 'Not this order.',
					rule: 'p.orders.update'
				});
				expect(calls.map(({ kind, target }) => [kind, target])).toEqual([
					['policy', 'p.orders.update']
				]);
				expect(yield* one(`select note from orders where id = '${id}'`)).toEqual({ note: null });
			}).pipe(Effect.provide(fixture))
	);

	it.effect('a create check judges the whole batch, nested layers included, in one call', () =>
		Effect.gen(function* () {
			const calls: Invocation[] = [];
			const upperOnly = checking((inv) => {
				const rows = Schema.decodeUnknownSync(
					Schema.Array(Schema.Struct({ after: Schema.Struct({ title: Schema.String }) }))
				)(inv.input).map(({ after }) => after);
				const row = rows.findIndex((r) => r.title !== r.title.toUpperCase());
				return row < 0
					? { kind: 'allow' }
					: { kind: 'refuse', message: 'Titles are upper case.', at: { row, field: 'title' } };
			}, calls);
			const caller = authority({
				orders: grants('orders', {
					create: [write_arm(manifest.exposures['orders']?.create?.columns ?? {}, true)]
				})
			});
			const batch = [
				{ title: 'DESK', lines: [{ label: 'a', amount: '1' }] },
				{ title: 'chair', lines: [{ label: 'b', amount: '2' }] }
			];
			expect(
				(yield* run({ verb: 'create', input: batch, authority: caller }, upperOnly)).outcome
			).toMatchObject({ kind: 'refused', code: 'refused', row: 1, field: 'title' });
			expect(yield* rows(`select title from orders`)).toEqual([]);
			expect(calls).toHaveLength(1);
			// the check reads its rows across the guest wire: decimals travel tagged
			const wired = batch.map(({ title, lines }) => ({
				title,
				lines: lines.map(({ label, amount }) => ({ label, amount }))
			}));
			expect(calls[0]).toMatchObject({
				kind: 'policy',
				target: 'p.orders.create',
				input: wired.map((set) => ({ before: null, set, after: { ...set, status: 'draft' } }))
			});
			committed(
				(yield* run(
					{
						verb: 'create',
						input: [required(batch[0]), { ...required(batch[1]), title: 'CHAIR' }],
						authority: caller
					},
					upperOnly
				)).outcome
			);
			expect(calls).toHaveLength(2);
			expect(yield* rows(`select label from lines order by label`)).toEqual([
				{ label: 'a' },
				{ label: 'b' }
			]);
		}).pipe(Effect.provide(fixture))
	);
});

const callbackRows = (invocation: Invocation) =>
	Schema.decodeUnknownSync(
		Schema.Array(
			Schema.Struct({
				before: Schema.NullOr(Schema.Record(Schema.String, Schema.Json)),
				set: Schema.Record(Schema.String, Schema.Json),
				after: Schema.Record(Schema.String, Schema.Json)
			})
		)
	)(invocation.input).map(({ set }) => set);

function callbackEngine(
	body: (inv: Invocation) => GuestOutcome,
	calls: Invocation[] = []
): Partial<WriteEngine> {
	const orders = manifest.exposures['orders'];
	if (orders?.create === undefined || orders.update === undefined)
		throw new Error('The callback fixture needs create and update contracts');
	return {
		manifest: {
			...manifest,
			exposures: {
				...manifest.exposures,
				orders: {
					...orders,
					create: { ...orders.create, transform: true },
					update: { ...orders.update, transform: true }
				}
			}
		},
		guest: with_each({
			invokeProgram: () =>
				Effect.die(new Error('This fixture does not execute supplied guest programs.')),
			invoke: (inv) => Effect.sync(() => (calls.push(inv), body(inv)))
		})
	};
}

describe('engine/write: per-verb callbacks', () => {
	it.effect('a refusal is recorded, so a replay answers it without running guest code again', () =>
		Effect.gen(function* () {
			const calls: Invocation[] = [];
			const engine = callbackEngine(
				() => ({ kind: 'refused', message: 'no desks', field: 'title' }),
				calls
			);
			const first = yield* run({ verb: 'create', input: [{ title: 'desk' }], key: 'g' }, engine);
			expect(first.outcome).toEqual({
				kind: 'refused',
				code: 'refused',
				message: 'no desks',
				field: 'title',
				rule: 'orders.create'
			});
			const replay = yield* run(
				{ verb: 'create', input: [{ title: 'desk' }], key: 'g', retry: true },
				engine
			);
			expect(replay.outcome).toEqual(first.outcome);
			expect(calls).toHaveLength(1);
		}).pipe(Effect.provide(fixture))
	);
});

describe('engine/write: locks and queued pieces', () => {
	it.effect(
		'a callback that read takes one sorted SHARE ROW EXCLUSIVE lock over fingerprinted read tables only',
		() =>
			Effect.gen(function* () {
				const locks: (Lock | undefined)[] = [];
				const inner = db;
				db = TenantDbService.typed({
					read: inner.read,
					write: (statement, lock) => (locks.push(lock), inner.write(statement, lock)),
					transaction: (batch) => (locks.push(batch.lock), inner.transaction(batch))
				});
				const engine = {
					...callbackEngine((inv) => ({ kind: 'ok', output: callbackRows(inv) })),
					bridge: () => ({ cross: () => Effect.succeed([]), tables: () => ['tags'] })
				};
				committed((yield* run({ verb: 'create', input: [{ title: 'a' }] }, engine)).outcome);
				expect(locks).toEqual([{ tables: ['tags'], mode: 'SHARE ROW EXCLUSIVE' }]);
			}).pipe(Effect.provide(fixture))
	);

	it.effect(
		'a plain write with no read fingerprints takes no table-wide SHARE ROW EXCLUSIVE lock',
		() =>
			Effect.gen(function* () {
				const locks: (Lock | undefined)[] = [];
				const inner = db;
				db = TenantDbService.typed({
					read: inner.read,
					write: (statement, lock) => (locks.push(lock), inner.write(statement, lock)),
					transaction: (batch) => (locks.push(batch.lock), inner.transaction(batch))
				});
				committed((yield* run({ verb: 'create', input: [{ title: 'plain' }] })).outcome);
				expect(locks).toEqual([undefined]);
			}).pipe(Effect.provide(fixture))
	);

	it.effect('queued runs and notices are pieces of the statement, behind the gate', () =>
		Effect.gen(function* () {
			const x: Commit = {
				key: 'q',
				digest: 'd',
				issuedAt: NOW,
				now: NOW,
				today: TODAY,
				actor: admin.actor,
				writer: { starter: null, actor: 'test', depth: 0, visitor: false },
				writes: [],
				rate: [],
				output: null,
				runs: [
					{
						id: 'r1',
						automation: 'remind',
						input: { a: 1 },
						due_at: NOW,
						cause: 'schedule',
						depth: 0,
						key: 'once'
					}
				],
				notices: [
					{
						id: 'n1',
						to: [{ user: 'u' }],
						title: 'Hi',
						body: null,
						link: null,
						once: 'notice-once',
						attachments: []
					}
				]
			};
			// the notice's member has email switched on: their notice also goes out there
			yield* db.write({
				text: `WITH member AS (INSERT INTO sys_user (id, email, name) VALUES ('u', 'u@acme.co', 'U') RETURNING id)
				INSERT INTO fus_notification_preferences (member, channel) SELECT id, 'email' FROM member`,
				params: []
			});
			yield* executeCommit(db, manifest, catalog_of(manifest), x);
			yield* executeCommit(db, manifest, catalog_of(manifest), {
				...x,
				runs: [{ ...required(x.runs[0]), id: 'r2' }]
			});
			// the notice queues its own mail run, once, like the rest, and none for a channel nobody switched on
			expect(
				yield* one(`select (select count(*)::int from sys_run where automation = 'remind') r, (select count(*)::int from sys_run where automation = 'fuselage.mail') d,
			(select count(*)::int from sys_run where automation in ('fuselage.sms', 'notifications.deliver')) other,
			(select count(*)::int from sys_notification) n`)
			).toEqual({ r: 1, d: 1, other: 0, n: 1 });
			yield* db.write({ text: "DELETE FROM sys_user WHERE id = 'u'", params: [] });
		}).pipe(Effect.provide(fixture))
	);
});

describe('engine/write: approval hook points', () => {
	it.effect(
		'a create its check approves commits provisionally under the request the hook opens',
		() =>
			Effect.gen(function* () {
				const request_id = '0199a000-0000-7000-8000-0000000000aa';
				const snapshot: ApprovalSnapshot = {
					steps: [{ name: 'Finance', teams: ['finance'], users: [], required: 1 }],
					superseded_by: []
				};
				const routed = authority({
					orders: grants('orders', {
						create: [write_arm(manifest.exposures['orders']?.create?.columns ?? {}, true)]
					})
				});
				const routes: Parameters<ApprovalHook['route']>[0][] = [];
				const approval: ApprovalHook = {
					route: (request) =>
						Effect.sync(() => {
							routes.push(request);
							return {
								request_id,
								route: snapshot,
								pieces: (c: Chain) => {
									// the commit reads the opened request from the approval engine's `ap_state` piece; this seam persists none
									c.cte('ap_state', "SELECT NULL::uuid AS id, '[]'::jsonb AS records WHERE false");
								}
							};
						}),
					resubmit: () => Effect.die('This create does not resubmit an approval request')
				};
				const calls: Invocation[] = [];
				const engine: Partial<WriteEngine> = {
					guest: with_each({
						invokeProgram: () => Effect.die('The approval hook test does not execute programs'),
						invoke: (invocation) =>
							Effect.sync(() => {
								calls.push(invocation);
								return { kind: 'ok', output: { kind: 'approve', flow: snapshot } };
							})
					}),
					approval
				};
				const o = (yield* run(
					{ verb: 'create', input: [{ title: 'held' }], authority: routed },
					engine
				)).outcome;
				expect(o).toMatchObject({ kind: 'pending_approval', request_id });
				const [created] = yield* rows(`select id::text from orders`);
				expect(calls.map(({ kind, target }) => [kind, target])).toEqual([
					['policy', 'p.orders.create']
				]);
				expect(routes).toHaveLength(1);
				expect(routes[0]).toMatchObject({
					model: 'orders',
					record: created?.['id'],
					action: 'create',
					flow: snapshot,
					records: [{ id: created?.['id'], action: 'create', values: { title: 'held' } }]
				});
				expect(o).toMatchObject({
					records: [{ model: 'orders', id: created?.['id'], revision: 1 }]
				});
				expect(yield* rows(`select request::text from fus_history`)).toEqual([
					{ request: request_id }
				]);
			}).pipe(Effect.provide(fixture))
	);
});

describe('engine/write: seed mode (X-13)', () => {
	it.effect(
		'restores rows as given, derives roll-ups, refuses drift, and the next number follows the highest seeded',
		() =>
			Effect.gen(function* () {
				const o = '0199a000-0000-4000-8000-000000000001';
				const pack = {
					orders: [
						{ id: o, title: 'seeded', number: 'PO-2026-0042', status: 'submitted', total: '5.00' }
					],
					lines: [{ id: '0199a000-0000-4000-8000-000000000002', label: 'a', amount: '5', order: o }]
				};
				// each model is read once, as it is restored, in relationship order (a pack is never in memory whole)
				const reads: string[] = [];
				const streamed = restore_source(pack);
				const batches = native.batches;
				expect(
					yield* seed(
						manifest,
						db,
						{
							models: ['lines', 'orders'],
							rows: (c, from) =>
								outsideBatch(
									Stream.unwrap(Effect.sync(() => (reads.push(c), streamed.rows(c, from))))
								)
						},
						NOW
					)
				).toEqual({ inserted: 2 });
				expect(reads).toEqual(['orders', 'lines']);
				expect(native.batches).toBeGreaterThan(batches);
				expect(native.active).toBe(0);
				expect(native.streams).toBe(0);
				expect(yield* seed(manifest, db, restore_source(pack), NOW)).toEqual({ inserted: 0 });
				expect(yield* one(`select status, total::text from orders`)).toEqual({
					status: 'submitted',
					total: '5'
				});
				expect(
					(yield* Effect.flip(
						seed(
							manifest,
							db,
							restore_source({
								orders: [
									{
										...required(pack.orders[0]),
										id: '0199a000-0000-4000-8000-000000000003',
										title: 'x',
										number: 'PO-2026-0001',
										total: '9'
									}
								]
							}),
							NOW
						)
					)).message
				).toMatch(/SeedDrift|total/);
				committed((yield* run({ verb: 'create', input: [{ title: 'next' }] })).outcome);
				expect(yield* one(`select number from orders where title = 'next'`)).toEqual({
					number: 'PO-2026-0043'
				});
			}).pipe(Effect.provide(fixture))
	);
	it.effect(
		'restores in bounded 1 MiB steps, admitting an oversized row alone, then derives roll-ups and counters',
		() =>
			Effect.gen(function* () {
				const o = '0199a000-0000-4000-8000-000000000011';
				// Each row just over the 1 MiB byte target owns its own chunk.
				const label = 'x'.repeat(1024 * 1024 + 1);
				const pack = {
					orders: [
						{ id: o, title: 'stepped', number: 'PO-2026-0007', status: 'submitted', total: '2.00' }
					],
					lines: [1, 2].map((i) => ({
						id: `0199a000-0000-4000-8000-00000000002${i}`,
						label,
						amount: '1',
						order: o
					}))
				};
				const reads: (readonly [string, number])[] = [];
				const streamed = restore_source(pack);
				const restore = yield* restorer(
					manifest,
					db,
					{
						models: ['lines', 'orders'],
						rows: (c, from) =>
							outsideBatch(
								Stream.unwrap(Effect.sync(() => (reads.push([c, from]), streamed.rows(c, from))))
							)
					},
					NOW
				);
				const steps: boolean[] = [];
				let more = true;
				while (more) {
					more = yield* restore.step;
					steps.push(more);
					expect(native.active).toBe(0);
					expect(native.streams).toBe(0);
				}
				// orders, the two chunks of lines, the orders' roll-ups, then the comparison and counters
				expect(steps).toEqual([true, true, true, true, false]);
				expect(reads).toEqual([
					['orders', 0],
					['lines', 0],
					['lines', 1]
				]);
				expect(restore.inserted()).toBe(3);
				expect(yield* restore.step).toBe(false);
				// The given total spans both chunks.
				expect(yield* one(`select total::text from orders`)).toEqual({ total: '2' });
			}).pipe(Effect.provide(fixture))
	);
	it.effect('derives roll-ups a page of 2000 parents per step, however many a seed holds', () =>
		Effect.gen(function* () {
			const id = (group: string, i: number) =>
				`0199a000-0000-4000-${group}-${String(i).padStart(12, '0')}`;
			const orders = Array.from({ length: 2001 }, (_, i) => ({
				id: id('8001', i),
				title: `paged ${i}`,
				number: `PO-2026-${String(i + 100).padStart(4, '0')}`,
				status: 'submitted',
				total: '3.00'
			}));
			const pack = {
				orders,
				lines: orders.map((order, i) => ({
					id: id('8002', i),
					label: 'a',
					amount: '3',
					order: order.id
				}))
			};
			const restore = yield* restorer(manifest, db, restore_source(pack), NOW);
			const steps: boolean[] = [];
			let more = true;
			while (more) steps.push((more = yield* restore.step));
			// orders, lines, two pages of roll-ups, then the comparison and counters
			expect(steps).toEqual([true, true, true, true, false]);
			expect(yield* one(`select count(*)::int as n from orders where total = 3`)).toEqual({
				n: 2001
			});
			// a wrong given total on a later page is still caught
			const again = Array.from({ length: 2001 }, (_, i) => ({
				id: id('8003', i),
				title: `again ${i}`,
				number: `PO-2026-${String(i + 3000).padStart(4, '0')}`,
				status: 'submitted',
				total: i === 2000 ? '4' : '3.00'
			}));
			const lines = again.map((order, i) => ({
				id: id('8004', i),
				label: 'a',
				amount: '3',
				order: order.id
			}));
			expect(
				(yield* Effect.flip(seed(manifest, db, restore_source({ orders: again, lines }), NOW)))
					.message
			).toMatch(/SeedDrift|total/);
		}).pipe(Effect.provide(fixture))
	);
});

describe('engine/write: references read scopes; mutations answer to their own check', () => {
	it.effect(
		'loads only read scopes for a reference, while real mutations still answer to their check',
		() =>
			Effect.gen(function* () {
				const parent = yield* order('draft-parent', [{ label: 'a', amount: '1' }]);
				const line = String(
					(yield* one(`select id::text from lines where "order" = '${parent}'`))['id']
				);
				// the lines check stands in for a read of the parent's status, once it is no longer a draft
				const lines = checking(() => ({
					kind: 'refuse',
					message: 'The order is no longer a draft.'
				}));
				const caller = authority({
					lines: grants('lines', {
						create: [write_arm({ lines: ['label', 'amount', 'order'] }, true)],
						delete: [{ policy: 'p', check: true }]
					}),
					notes: grants('notes', { create: [write_arm({ notes: ['body', 'line'] })] })
				});
				const reference = (body: string) =>
					run(
						{
							model: 'notes',
							verb: 'create',
							input: [{ body, line }],
							authority: caller
						},
						{ manifest: ext }
					);
				count.reads = 0;
				expect((yield* reference('draft reference')).outcome.kind).toBe('committed');
				expect(count.reads).toBe(1);
				committed(
					(yield* run({
						verb: 'update',
						input: [{ target: parent, set: { status: 'submitted' } }]
					})).outcome
				);
				count.reads = 0;
				expect((yield* reference('locked reference')).outcome.kind).toBe('committed');
				expect(count.reads).toBe(1);
				const result = yield* run(
					{ model: 'lines', verb: 'delete', input: [{ target: line }], authority: caller },
					{ manifest: ext, ...lines }
				);
				expect(result.outcome).toMatchObject({
					kind: 'refused',
					code: 'refused',
					rule: 'p.lines.delete'
				});
				expect(result.captured).toEqual([]);
				expect(yield* rows('SELECT body FROM notes ORDER BY body')).toEqual([
					{ body: 'draft reference' },
					{ body: 'locked reference' }
				]);
				expect(yield* rows('SELECT amount::text FROM lines')).toEqual([{ amount: '1' }]);
			}).pipe(Effect.provide(fixture))
	);
});

describe('engine/write: field kinds the template migration found (arcs, json shapes, checks, sys_user refs)', () => {
	if (member.kind !== 'member') throw new Error('The write fixture actor is a member');
	const owner = member;
	const extended = Effect.gen(function* () {
		yield* Effect.tryPromise({
			try: () =>
				pg.query(`INSERT INTO sys_user (id, email, name) VALUES ($1, $2, 'Ana')`, [
					owner.id,
					owner.email
				]),
			catch: db_error
		});
	});
	const write = (model: string, verb: 'create' | 'update', input: readonly Json[]) =>
		run({ model, verb, input }, { manifest: ext }).pipe(Effect.map((r) => r.outcome));
	const created = (o: Outcome) => {
		const id = committed(o).records[0]?.id;
		if (id === undefined) throw new Error('create returned no record');
		return id;
	};

	it.effect(
		'a batch create answers in input order; an exclusive arc takes either target only; json shapes and model checks refuse; a sys_user ref defaults to the actor',
		() =>
			Effect.gen(function* () {
				yield* extended;
				const titles = ['B', 'C', 'A'];
				const out = committed(
					yield* write(
						'quotes',
						'create',
						titles.map((title) => ({ title }))
					)
				);
				const byId = new Map(
					(yield* rows(`select id::text, title from quotes`)).map((r) => [r['id'], r['title']])
				);
				expect(out.records.map((r) => byId.get(r.id))).toEqual(titles);
				const q = required(out.records[0]).id;
				const p = created(
					yield* write('projects', 'create', [{ title: 'p', profile: { grade: 'a', weight: 2 } }])
				);
				expect(yield* one(`select owner::text from projects where id = '${p}'`)).toEqual({
					owner: owner.id
				});
				const a = created(
					yield* write('activities', 'create', [
						{ subject: 's', regarding: { model: 'quotes', id: q } }
					])
				);
				committed(
					yield* write('activities', 'update', [
						{ target: a, set: { regarding: { model: 'projects', id: p } } }
					])
				);
				expect(
					yield* write('activities', 'create', [
						{ subject: 's', regarding: { model: 'cases', id: q } }
					])
				).toMatchObject({ kind: 'refused', code: 'invalid_input', field: 'regarding' });
				expect(
					yield* write('activities', 'create', [
						{ subject: 's', regarding: { model: 'projects', id: q } }
					])
				).toMatchObject({ kind: 'refused', code: 'not_found', field: 'regarding' });
				expect(
					yield* write('projects', 'create', [{ title: 'p2', profile: { grade: 'a', extra: 1 } }])
				).toMatchObject({ kind: 'refused', code: 'invalid_input', field: 'profile' });
				expect(yield* write('projects', 'create', [{ title: 'p3', stock: -1 }])).toMatchObject({
					kind: 'refused',
					code: 'check',
					message: "the record breaks the rule 'stock_not_negative'"
				});
				expect(yield* write('projects', 'create', [{ title: 'p4', stock: 1001 }])).toMatchObject({
					kind: 'refused',
					code: 'check',
					message: "the record breaks the rule 'bare'"
				});
			}).pipe(Effect.provide(fixture))
	);
});

it.live('callback-read-race: the loser replays once, re-reads the moved quota, and refuses', () =>
	Effect.gen(function* () {
		const { db } = yield* open(ext);
		const orders = manifest.exposures['orders'];
		if (orders?.create === undefined)
			throw new Error('The race fixture has no orders create contract');
		const callbacks: EngineManifest = {
			...manifest,
			exposures: {
				...manifest.exposures,
				orders: { ...orders, create: { ...orders.create, transform: true } }
			}
		};
		// orders are capped at two: the create callback counts them and refuses the third
		let invoked = 0,
			arrived = 0;
		const both = yield* Deferred.make<void>();
		const guest: GuestShape = with_each({
			invokeProgram: () =>
				Effect.die(new Error('This fixture does not execute supplied guest programs.')),
			invoke: (inv, bridge) =>
				Effect.gen(function* () {
					const racing = ++invoked === 2 || invoked === 3;
					const [a] = yield* bridge.cross([
						{
							_tag: 'read',
							read: yield* aggregate(catalog_of(callbacks), 'orders', { count: true }).pipe(
								Effect.mapError(from_store)
							)
						}
					]);
					if (a?.ok !== true)
						return yield* Effect.fail(
							FuselageError.make('bad_answer', 'guest', 'The quota read failed.')
						);
					const { count: n } = yield* Schema.decodeUnknownEffect(
						Schema.Struct({ count: Schema.Number })
					)(a.value).pipe(
						Effect.mapError((error) =>
							FuselageError.make('bad_answer', 'guest', error.message, error)
						)
					);
					if (racing) {
						if (++arrived === 2) yield* Deferred.succeed(both, undefined);
						yield* Deferred.await(both);
					}
					const outcome: GuestOutcome =
						n >= 2
							? { kind: 'refused', message: 'quota' }
							: { kind: 'ok', output: callbackRows(inv) };
					return outcome;
				}).pipe(Effect.orDie)
		});
		const e = { manifest: callbacks, db, guest, bridge: bridge_on(db, callbacks) };
		const create = (title: string) =>
			act_one(e, {
				model: 'orders',
				verb: 'create',
				input: [{ title }],
				key: title,
				issuedAt: NOW,
				authority: admin,
				bindings: { now: NOW, today: TODAY, tz: 'UTC' },
				invocationId: `inv-${title}`
			});
		yield* create('first');
		const [a, b] = yield* Effect.all([create('a'), create('b')], { concurrency: 'unbounded' });
		expect(
			[a.outcome, b.outcome]
				.map((o) => (o.kind === 'refused' ? `refused:${o.message}` : o.kind))
				.sort()
		).toEqual(['committed', 'refused:quota']);
		expect(
			yield* db.value(Schema.Number, {
				text: 'select count(*)::int as n from orders',
				params: []
			})
		).toBe(2);
		expect(invoked).toBe(4); // 'first', a, b, and b's one replay
	})
);

describe('engine/write: release audit reproductions', () => {
	it.effect(
		'F: two acts on disjoint fields of one row both commit; overlapping fields still conflict',
		() =>
			Effect.gen(function* () {
				const id = yield* order('disjoint');
				const seen = Number(
					(yield* one(`select revision from orders where id = '${id}'`))['revision']
				);
				const edit = (set: { note?: string; title?: string }) =>
					run({ verb: 'update', input: [{ target: id, set }], observed: { [id]: seen } });
				const [note, title] = yield* Effect.all(
					[edit({ note: 'mine' }), edit({ title: 'theirs' })],
					{
						concurrency: 'unbounded'
					}
				);
				committed(note.outcome);
				committed(title.outcome);
				expect(yield* one(`select note, title, revision from orders where id = '${id}'`)).toEqual({
					note: 'mine',
					title: 'theirs',
					revision: seen + 2
				});
				// both observed `seen`: the second to set `note` meets the first's change to it
				const now = seen + 2;
				const outcomes = yield* Effect.all(
					[
						run({
							verb: 'update',
							input: [{ target: id, set: { note: 'a' } }],
							observed: { [id]: now }
						}),
						run({
							verb: 'update',
							input: [{ target: id, set: { note: 'b', title: 'c' } }],
							observed: { [id]: now }
						})
					],
					{ concurrency: 'unbounded' }
				);
				expect(outcomes.map((r) => r.outcome.kind).sort()).toEqual(['committed', 'conflict']);
			}).pipe(Effect.provide(fixture))
	);

	it.effect(
		'F: a write whose callback read a field another write has since moved fails as a conflict',
		() =>
			Effect.gen(function* () {
				const orders = required(manifest.exposures['orders']?.update);
				const reading: EngineManifest = {
					...manifest,
					exposures: {
						...manifest.exposures,
						orders: {
							...required(manifest.exposures['orders']),
							update: { ...orders, transform: true }
						}
					}
				};
				// the update's transform reads the orders' notes (a balance), then writes what it was given
				const guest: GuestShape = with_each({
					invokeProgram: () =>
						Effect.die(new Error('This fixture does not execute supplied guest programs.')),
					invoke: (inv, bridge) =>
						Effect.gen(function* () {
							const query = yield* read(catalog_of(reading), 'orders', {
								all: true,
								select: { note: true }
							}).pipe(Effect.mapError(from_store));
							const [answer] = yield* bridge.cross([{ _tag: 'read', read: query }]);
							if (answer?.ok !== true)
								return yield* FuselageError.make('bad_answer', 'guest', 'The read failed.');
							const outcome: GuestOutcome = { kind: 'ok', output: callbackRows(inv) };
							return outcome;
						}).pipe(Effect.orDie)
				});
				const engine = { manifest: reading, guest, bridge: bridge_on(db, reading) };
				const id = yield* order('read');
				const seen = Number(
					(yield* one(`select revision from orders where id = '${id}'`))['revision']
				);
				committed(
					(yield* run({ verb: 'update', input: [{ target: id, set: { note: 'moved' } }] })).outcome
				);
				const late = yield* run(
					{
						verb: 'update',
						input: [{ target: id, set: { title: 'late' } }],
						observed: { [id]: seen }
					},
					engine
				);
				expect(late.outcome).toEqual({ kind: 'conflict', records: [{ model: 'orders', id }] });
				// a sibling act's callback reading the table counts too: here only the create reads, the stale update does not
				const create = required(manifest.exposures['orders']?.create);
				const sibling: EngineManifest = {
					...manifest,
					exposures: {
						...manifest.exposures,
						orders: {
							...required(manifest.exposures['orders']),
							create: { ...create, transform: true }
						}
					}
				};
				const batch = yield* acts_on({
					manifest: sibling,
					db,
					guest,
					bridge: bridge_on(db, sibling)
				})({
					from: 'Client',
					name: 'orders.batch',
					key: 'sibling-read',
					issuedAt: NOW,
					authority: admin,
					bindings: { now: NOW, today: TODAY, tz: 'UTC' },
					invocationId: 'inv-sibling-read',
					acts: [
						{ model: 'orders', verb: 'create', input: [{ title: 'receipt' }] },
						{
							model: 'orders',
							verb: 'update',
							input: [{ target: id, set: { title: 'late' } }],
							observed: { [id]: seen }
						}
					]
				});
				expect(batch.outcome).toEqual({ kind: 'conflict', records: [{ model: 'orders', id }] });
				expect((yield* one(`select title from orders where id = '${id}'`))['title']).toBe('read');
				// neither reading nor setting the moved field, the same update commits
				committed(
					(yield* run({
						verb: 'update',
						input: [{ target: id, set: { title: 'late' } }],
						observed: { [id]: seen }
					})).outcome
				);
			}).pipe(Effect.provide(fixture))
	);

	it.effect(
		'E: a child written since the header was read moves its revision without conflicting its editor',
		() =>
			Effect.gen(function* () {
				const id = yield* order('header', [{ label: 'a', amount: '1' }]);
				const seen = Number(
					(yield* one(`select revision from orders where id = '${id}'`))['revision']
				);
				committed(
					(yield* run({
						model: 'lines',
						verb: 'create',
						input: [{ label: 'b', amount: '2', order: id }]
					})).outcome
				);
				expect(
					Number((yield* one(`select revision from orders where id = '${id}'`))['revision'])
				).toBe(seen + 1);
				committed(
					(yield* run({
						verb: 'update',
						input: [{ target: id, set: { note: 'edited' } }],
						observed: { [id]: seen }
					})).outcome
				);
				// a change to the header's own fields since is still a conflict
				const now = Number(
					(yield* one(`select revision from orders where id = '${id}'`))['revision']
				);
				committed(
					(yield* run({ verb: 'update', input: [{ target: id, set: { note: 'again' } }] })).outcome
				);
				expect(
					(yield* run({
						verb: 'update',
						input: [{ target: id, set: { note: 'stale' } }],
						observed: { [id]: now }
					})).outcome
				).toMatchObject({ kind: 'conflict' });
			}).pipe(Effect.provide(fixture))
	);

	it.effect('A1.11: a restore statement trusts only the rows it restores', () =>
		Effect.gen(function* () {
			const a = yield* order('restored'),
				b = yield* order('bystander');
			for (const id of [a, b])
				committed(
					(yield* run({ verb: 'update', input: [{ target: id, set: { status: 'submitted' } }] }))
						.outcome
				);
			const retitle = (rows: readonly string[]) =>
				Effect.tryPromise({
					try: () =>
						pg.transaction(async (tx) => {
							await tx.query(`select set_config('store.write', $1, true)`, [
								JSON.stringify({ mode: 'restore', rows, actor: null, at: NOW })
							]);
							await tx.query(`update orders set title = title || '!' where id in ($1, $2)`, [a, b]);
						}),
					catch: (error) => error
				});
			// the bystander's lock still holds inside a restore statement
			expect(String(yield* Effect.flip(retitle([`orders/${a}`])))).toMatch(/locked/);
			yield* retitle([`orders/${a}`, `orders/${b}`]);
			expect((yield* one(`select count(*)::int n from orders where title like '%!'`))['n']).toBe(2);
		}).pipe(Effect.provide(fixture))
	);
});
