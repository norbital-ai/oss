// engine/live, protocol/wire and the $fuselage client without a database: one guarantee per test.
import { describe, expect, it, vi } from '@effect/vitest';
import {
	Context,
	Deferred,
	Effect,
	Exit,
	Fiber,
	FiberSet,
	Layer,
	Queue,
	Random,
	Schema,
	Scope,
	Stream
} from 'effect';
import { TestClock } from 'effect/testing';
import { Live, Manifest, Reads, type ReadsShape } from '../src/engine/services.ts';
import { lower_read } from '../src/engine/query/engine.ts';
import { readSnapshot, ReadSnapshots } from '../src/engine/query/snapshot.ts';
import { sourceKeys } from '../src/engine/query/view.ts';
import { get, read, request, type ReadIR } from '../src/protocol/reads.ts';
import { catalog_for, encode_cursor } from '@norbital-ai/store';
import type { Json } from '../src/decl/values.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { catalog_of } from '../src/engine/access/pred.ts';
import type { Authority, Captured, EngineActor } from '../src/engine/contracts.ts';
import { LIVE, LiveHubLive } from '../src/engine/live/hub.ts';
import { NoDb } from './support/no-db.ts';
import { imageOps } from '../src/engine/live/patch.ts';
import { patched } from '../src/engine/live/patch.kernel.ts';
import { create_fuselage, type FuselageConfig, type SyncStatus } from '../src/page/fuselage.ts';
import { liveStream, type EventSourceLike } from '../src/page/stream.ts';
import { FuselageError } from '../src/protocol/errors.ts';
import type { RecordCapabilities } from '../src/protocol/record-contracts.ts';
import { redact, status_of, type Frame } from '../src/protocol/wire.ts';
import { ActBody, DELTA, LiveBody, type WireRead } from '../src/protocol/schema.ts';
import { manifest as fixture } from './engine-fixture.ts';
import type { EngineManifest, GrantData } from '../src/engine/manifest.ts';

// the hub patches a row in place only on a model no check can hold for approval (`approvable`): the fixture's grants
// without their checks, so these routing tests reach the patch paths
const unchecked = (g: GrantData): GrantData => ({
	...g,
	...(g.create === undefined ? {} : { create: {} }),
	...(g.update === undefined ? {} : { update: {} }),
	...(g.delete === undefined ? {} : { delete: {} })
});
const manifest: EngineManifest = {
	...fixture,
	policies: Object.fromEntries(
		Object.entries(fixture.policies).map(([name, p]) => [
			name,
			{
				...p,
				grants: Object.fromEntries(Object.entries(p.grants).map(([c, g]) => [c, unchecked(g)]))
			}
		])
	)
};
const cat = catalog_of(manifest);
const NOW = '2026-09-25T10:00:00.000Z';
const bindings = () => ({ now: NOW, today: '2026-09-25', tz: 'UTC' });
const member = (id: string): EngineActor => ({
	kind: 'member',
	id,
	email: null,
	phone: null,
	external: false,
	teams: [],
	team_path: [],
	admin: false,
	party: null
});
const admin = Effect.runSync(
	compile_authority(manifest, { actor: member('root'), policies: [], admin: true }, 'admin')
);
const rep = Effect.runSync(
	compile_authority(manifest, { actor: member('u1'), policies: ['rep'], admin: false }, 'rep')
);
const order = (over: { [k: string]: Json } = {}) => ({
	id: 'o1',
	title: 'desk',
	region: 'north',
	status: 'draft',
	created_by: 'u1',
	revision: 1,
	...over
});
const cap = (
	old: { [k: string]: Json } | null,
	next: { [k: string]: Json } | null,
	model = 'orders'
): Captured => {
	const row = next ?? old;
	if (row === null) throw new Error('A capture needs its pre- or post-image');
	return {
		model,
		id: String(row['id']),
		op: old === null ? 'create' : next === null ? 'delete' : 'update',
		revision: 1,
		transaction: '1',
		old,
		new: next,
		cause: 'direct'
	};
};

const makeHub = (run: ReadsShape['run'], source = manifest) =>
	Effect.map(
		Layer.build(
			LiveHubLive.pipe(
				Layer.provide(
					Layer.mergeAll(Layer.succeed(Manifest, source), Layer.succeed(Reads, { run }), NoDb)
				)
			)
		),
		(context) => Context.get(context, Live)
	);
const connection = Effect.fn('Test.liveConnection')(function* (
	hub: ReturnType<typeof Live.of>,
	authority: Authority,
	frames: Frame[],
	end: () => void = () => {}
) {
	const ready = yield* Deferred.make<string>();
	const fiber = yield* hub.connect(authority).pipe(
		Stream.runForEach((frame) =>
			Effect.sync(() => {
				frames.push(frame);
				if (frame.t === 'hello') Deferred.doneUnsafe(ready, Effect.succeed(frame.conn));
			})
		),
		Effect.ensuring(Effect.sync(end)),
		Effect.forkScoped
	);
	return { id: yield* Deferred.await(ready), fiber };
});
/** All hubs and their connection streams are scope-owned; routing settles before the independent frame consumer. */
const setup = Effect.fn('Test.liveSetup')(function* (
	answer: (read: ReadIR) => Json = () => null,
	source = manifest
) {
	const asked: ReadIR[] = [];
	let n = 0;
	const hub = yield* makeHub(
		(batch) => Effect.sync(() => batch.map((read) => (asked.push(read), answer(read) ?? ++n))),
		source
	);
	const frames: Frame[] = [];
	let ended = false;
	const connections = new Map<string, Fiber.Fiber<void, never>>();
	const connect = Effect.fn('Test.liveConnect')(function* (authority: Authority = admin) {
		const opened = yield* connection(hub, authority, frames, () => {
			ended = true;
		});
		connections.set(opened.id, opened.fiber);
		return opened.id;
	});
	const disconnect = (id: string) => {
		const fiber = connections.get(id);
		return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
	};
	return { hub, frames, asked, connect, disconnect, ended: () => ended };
});
const answers = (frames: readonly Frame[]) =>
	frames.flatMap((f) => (f.t === 'answer' ? [f.view] : []));
const patches = (frames: readonly Frame[]) =>
	frames.flatMap((f) => (f.t === 'delta' ? [[f.view, f.ops] as const] : []));
const held = (frames: readonly Frame[], view: string, initial?: Json) =>
	frames.reduce<Json | undefined>(
		(image, f) =>
			f.t === 'answer' && f.view === view
				? f.value
				: f.t === 'delta' && f.view === view
					? patched(image, f.ops, 'page')
					: image,
		initial
	);
const page = (...rows: Json[]) => ({ rows, next: null });
/** A view's narrow fallback: its rows read again by id as the view reads them, in one statement. */
const byId = (...ids: string[]) =>
	expect.objectContaining({
		kind: 'read',
		page: { _tag: 'Limit', limit: ids.length },
		where: expect.objectContaining({
			of: expect.arrayContaining([{ t: 'in', field: 'id', negated: false, args: ids }])
		})
	});

describe('engine/live connection recovery', () => {
	it.effect(
		'drops live membership reads before routing revocations and after the local expiry day',
		() =>
			Effect.gen(function* () {
				const source = {
					...manifest,
					workspace: {
						...manifest.workspace,
						tz: 'Asia/Singapore',
						memberships: {
							model: 'grants',
							teams: ['rep'],
							bundles: { assignments: 'role_members', levels: 'role_levels' }
						}
					}
				};
				yield* TestClock.setTime(Date.parse('2026-11-20T15:59:59Z'));
				const hub = yield* makeHub(() => Effect.succeed([]), source);
				const holder = { ...rep, membershipDay: '2026-11-20' };
				for (const mutation of [
					cap({ id: 'g1', member: 'u1' }, null, 'grants'),
					cap({ id: 'g2', member: 'u1' }, null, 'role_members'),
					cap({ id: 'l1' }, null, 'role_levels')
				]) {
					const c = yield* connection(hub, holder, []);
					hub.publish([mutation, cap(null, order())]);
					yield* hub.settled;
					expect(yield* hub.authorityOf(c.id)).toMatchObject({ _tag: 'None' });
				}
				const midnight = yield* connection(hub, holder, []);
				yield* TestClock.adjust('1 second');
				hub.publish([cap(null, order())]);
				yield* hub.settled;
				expect(yield* hub.authorityOf(midnight.id)).toMatchObject({ _tag: 'None' });
			})
	);
	it.effect('disconnects a slow consumer whose frame queue fills', () =>
		Effect.gen(function* () {
			const hub = yield* makeHub(() => Effect.succeed([]));
			const hello = yield* Deferred.make<string>();
			const resume = yield* Deferred.make<void>();
			const frames: Frame[] = [];
			const consumer = yield* hub.connect(admin).pipe(
				Stream.runForEach((frame) =>
					frame.t === 'hello'
						? Deferred.succeed(hello, frame.conn).pipe(Effect.andThen(Deferred.await(resume)))
						: Effect.sync(() => {
								frames.push(frame);
							})
				),
				Effect.forkScoped
			);
			const id = yield* Deferred.await(hello);
			for (let n = 0; n <= LIVE.connectionFrames; n++) {
				hub.publish([cap(null, { id: `pulse-${n}`, created_by: 'root' })]);
				yield* hub.reached(admin);
				yield* hub.settled;
			}
			expect(yield* hub.authorityOf(id)).toMatchObject({ _tag: 'None' });
			yield* Deferred.succeed(resume, undefined);
			yield* Fiber.join(consumer);
			expect(frames).toEqual([]);
		})
	);

	it.effect('resets existing streams and routes later commits after a reader defect', () =>
		Effect.gen(function* () {
			let broken = false;
			let title = 'Initial';
			const hub = yield* makeHub((batch) =>
				Effect.suspend(() =>
					broken
						? Effect.die('read defect')
						: Effect.succeed(batch.map(() => page(order({ title }))))
				)
			);
			const view = { read: yield* read(cat, 'orders', { all: true }) };
			const before = yield* connection(hub, admin, []);
			yield* hub.register(before.id, 'orders', view);
			broken = true;
			hub.publish([cap(null, { id: 'u1', name: title }, 'sys_user')]);
			yield* hub.settled;
			yield* Fiber.join(before.fiber);
			expect(yield* hub.authorityOf(before.id)).toMatchObject({ _tag: 'None' });
			broken = false;
			const frames: Frame[] = [];
			const after = yield* connection(hub, admin, frames);
			yield* hub.register(after.id, 'orders', view);
			title = 'After the defect';
			hub.publish([cap(null, { id: 'u1', name: title }, 'sys_user')]);
			yield* hub.settled;
			yield* TestClock.adjust(0);
			// the re-read reaches the stream as the one field it changed
			expect(frames.filter((f) => f.t === 'delta').map((f) => f.view)).toEqual(['orders']);
			expect(held(frames, 'orders')).toEqual(page(order({ title })));
		})
	);

	it.effect('evicts the oldest connection when LIVE.maxConnections is reached', () =>
		Effect.gen(function* () {
			const hub = yield* makeHub(() => Effect.succeed([]));
			const oldestFrames: Frame[] = [];
			const oldest = yield* connection(hub, admin, oldestFrames);
			const secondFrames: Frame[] = [];
			const second = yield* connection(hub, admin, secondFrames);
			for (let i = 2; i < LIVE.maxConnections; i++) yield* connection(hub, admin, []);
			expect(yield* hub.authorityOf(oldest.id)).toMatchObject({ _tag: 'Some' });
			expect(yield* hub.authorityOf(second.id)).toMatchObject({ _tag: 'Some' });

			const newestFrames: Frame[] = [];
			const newest = yield* connection(hub, admin, newestFrames);
			yield* Fiber.join(oldest.fiber);
			expect(yield* hub.authorityOf(oldest.id)).toMatchObject({ _tag: 'None' });
			expect(yield* hub.authorityOf(second.id)).toMatchObject({ _tag: 'Some' });
			expect(yield* hub.authorityOf(newest.id)).toMatchObject({ _tag: 'Some' });

			hub.publish([cap(null, order({ id: 'o-cap', created_by: 'root' }))]);
			yield* hub.reached(admin);
			yield* hub.settled;
			yield* TestClock.adjust(0);
			expect(secondFrames.some((frame) => frame.t === 'v')).toBe(true);
			expect(newestFrames.some((frame) => frame.t === 'v')).toBe(true);
		})
	);

	it.effect(
		'skips emitting delta frames when coalesced or projection-neutral commits leave the view deeply identical',
		() =>
			Effect.gen(function* () {
				const initial = { id: 'o1', title: 'desk', status: 'draft' };
				const { hub, frames, asked, connect } = yield* setup(() => page(initial));
				const conn = yield* connect(admin);
				yield* hub.register(conn, 'orders', {
					read: yield* read(cat, 'orders', {
						select: { title: true, status: true },
						order: [{ field: 'id', dir: 'asc' }],
						all: true
					})
				});
				yield* TestClock.adjust(0);
				expect(answers(frames)).toEqual(['orders']);
				asked.length = 0;
				frames.length = 0;

				// Coalesced A -> B -> A in one flush batch: net view is deeply identical.
				const draft = order({ id: 'o1', title: 'desk', status: 'draft' });
				const open = order({ id: 'o1', title: 'desk', status: 'open', revision: 2 });
				const back = order({ id: 'o1', title: 'desk', status: 'draft', revision: 3 });
				hub.publish([cap(draft, open)]);
				hub.publish([cap(open, back)]);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				expect(asked).toHaveLength(0);
				expect(patches(frames)).toEqual([]);
				expect(answers(frames)).toEqual([]);

				// Unselected field change only: projection is deeply identical.
				const movedRegion = order({
					id: 'o1',
					title: 'desk',
					status: 'draft',
					region: 'south',
					revision: 4
				});
				hub.publish([cap(back, movedRegion)]);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				expect(asked).toHaveLength(0);
				expect(patches(frames)).toEqual([]);

				// Real projected change still emits a delta without falling back to a read.
				const opened = order({
					id: 'o1',
					title: 'desk',
					status: 'open',
					region: 'south',
					revision: 5
				});
				hub.publish([cap(movedRegion, opened)]);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				expect(asked).toHaveLength(0);
				expect(patches(frames)).toEqual([
					['orders', [{ op: 'patch', path: [], id: 'o1', set: { status: 'open' } }]]
				]);
			})
	);
});

describe('engine/live: routing on pre- and post-images', () => {
	it.effect(
		'coalesces sync metadata refreshes for visible records and retains caller authority',
		() =>
			Effect.gen(function* () {
				let status = 'pending';
				const asked: { reads: readonly ReadIR[]; authority: Authority }[] = [];
				const hub = yield* makeHub(
					(reads, reader) =>
						Effect.sync(() => {
							const authority = reader.as === 'caller' ? reader.authority : rep;
							asked.push({ reads, authority });
							return reads.map((read) =>
								read.kind === 'get'
									? { id: 'o1', $sync: { mail: { status } } }
									: read.kind === 'read' && read.where !== undefined
										? page({ id: 'o1', $sync: { mail: { status } } })
										: page(
												{ id: 'o1', $sync: { mail: { status } } },
												{ id: 'o2', $sync: { mail: { status: 'ok' } } }
											)
							);
						}),
					{
						...manifest,
						exposures: {
							...manifest.exposures,
							orders: {
								...fixture.exposures.orders,
								syncs: { mail: { with: 'mail', write: true } }
							}
						},
						integrations: {
							mail: { description: 'Mail', driver: 'http', http: { base_url: 'https://mail.test' } }
						}
					}
				);
				const frames: Frame[] = [];
				const conn = (yield* connection(hub, rep, frames)).id;
				yield* hub.register(conn, 'record', { read: yield* get(cat, 'orders', 'o1') });
				yield* hub.register(conn, 'other', { read: yield* get(cat, 'orders', 'o2') });
				yield* hub.register(conn, 'table', { read: yield* read(cat, 'orders', { all: true }) });
				yield* hub.register(conn, 'customers', {
					read: yield* read(cat, 'customers', { all: true })
				});
				asked.length = 0;
				yield* TestClock.adjust(0);
				frames.length = 0;
				const outbox = (id: string, record: string | undefined) =>
					cap(
						null,
						{
							id,
							sync: 'orders.sync.mail',
							instance: 'mail-account',
							model: 'orders',
							...(record === undefined ? {} : { record }),
							seq: 1,
							op: 'update',
							record_revision: 1,
							status: status === 'ok' ? 'acked' : status === 'failed' ? 'dead' : 'queued',
							preserve_local: false,
							image: null,
							writer: null,
							changed: [],
							key: id,
							attempts: 0,
							next_attempt_at: NOW,
							claimed_at: null,
							error: null,
							epoch: null,
							acked_at: null,
							result: null,
							at: NOW
						},
						'sys_outbox'
					);
				status = 'failed';
				hub.publish([outbox('delivery-1', 'o1')]);
				hub.publish([outbox('delivery-1', 'o1')]);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				// two captures of one delivery: one crossing, one fetch of the table's row
				expect(asked).toEqual([
					{
						reads: [yield* get(cat, 'orders', 'o1'), byId('o1')],
						authority: rep
					}
				]);
				expect(answers(frames)).toEqual(['record']);
				// a delivery changes what the row shows, never where it stands
				expect(patches(frames)).toEqual([
					[
						'table',
						[{ op: 'patch', path: [], id: 'o1', set: { $sync: { mail: { status: 'failed' } } } }]
					]
				]);
				expect(frames.filter((frame) => frame.t === 'answer')).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							view: 'record',
							v: 2,
							value: { id: 'o1', $sync: { mail: { status: 'failed' } } }
						})
					])
				);
				asked.length = 0;
				frames.length = 0;
				// a delivery of a record no view holds changes none of them: nothing is read
				hub.publish([outbox('delivery-9', 'o9')]);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				expect(asked).toEqual([]);
				expect(frames.filter((frame) => frame.t !== 'v')).toEqual([]);
				asked.length = 0;
				yield* TestClock.adjust(0);
				frames.length = 0;
				status = 'ok';
				// An incomplete native capture conservatively refreshes every record of its model.
				hub.publish([outbox('unresolved-record', undefined)]);
				hub.publish([outbox('delivery-1', 'o1')]);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				expect(asked).toEqual([
					{
						reads: [
							yield* get(cat, 'orders', 'o1'),
							yield* get(cat, 'orders', 'o2'),
							yield* read(cat, 'orders', { all: true })
						],
						authority: rep
					}
				]);
				// a re-read record is answered whole; a re-read page sends the rows it changed when that is smaller
				expect(answers(frames)).toEqual(['record', 'other']);
				expect(patches(frames)).toEqual([
					[
						'table',
						[{ op: 'patch', path: [], id: 'o1', set: { $sync: { mail: { status: 'ok' } } } }]
					]
				]);
			})
	);
	it.effect(
		'a read filtered on `$sync` whose deliveries cannot be told is answered again when one of them changes',
		() =>
			Effect.gen(function* () {
				const synced: EngineManifest = {
					...manifest,
					exposures: {
						...manifest.exposures,
						orders: { ...fixture.exposures.orders, syncs: { mail: { with: 'mail', write: true } } }
					},
					integrations: {
						mail: { description: 'Mail', driver: 'http', http: { base_url: 'https://mail.test' } }
					}
				};
				let rows: readonly Json[] = [];
				const asked: ReadIR[] = [];
				const hub = yield* makeHub(
					(reads) =>
						Effect.sync(() => {
							asked.push(...reads);
							return reads.map(() => page(...rows));
						}),
					synced
				);
				const frames: Frame[] = [];
				const conn = (yield* connection(hub, rep, frames)).id;
				const failed = yield* read(catalog_of(synced), 'orders', {
					where: { $sync: { mail: { status: { eq: 'failed' } } } },
					all: true
				});
				yield* hub.register(conn, 'failed', { read: failed });
				yield* hub.settled;
				yield* TestClock.adjust(0);
				const delivery = (model: string, status: string) =>
					cap(
						null,
						{
							id: 'delivery-1',
							sync: `${model}.sync.mail`,
							instance: 'mail-account',
							model,
							record: 'o1',
							seq: 1,
							op: 'update',
							record_revision: 1,
							status,
							preserve_local: false,
							image: null,
							writer: null,
							changed: [],
							key: 'delivery-1',
							attempts: 0,
							next_attempt_at: NOW,
							claimed_at: null,
							error: null,
							epoch: null,
							acked_at: null,
							result: null,
							at: NOW
						},
						'sys_outbox'
					);
				const after = Effect.fnUntraced(function* (capture: Captured, next: readonly Json[]) {
					asked.length = 0;
					rows = next;
					hub.publish([capture]);
					yield* hub.settled;
					yield* TestClock.adjust(0);
				});
				const order = { id: 'o1', $sync: { mail: { status: 'failed' } } };
				yield* after(delivery('orders', 'dead'), [order]);
				// this suite has no database: without the statement that tells the record's `$sync` (`deliveries.ts`), the read
				// is answered whole
				expect(asked).toEqual([failed]);
				expect(held(frames, 'failed')).toEqual(page(order));
				yield* after(delivery('orders', 'acked'), []);
				expect(asked).toEqual([failed]);
				expect(held(frames, 'failed')).toEqual(page());
				yield* after(delivery('customers', 'dead'), []);
				expect(asked).toEqual([]);
			})
	);
	it.effect(
		'inbox arrivals exclude commits queued before registration and another member, while fresh commits carry arrival data',
		() =>
			Effect.gen(function* () {
				const { hub, frames, connect } = yield* setup(() => ({ rows: [], unread: 0 }));
				const conn = yield* connect(rep);
				const notice = (id: string, member = 'u1') =>
					cap(
						null,
						{
							id,
							source: 'app',
							member,
							title: id,
							body: null,
							link: null,
							at: NOW,
							read_at: null
						},
						'sys_notification'
					);
				hub.publish([notice('queued-before-boot')]);
				yield* hub.register(conn, 'inbox', {
					read: { kind: 'inbox', model: 'sys_notification', member: 'u1' }
				});
				yield* hub.settled;
				yield* TestClock.adjust(0);
				expect(frames.filter((f) => f.t === 'answer').every((f) => !('arrivals' in f))).toBe(true);
				yield* TestClock.adjust(0);
				frames.length = 0;
				hub.publish([notice('new-arrival'), notice('private', 'u2')]);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				// the re-read inbox is unchanged: its arrivals cross on an empty delta
				expect(frames.find((f) => f.t === 'delta')).toMatchObject({
					view: 'inbox',
					ops: [],
					arrivals: [{ id: 'new-arrival', source: 'app', title: 'new-arrival' }]
				});
			})
	);
	it.effect(
		're-answers only the views a commit touches; an undecidable view is re-answered and counted',
		() =>
			Effect.gen(function* () {
				const { hub, frames, asked, connect } = yield* setup((r) =>
					r.kind === 'read' ? page() : null
				);
				const c = yield* connect();
				const title = { title: true };
				yield* hub.register(c, 'submitted', {
					read: yield* read(cat, 'orders', {
						where: { status: { eq: 'submitted' } },
						select: title,
						all: true
					})
				});
				yield* hub.register(c, 'all', {
					read: yield* read(cat, 'orders', { select: title, all: true })
				});
				yield* hub.register(c, 'other', { read: yield* get(cat, 'orders', 'o2') });
				yield* hub.register(c, 'byCustomer', {
					read: yield* read(cat, 'orders', {
						where: { customer: { is: { blocked: { eq: false } } } },
						select: title,
						all: true
					})
				});
				yield* hub.register(c, 'customers', { read: yield* read(cat, 'customers', { all: true }) });
				yield* TestClock.adjust(0);
				frames.length = 0;
				asked.length = 0;
				hub.publish([cap(null, order())]);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				expect(held(frames, 'all', page())).toEqual(page({ id: 'o1', title: 'desk' }));
				expect(
					frames.filter((f) => f.t === 'answer' || f.t === 'delta').map((f) => f.view)
				).toEqual(['all']);
				// its one row, read under the view's undecidable where; its answer did not change
				expect(asked).toEqual([byId('o1')]);
				expect(asked[0]).toMatchObject({ where: { of: [{ t: 'one', rel: 'customer' }, {}] } });
				expect(yield* hub.sweep).toEqual({ conservative: 1, views: [`${c}/byCustomer`] });
			})
	);

	it.effect('a row leaving a view (pre-image in, post-image out) is removed from it', () =>
		Effect.gen(function* () {
			const { hub, frames, asked, connect } = yield* setup(() => page({ id: 'o1', title: 'desk' }));
			const c = yield* connect();
			yield* hub.register(c, 'drafts', {
				read: yield* read(cat, 'orders', {
					where: { status: { eq: 'draft' } },
					select: { title: true },
					all: true
				})
			});
			yield* TestClock.adjust(0);
			frames.length = 0;
			asked.length = 0;
			hub.publish([cap(order(), order({ status: 'submitted' }))]);
			yield* hub.settled;
			yield* TestClock.adjust(0);
			expect(held(frames, 'drafts', page({ id: 'o1', title: 'desk' }))).toEqual(page());
			expect(asked).toEqual([]);
		})
	);

	it.effect("a row outside the caller's read scope before and after is not routed to it", () =>
		Effect.gen(function* () {
			const { hub, frames, connect } = yield* setup(() => page());
			const c = yield* connect(rep);
			yield* hub.register(c, 'mine', {
				read: yield* read(cat, 'orders', { select: { title: true }, all: true })
			});
			yield* TestClock.adjust(0);
			frames.length = 0;
			hub.publish([cap(null, order({ created_by: 'someone-else' }))]);
			yield* hub.settled;
			yield* TestClock.adjust(0);
			expect(frames.filter((f) => f.t !== 'v')).toEqual([]);
			hub.publish([cap(null, order({ id: 'o3' }))]);
			yield* hub.settled;
			yield* TestClock.adjust(0);
			expect(frames.filter((f) => f.t === 'answer' || f.t === 'delta').map((f) => f.view)).toEqual([
				'mine'
			]);
		})
	);

	it.effect(
		'whoever wrote hears that it landed though nothing they watch changed, and nobody else does',
		() =>
			Effect.gen(function* () {
				const { hub, frames, connect } = yield* setup();
				yield* connect(rep);
				yield* TestClock.adjust(0);
				frames.length = 0;
				// as an automation they called writes: under no name of theirs
				const version = hub.publish([cap(null, order({ created_by: null }))]);
				yield* hub.reached(admin);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				expect(frames).toEqual([]);
				yield* hub.reached(rep);
				yield* hub.reached(rep);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				// once
				expect(frames).toEqual([{ t: 'v', v: version }]);
			})
	);

	it.effect(
		'commits coalesce per lane batch: one patch per view, no read, stamped with the batch sequence, and no frame repeating it',
		() =>
			Effect.gen(function* () {
				const { hub, frames, asked, connect } = yield* setup(() => page());
				const c = yield* connect();
				yield* hub.register(c, 'all', {
					read: yield* read(cat, 'orders', { select: { title: true }, all: true })
				});
				asked.length = 0;
				yield* TestClock.adjust(0);
				frames.length = 0;
				expect([
					hub.publish([cap(null, order())]),
					hub.publish([cap(null, order({ id: 'o2' }))])
				]).toEqual([1, 2]);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				expect(asked).toHaveLength(0);
				expect(frames).toEqual([
					expect.objectContaining({ t: expect.stringMatching(/^(delta|answer)$/), v: 2 })
				]);
				// whoever wrote asks for the position: the frame has carried it, and nothing says it again
				yield* hub.reached(admin);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				expect(frames).toHaveLength(1);
				expect(held(frames, 'all', page())).toEqual(
					page({ id: 'o1', title: 'desk' }, { id: 'o2', title: 'desk' })
				);
			})
	);
});

describe('engine/live: deltas from the RETURNING image', () => {
	const O = (n: number) => `0199a000-0000-7000-8000-00000000000${n}`;
	const row = (n: number, over: { [k: string]: Json } = {}) =>
		order({ id: O(n), title: `t${n}`, ...over });
	/** One view over `first`, one commit, and what the connection saw: its frames after registering and the reads it caused. */
	const after = Effect.fn('Test.after')(function* (
		query: { [k: string]: Json },
		first: Json,
		commit: readonly Captured[],
		who: Authority = admin,
		got: (r: ReadIR) => Json = () => null,
		name?: string
	) {
		let answered = false;
		const { hub, frames, asked, connect } = yield* setup((r) =>
			answered ? got(r) : ((answered = true), first)
		);
		const c = yield* connect(who);
		const ir =
			name === undefined
				? yield* read(cat, 'orders', query)
				: {
						...(yield* read(yield* catalog_for(cat, 'orders', name), 'orders', query)),
						query: name
					};
		yield* hub.register(c, 'v', { read: ir });
		yield* TestClock.adjust(0);
		frames.length = 0;
		asked.length = 0;
		hub.publish(commit);
		yield* hub.settled;
		yield* TestClock.adjust(0);
		return { frames: frames.filter((f) => f.t !== 'v'), asked, sweep: yield* hub.sweep };
	});
	const titles = { select: { title: true }, all: true };

	it.effect('an insert is placed by the order (here `id`) with no read', () =>
		Effect.gen(function* () {
			const x = yield* after(titles, page({ id: O(1), title: 't1' }, { id: O(3), title: 't3' }), [
				cap(null, row(2))
			]);
			expect(x.frames).toEqual([
				{
					t: 'delta',
					view: 'v',
					v: 1,
					ops: [{ op: 'upsert', path: [], index: 1, row: { id: O(2), title: 't2' } }]
				}
			]);
			expect(x.asked).toEqual([]);
		})
	);

	const at = (h: number) => `2026-09-25T0${h}:00:00+00:00`,
		$t = (h: number) => `2026-09-25T0${h}:00:00.000Z`;
	const newest = {
		all: true,
		order_by: { created_at: 'desc' },
		select: { title: true, created_at: true }
	};

	const withCustomer = { select: { title: true, customer: { select: { name: true } } }, all: true };
	it.effect('an edit to a column no view reads reaches no view: no read, no frame', () =>
		Effect.gen(function* () {
			// a row with a layer is read again by id when it changes; a change to nothing it reads is no change to it
			const x = yield* after(
				withCustomer,
				page({ id: O(1), title: 't1', customer: { id: 'c1', name: 'Acme' } }),
				[
					cap(
						row(1, { note: 'before', customer: 'c1' }),
						row(1, { note: 'after', customer: 'c1', revision: 2 })
					)
				]
			);
			expect(x.frames).toEqual([]);
			expect(x.asked).toEqual([]);
			expect(x.sweep.conservative).toBe(0);
		})
	);

	it.effect('a record a layer shows is read again in the rows that show it, by id', () =>
		Effect.gen(function* () {
			const renamed = { id: O(1), title: 't1', customer: { id: 'c1', name: 'Acme Ltd' } };
			const x = yield* after(
				withCustomer,
				page(
					{ id: O(1), title: 't1', customer: { id: 'c1', name: 'Acme' } },
					{ id: O(2), title: 't2', customer: { id: 'c2', name: 'Shady' } },
					{ id: O(3), title: 't3', customer: null }
				),
				[
					cap(
						{ id: 'c1', name: 'Acme', blocked: false },
						{ id: 'c1', name: 'Acme Ltd', blocked: false },
						'customers'
					)
				],
				admin,
				() => page(renamed)
			);
			expect(x.asked).toEqual([byId(O(1))]);
			expect(patches(x.frames)).toEqual([
				[
					'v',
					[{ op: 'patch', path: [], id: O(1), set: { customer: { id: 'c1', name: 'Acme Ltd' } } }]
				]
			]);
		})
	);

	it.effect('the rows a commit has read again by id are read in one statement', () =>
		Effect.gen(function* () {
			const acme = (n: number, name: string) => ({
				id: O(n),
				title: `t${n}`,
				customer: { id: 'c1', name }
			});
			const x = yield* after(
				withCustomer,
				page(acme(1, 'Acme'), { id: O(2), title: 't2', customer: null }, acme(3, 'Acme')),
				[
					cap(
						{ id: 'c1', name: 'Acme', blocked: false },
						{ id: 'c1', name: 'Acme Ltd', blocked: false },
						'customers'
					)
				],
				admin,
				() => page(acme(1, 'Acme Ltd'), acme(3, 'Acme Ltd'))
			);
			expect(x.asked).toEqual([byId(O(1), O(3))]);
			expect(
				held(
					x.frames,
					'v',
					page(acme(1, 'Acme'), { id: O(2), title: 't2', customer: null }, acme(3, 'Acme'))
				)
			).toEqual(
				page(acme(1, 'Acme Ltd'), { id: O(2), title: 't2', customer: null }, acme(3, 'Acme Ltd'))
			);
		})
	);

	it.effect(
		'an edit to a row with a layer patches it in place, the layer as the page holds it, unless its key changed',
		() =>
			Effect.gen(function* () {
				const shown = page({ id: O(1), title: 't1', customer: { id: 'c1', name: 'Acme' } });
				const renamed = yield* after(withCustomer, shown, [
					cap(row(1, { customer: 'c1' }), row(1, { customer: 'c1', title: 'renamed', revision: 2 }))
				]);
				expect(renamed.asked).toEqual([]);
				expect(patches(renamed.frames)).toEqual([
					['v', [{ op: 'patch', path: [], id: O(1), set: { title: 'renamed' } }]]
				]);
				// another customer: the layer is read again with the row
				const moved = yield* after(
					withCustomer,
					shown,
					[cap(row(1, { customer: 'c1' }), row(1, { customer: 'c2', revision: 2 }))],
					admin,
					() => page({ id: O(1), title: 't1', customer: { id: 'c2', name: 'Shady' } })
				);
				expect(moved.asked).toEqual([byId(O(1))]);
				expect(patches(moved.frames)).toEqual([
					[
						'v',
						[{ op: 'patch', path: [], id: O(1), set: { customer: { id: 'c2', name: 'Shady' } } }]
					]
				]);
			})
	);

	/** Orders with a parent order: a layer, and a filter, that read the model again. */
	const nested = (() => {
		const exposure = present(manifest.exposures['orders']);
		const queries = {
			...exposure.queries,
			default: { ...exposure.queries['default'], 'orders.parent': { fields: 'all' as const } }
		};
		const source: EngineManifest = {
			...manifest,
			relationships: {
				...manifest.relationships,
				'orders.parent': { to: 'orders', inverse: 'children' }
			},
			exposures: { ...manifest.exposures, orders: { ...exposure, queries } }
		};
		const owner = Effect.runSync(
			compile_authority(source, { actor: member('root'), policies: [], admin: true }, 'admin')
		);
		/** The rows of `query` as `first` holds them, one commit, and the reads it caused. */
		return Effect.fn('Test.nested')(function* (
			query: { [k: string]: Json },
			first: Json,
			commit: readonly Captured[],
			got: Json
		) {
			let answered = false;
			const { hub, frames, asked, connect } = yield* setup(
				() => (answered ? got : ((answered = true), first)),
				source
			);
			const c = yield* connect(owner);
			yield* hub.register(c, 'v', { read: yield* read(catalog_of(source), 'orders', query) });
			yield* TestClock.adjust(0);
			frames.length = 0;
			asked.length = 0;
			hub.publish(commit);
			yield* hub.settled;
			yield* TestClock.adjust(0);
			return { frames: frames.filter((f) => f.t !== 'v'), asked };
		});
	})();
	it.effect(
		'a record a layer of its own model shows is read again in the rows that show it, by id',
		() =>
			Effect.gen(function* () {
				const x = yield* nested(
					{ select: { title: true, parent: { select: { title: true } } }, all: true },
					page(
						{ id: O(1), title: 't1', parent: null },
						{ id: O(2), title: 't2', parent: { id: O(1), title: 't1' } },
						{ id: O(3), title: 't3', parent: null }
					),
					[cap(row(1, { parent: null }), row(1, { parent: null, title: 'renamed', revision: 2 }))],
					page({ id: O(2), title: 't2', parent: { id: O(1), title: 'renamed' } })
				);
				// the renamed row patched from its image; the one showing it as its parent read by id, never the view
				expect(x.asked).toEqual([byId(O(2))]);
				expect(patches(x.frames)).toEqual([
					[
						'v',
						[
							{ op: 'patch', path: [], id: O(1), set: { title: 'renamed' } },
							{ op: 'patch', path: [], id: O(2), set: { parent: { id: O(1), title: 'renamed' } } }
						]
					]
				]);
			})
	);
	it.effect(
		'a filter that reads the model again (a parent’s state) is read whole on a commit to any of its rows',
		() =>
			Effect.gen(function* () {
				const drafts = {
					where: { parent: { is: { status: { eq: 'draft' } } } },
					select: { title: true },
					all: true
				};
				const x = yield* nested(
					drafts,
					page({ id: O(2), title: 't2' }),
					// the parent of the row on the page leaves its filter: the row leaves the page with it
					[
						cap(
							row(1, { parent: null }),
							row(1, { parent: null, status: 'submitted', revision: 2 })
						)
					],
					page()
				);
				expect(x.asked).toEqual([
					expect.objectContaining({
						kind: 'read',
						model: 'orders',
						where: expect.objectContaining({ t: 'one' })
					})
				]);
				expect(x.frames).toEqual([{ t: 'answer', view: 'v', v: 1, value: page() }]);
			})
	);

	it.effect("a first page's total follows the rows the images move in and out, with no read", () =>
		Effect.gen(function* () {
			const asked: ReadIR[] = [];
			const first = { orders: { rows: [{ id: O(1), title: 't1' }], next: 'more', total: 4 } };
			// the fake store's read carries the snapshot a native read does: the commits below are after it
			const hub = yield* makeHub((batch) =>
				Effect.gen(function* () {
					const snapshots = yield* ReadSnapshots;
					for (const ir of batch)
						for (const key of sourceKeys(ir)) snapshots?.set(key, readSnapshot('1:1:'));
					asked.push(...batch);
					return batch.map(() => first);
				})
			);
			const frames: Frame[] = [];
			const conn = (yield* connection(hub, admin, frames)).id;
			const drafts = yield* lower_read(manifest, 'view', [
				{ orders: { where: { status: { eq: 'draft' } }, fields: ['title'], limit: 1 } }
			]);
			yield* hub.register(conn, 'drafts', { read: drafts });
			yield* TestClock.adjust(0);
			asked.length = 0;
			frames.length = 0;
			// one leaves the filter, one is deleted, one enters: none of them on the page
			hub.publish([
				cap(row(2), row(2, { status: 'submitted' })),
				cap(row(3), null),
				cap(null, row(5)),
				cap(null, row(6, { status: 'submitted' }))
			]);
			yield* hub.settled;
			yield* TestClock.adjust(0);
			expect(asked).toEqual([]);
			expect(frames.filter((f) => f.t !== 'v')).toEqual([
				{
					t: 'delta',
					view: 'drafts',
					v: 1,
					ops: [{ op: 'meta', path: ['orders'], key: 'total', value: 3 }]
				}
			]);
		})
	);

	it.effect('an update that keeps the order keys replaces the row in place', () =>
		Effect.gen(function* () {
			const x = yield* after(
				newest,
				page(
					{ id: O(1), title: 't1', created_at: $t(2) },
					{ id: O(2), title: 't2', created_at: $t(1) }
				),
				[cap(row(2, { created_at: at(1) }), row(2, { title: 'new', created_at: at(1) }))]
			);
			expect(x.frames).toEqual([
				{
					t: 'delta',
					view: 'v',
					v: 1,
					ops: [{ op: 'patch', path: [], id: O(2), set: { title: 'new' } }]
				}
			]);
			expect(x.asked).toEqual([]);
		})
	);

	it.effect('an update that moves an order key reorders the row', () =>
		Effect.gen(function* () {
			const x = yield* after(
				newest,
				page(
					{ id: O(1), title: 't1', created_at: $t(2) },
					{ id: O(2), title: 't2', created_at: $t(1) }
				),
				[cap(row(2, { created_at: at(1) }), row(2, { created_at: at(3) }))]
			);
			expect(x.frames).toEqual([
				{
					t: 'delta',
					view: 'v',
					v: 1,
					ops: [
						{ op: 'upsert', path: [], index: 0, row: { id: O(2), title: 't2', created_at: $t(3) } }
					]
				}
			]);
			expect(x.asked).toEqual([]);
		})
	);

	it.effect('an update that leaves the filter, and a delete, remove the row', () =>
		Effect.gen(function* () {
			const drafts = { ...titles, where: { status: { eq: 'draft' } } };
			const x = yield* after(drafts, page({ id: O(1), title: 't1' }, { id: O(2), title: 't2' }), [
				cap(row(1), row(1, { status: 'submitted' })),
				cap(row(2), null)
			]);
			expect(
				held(x.frames, 'v', page({ id: O(1), title: 't1' }, { id: O(2), title: 't2' }))
			).toEqual(page());
			expect(x.asked).toEqual([]);
		})
	);

	it.effect(
		"each query's rows are its granting policies': `default` the caller's own, `audit` every row without `note`",
		() =>
			Effect.gen(function* () {
				const both = yield* compile_authority(
					manifest,
					{ actor: member('u1'), policies: ['rep', 'auditor'], admin: false },
					'both'
				);
				const commit = [
					cap(null, row(1, { note: 'mine' })),
					cap(null, row(2, { note: 'theirs', created_by: 'u2' }))
				];
				const own = yield* after(
					{ select: { title: true, note: true }, all: true },
					page(),
					commit,
					both
				);
				expect(held(own.frames, 'v', page())).toEqual(
					page({ id: O(1), title: 't1', note: 'mine' })
				);
				const audit = yield* after(
					{ select: { title: true }, all: true },
					page(),
					commit,
					both,
					() => null,
					'audit'
				);
				expect(held(audit.frames, 'v', page())).toEqual(
					page({ id: O(1), title: 't1' }, { id: O(2), title: 't2' })
				);
				expect(own.asked).toEqual([]);
				expect(audit.asked).toEqual([]);
			})
	);

	it.effect('a select with a relation reads the one row by id and patches it in (counted)', () =>
		Effect.gen(function* () {
			const withCustomer = {
				select: { title: true, customer: { select: { name: true } } },
				all: true
			};
			const got = { id: O(1), title: 't1', customer: { id: 'c1', name: 'Acme' } };
			const x = yield* after(withCustomer, page(), [cap(null, row(1))], admin, () => page(got));
			expect(x.asked).toEqual([byId(O(1))]);
			expect(x.asked[0]).toMatchObject({
				model: 'orders',
				select: { fields: ['title'], relations: { customer: expect.anything() } }
			});
			expect(held(x.frames, 'v', page())).toEqual(page(got));
			expect(x.sweep.conservative).toBe(1);
		})
	);

	// `{}` reads every exposed field, heavy ones (json, file, custom) included: so must the rows that patch it
	it.effect('a whole-record read patches its rows with the heavy fields its answer carries', () =>
		Effect.gen(function* () {
			const orders = present(manifest.models['orders']);
			const heavy: EngineManifest = {
				...manifest,
				models: {
					...manifest.models,
					orders: {
						...orders,
						fields: { ...orders.fields, meta: { kind: 'json', optional: true } }
					}
				}
			};
			const owner = Effect.runSync(
				compile_authority(heavy, { actor: member('root'), policies: [], admin: true }, 'admin')
			);
			const first = { id: O(1), title: 't1', meta: null };
			// the by-id re-read answers as the reader would: `meta` only when the view asks for it
			const reread = (r: ReadIR) =>
				page(
					r.kind === 'read' && r.select.fields?.includes('meta')
						? { ...first, title: 'new' }
						: { id: O(1), title: 'new' }
				);
			let answered = false;
			const { hub, frames, connect } = yield* setup(
				(r) => (answered ? reread(r) : ((answered = true), page(first))),
				heavy
			);
			const c = yield* connect(owner);
			// the page's own root read of `{ orders: { where, limit } }`, without its `total` counter (that needs a reader snapshot)
			const requested = yield* request(catalog_of(heavy), {
				orders: { where: { id: { eq: O(1) } }, limit: 1 }
			});
			const root = requested.kind === 'request' ? requested.roots[0] : undefined;
			if (root === undefined || !('read' in root) || root.read.kind !== 'read')
				throw new Error('Expected one root page read');
			const { total: _total, ...whole } = root.read;
			yield* hub.register(c, 'v', { read: whole });
			yield* TestClock.adjust(0);
			frames.length = 0;
			hub.publish([cap(row(1, { meta: null }), row(1, { title: 'new', meta: null }))]);
			yield* hub.settled;
			yield* TestClock.adjust(0);
			const ops = patches(frames).flatMap(([, o]) => o);
			expect(ops).toEqual([{ op: 'patch', path: [], id: O(1), set: { title: 'new' } }]);
		})
	);

	it.effect(
		'a cursor page is live: a row after its cursor is placed, one before it is an earlier page’s',
		() =>
			Effect.gen(function* () {
				// newest first, the page after O(2) at 04:00 (its cursor holds the store's text keys); the last page, room for one
				const later = {
					order_by: { created_at: 'desc' },
					select: { title: true, created_at: true },
					limit: 3,
					after: encode_cursor('h', ['2026-09-25 04:00:00+00', O(2)])
				};
				const held3 = page(
					{ id: O(3), title: 't3', created_at: $t(3) },
					{ id: O(4), title: 't4', created_at: $t(2) }
				);
				const oldest = yield* after(later, held3, [cap(null, row(5, { created_at: at(1) }))]);
				expect(oldest.frames).toEqual([
					{
						t: 'delta',
						view: 'v',
						v: 1,
						ops: [
							{
								op: 'upsert',
								path: [],
								index: 2,
								row: { id: O(5), title: 't5', created_at: $t(1) }
							}
						]
					}
				]);
				expect(oldest.asked).toEqual([]);
				const between = yield* after(later, held3, [
					cap(null, row(6, { created_at: '2026-09-25T03:30:00+00:00' }))
				]);
				expect(between.frames).toEqual([
					{
						t: 'delta',
						view: 'v',
						v: 1,
						ops: [
							{
								op: 'upsert',
								path: [],
								index: 0,
								row: { id: O(6), title: 't6', created_at: '2026-09-25T03:30:00.000Z' }
							}
						]
					}
				]);
				const earlier = yield* after(later, held3, [cap(null, row(7, { created_at: at(6) }))]);
				expect(earlier.frames).toEqual([]);
				expect(earlier.asked).toEqual([]);
				// a row of this page that moves before the cursor leaves it
				const moved = yield* after(later, held3, [
					cap(row(3, { created_at: at(3) }), row(3, { created_at: at(5) }))
				]);
				expect(held(moved.frames, 'v', held3)).toEqual(
					page({ id: O(4), title: 't4', created_at: $t(2) })
				);
				expect(moved.asked).toEqual([]);
			})
	);

	it.effect(
		'the first row of each group is placed only by the store: a change re-reads the view',
		() =>
			Effect.gen(function* () {
				const grouped = { select: { title: true }, first_per: ['region'], all: true };
				const reread = page({ id: O(2), title: 't2' });
				const x = yield* after(
					grouped,
					page({ id: O(1), title: 't1' }),
					[cap(null, row(2))],
					admin,
					() => reread
				);
				expect(x.asked).toEqual([expect.objectContaining({ kind: 'read', first_per: ['region'] })]);
				expect(held(x.frames, 'v', page({ id: O(1), title: 't1' }))).toEqual(reread);
			})
	);

	// a view whose narrow read falls back to a whole re-read is one conservative view, not two
	it.effect('a by-id read that cannot patch falls back to one re-read, counted once', () =>
		Effect.gen(function* () {
			const withCustomer = {
				select: { title: true, customer: { select: { name: true } } },
				all: true
			};
			// the by-id answer is no page: the delta is inexact and the view is read again whole
			const x = yield* after(withCustomer, page(), [cap(null, row(1))], admin, () => null);
			expect(x.frames.map((f) => f.t)).toEqual(['answer']);
			expect(x.sweep.conservative).toBe(1);
		})
	);

	it.effect(
		'a removal from a limited page that has more rows beyond re-reads the view to backfill it (counted)',
		() =>
			Effect.gen(function* () {
				const x = yield* after(
					{ select: { title: true }, limit: 2 },
					{
						rows: [
							{ id: O(1), title: 't1' },
							{ id: O(2), title: 't2' }
						],
						next: 'cursor'
					},
					[cap(row(1), null)],
					admin,
					() => ({
						rows: [
							{ id: O(2), title: 't2' },
							{ id: O(3), title: 't3' }
						],
						next: null
					})
				);
				expect(x.asked).toEqual([
					expect.objectContaining({ kind: 'read', page: { _tag: 'Limit', limit: 2 } })
				]);
				expect(x.frames).toEqual([
					{
						t: 'answer',
						view: 'v',
						v: 1,
						value: {
							rows: [
								{ id: O(2), title: 't2' },
								{ id: O(3), title: 't3' }
							],
							next: null
						}
					}
				]);
				expect(x.sweep.conservative).toBe(1);
			})
	);

	it.effect(
		'a decimal the commit image carries as text keeps its scale and patches with no read',
		() =>
			Effect.gen(function* () {
				const x = yield* after({ select: { title: true, total: true }, all: true }, page(), [
					cap(null, row(1, { total: '1.20' }))
				]);
				expect(x.asked).toEqual([]);
				expect(held(x.frames, 'v', page())).toEqual(page({ id: O(1), title: 't1', total: '1.20' }));
				expect(x.sweep.conservative).toBe(0);
			})
	);

	it.effect(
		'a decimal that arrives as a JSON number (an approval image) has lost its scale and reads the one row by id',
		() =>
			Effect.gen(function* () {
				const x = yield* after(
					{ select: { title: true, total: true }, all: true },
					page(),
					[cap(null, row(1, { total: 1.2 }))],
					admin,
					() => page({ id: O(1), title: 't1', total: '1.20' })
				);
				expect(x.asked).toEqual([byId(O(1))]);
				expect(held(x.frames, 'v', page())).toEqual(page({ id: O(1), title: 't1', total: '1.20' }));
			})
	);
});

describe('engine/live: a re-read as a delta', () => {
	it('rebuilds the re-read image from the last one by row id, root by root; a changed record is no delta', () => {
		const customers = { rows: [{ id: 'x' }], next: null };
		const before = {
			orders: {
				rows: [
					{ id: 'a', t: 1 },
					{ id: 'b', t: 2 },
					{ id: 'c', t: 3 }
				],
				next: 'n1',
				total: 3
			},
			customers
		};
		const after = {
			orders: {
				rows: [
					{ id: 'c', t: 3 },
					{ id: 'a', t: 9 },
					{ id: 'd', t: 4 }
				],
				next: null,
				total: 3
			},
			customers
		};
		const ops = imageOps(before, after);
		expect(ops?.every((op) => op.path[0] === 'orders')).toBe(true);
		expect(patched(before, ops ?? [], 'page')).toEqual(after);
		expect(imageOps(before, before)).toEqual([]);
		expect(imageOps({ id: 'a', t: 1 }, { id: 'a', t: 2 })).toBeUndefined();
		expect(
			imageOps({ rows: [{ id: 'a' }, { id: 'a' }], next: null }, { rows: [], next: null })
		).toBeUndefined();
	});
});

describe('engine/live: a view sorted by a related field', () => {
	const O = (n: number) => `0199a000-0000-7000-8000-00000000000${n}`;
	const row = (n: number, over: { [k: string]: Json } = {}) =>
		order({ id: O(n), title: `t${n}`, customer: 'c1', ...over });
	const byCustomer = {
		select: { title: true },
		all: true,
		order_by: { customer: { name: 'asc' } }
	};
	const two = page({ id: O(1), title: 't1' }, { id: O(2), title: 't2' });
	const after = Effect.fn('Test.after')(function* (
		commit: readonly Captured[],
		reread: Json = null
	) {
		let answered = false;
		const { hub, frames, asked, connect } = yield* setup((r) =>
			answered ? reread : ((answered = true), two)
		);
		const c = yield* connect(admin);
		yield* hub.register(c, 'v', { read: yield* read(cat, 'orders', byCustomer) });
		yield* TestClock.adjust(0);
		frames.length = 0;
		asked.length = 0;
		hub.publish(commit);
		yield* hub.settled;
		yield* TestClock.adjust(0);
		return { frames: frames.filter((f) => f.t !== 'v'), asked, sweep: yield* hub.sweep };
	});

	it.effect('renaming the target row makes the view undecidable: it re-reads (counted)', () =>
		Effect.gen(function* () {
			const swapped = page({ id: O(2), title: 't2' }, { id: O(1), title: 't1' });
			const x = yield* after(
				[
					cap(
						{ id: 'c1', name: 'Acme', blocked: false },
						{ id: 'c1', name: 'Zeta', blocked: false },
						'customers'
					)
				],
				swapped
			);
			expect(x.asked).toEqual([
				expect.objectContaining({
					kind: 'read',
					model: 'orders',
					order: [{ field: 'customer.name', dir: 'asc' }]
				})
			]);
			// the re-read crosses as the row it moved
			expect(x.frames).toEqual([
				{
					t: 'delta',
					view: 'v',
					v: 1,
					ops: [{ op: 'upsert', path: [], index: 0, row: { id: O(2), title: 't2' } }]
				}
			]);
			expect(held(x.frames, 'v', two)).toEqual(swapped);
			expect(x.sweep.conservative).toBe(1);
		})
	);

	it.effect('a row whose relation is unchanged is patched in place with no read', () =>
		Effect.gen(function* () {
			const x = yield* after([cap(row(2), row(2, { title: 'new' }))]);
			expect(x.asked).toEqual([]);
			expect(x.frames).toEqual([
				{
					t: 'delta',
					view: 'v',
					v: 1,
					ops: [{ op: 'patch', path: [], id: O(2), set: { title: 'new' } }]
				}
			]);
		})
	);

	it.effect(
		'a changed relation or an insert cannot be placed from the image: the view re-reads',
		() =>
			Effect.gen(function* () {
				const moved = yield* after([cap(row(2), row(2, { customer: 'c2' }))], two);
				expect(moved.asked).toEqual([expect.objectContaining({ kind: 'read', model: 'orders' })]);
				const inserted = yield* after([cap(null, row(3))], two);
				expect(inserted.asked).toEqual([
					expect.objectContaining({ kind: 'read', model: 'orders' })
				]);
				expect(inserted.sweep.conservative).toBe(1);
			})
	);
});

describe("engine/live: a read's permissions", () => {
	const O = (n: number) => `0199a000-0000-7000-8000-00000000000${n}`;
	const row = (n: number, over: { [k: string]: Json } = {}) =>
		order({ id: O(n), title: `t${n}`, ...over });
	/** Lets every fiber go on until `ready`; work that never comes fails the assertion after it. */
	const soon = (ready: () => boolean) =>
		Effect.repeat(Effect.yieldNow, { until: ready, times: 500 });
	const orders = Effect.gen(function* () {
		const all = yield* read(cat, 'orders', { all: true });
		return { kind: 'request' as const, roots: [{ root: 'orders', read: all }] };
	});
	const permission = (id: string, revision: number): RecordCapabilities => ({
		model: 'orders',
		id,
		revision,
		fields: {},
		update: { allowed: true, proposal: false, reasons: [] },
		delete: { allowed: false, proposal: false, reasons: ['no_grant'] },
		moves: {},
		proposal_moves: {}
	});
	const judged = (frames: readonly Frame[]) =>
		frames.flatMap((f) => (f.t === 'permissions' ? [f.rows['orders'] ?? {}] : []));

	it.effect(
		'the rows go first; their permissions follow, and a changed row alone is judged again',
		() =>
			Effect.gen(function* () {
				let rows = [row(1), row(2)];
				const { hub, frames, connect } = yield* setup((r) =>
					r.kind === 'request' ? { orders: page(...rows) } : page(...rows)
				);
				const c = yield* connect();
				const asked: (readonly string[])[] = [];
				const gate = yield* Deferred.make<void>();
				yield* hub.register(c, 'q', {
					read: yield* orders,
					permissions: {
						judge: (ids) =>
							Effect.gen(function* () {
								const of = ids['orders'] ?? [];
								asked.push(of);
								yield* Deferred.await(gate);
								return { orders: Object.fromEntries(of.map((id) => [id, permission(id, 1)])) };
							})
					}
				});
				yield* soon(() => asked.length > 0);
				// the rows are out while their permissions are still being judged, and a change reaches the page too
				expect(answers(frames)).toEqual(['q']);
				expect(judged(frames)).toEqual([]);
				rows = [row(1), row(2, { title: 'new' })];
				hub.publish([cap(row(2), row(2, { title: 'new' }))]);
				yield* hub.settled;
				yield* soon(() => patches(frames).length > 0);
				expect(patches(frames)).toHaveLength(1);
				expect(judged(frames)).toEqual([]);
				yield* Deferred.succeed(gate, undefined);
				yield* soon(() => judged(frames).length > 1);
				expect(asked).toEqual([[O(1), O(2)], [O(2)]]);
				expect(judged(frames).map((of) => Object.keys(of))).toEqual([[O(1), O(2)], [O(2)]]);
			})
	);

	it.effect('a read that does not ask is never judged; a dropped view stops', () =>
		Effect.gen(function* () {
			const { hub, frames, connect } = yield* setup((r) =>
				r.kind === 'request' ? { orders: page(row(1)) } : page(row(1))
			);
			const c = yield* connect();
			yield* hub.register(c, 'plain', { read: yield* orders });
			const gate = yield* Deferred.make<void>();
			let asked = 0;
			yield* hub.register(c, 'gone', {
				read: yield* orders,
				permissions: {
					judge: () =>
						Effect.as(
							Effect.andThen(
								Effect.sync(() => void asked++),
								Deferred.await(gate)
							),
							{}
						)
				}
			});
			yield* soon(() => asked > 0);
			yield* hub.drop(c, 'gone');
			yield* Deferred.succeed(gate, undefined);
			yield* soon(() => frames.some((f) => f.t === 'permissions'));
			expect(answers(frames)).toEqual(['plain', 'gone']);
			expect(frames.some((f) => f.t === 'permissions')).toBe(false);
		})
	);

	it.effect('rows that could not be judged say so, and the next change judges them again', () =>
		Effect.gen(function* () {
			let rows = [row(1)];
			const { hub, frames, connect } = yield* setup((r) =>
				r.kind === 'request' ? { orders: page(...rows) } : page(...rows)
			);
			const c = yield* connect();
			let failing = true;
			yield* hub.register(c, 'q', {
				read: yield* orders,
				permissions: {
					judge: () =>
						failing
							? Effect.fail(FuselageError.make('busy', 'deliver', 'The database is busy.'))
							: Effect.succeed({ orders: { [O(1)]: permission(O(1), 1) } })
				}
			});
			yield* soon(() => frames.some((f) => f.t === 'unjudged'));
			expect(frames.filter((f) => f.t === 'unjudged')).toEqual([
				{ t: 'unjudged', view: 'q', code: 'busy', message: 'The database is busy.' }
			]);
			failing = false;
			rows = [row(1, { title: 'new' })];
			hub.publish([cap(row(1), row(1, { title: 'new' }))]);
			yield* hub.settled;
			yield* soon(() => judged(frames).length > 0);
			expect(judged(frames)).toEqual([{ [O(1)]: permission(O(1), 1) }]);
		})
	);

	it.effect("a parent's change judges every child row again, with no row of the read changed", () =>
		Effect.gen(function* () {
			const { hub, frames, connect } = yield* setup((r) =>
				r.kind === 'request' ? { orders: page(row(1), row(2)) } : page(row(1), row(2))
			);
			const c = yield* connect();
			const asked: (readonly string[])[] = [];
			yield* hub.register(c, 'q', {
				read: yield* orders,
				permissions: {
					parent: { model: 'customers', id: 'c1' },
					judge: (ids) =>
						Effect.sync(() => {
							asked.push(ids['orders'] ?? []);
							return { orders: {} };
						})
				}
			});
			yield* soon(() => asked.length === 1);
			hub.publish([cap({ id: 'c2', name: 'a' }, { id: 'c2', name: 'b' }, 'customers')]);
			hub.publish([cap({ id: 'c1', name: 'a' }, { id: 'c1', name: 'b' }, 'customers')]);
			yield* hub.settled;
			yield* soon(() => asked.length === 2);
			expect(asked).toEqual([
				[O(1), O(2)],
				[O(1), O(2)]
			]);
			expect(answers(frames)).toEqual(['q']);
		})
	);

	it.effect('judging gives way to the reads in flight', () =>
		Effect.gen(function* () {
			const slow = yield* Deferred.make<void>(),
				reading = yield* Deferred.make<void>();
			const order_of: string[] = [];
			const value = { orders: page(row(1)) };
			const hub = yield* makeHub((batch) =>
				Effect.gen(function* () {
					if (batch.some((ir) => ir.kind === 'get')) {
						yield* Deferred.succeed(reading, undefined);
						yield* Deferred.await(slow);
						order_of.push('read');
					}
					return batch.map(() => value);
				})
			);
			const frames: Frame[] = [];
			const { id: c } = yield* connection(hub, admin, frames);
			yield* hub.register(c, 'q', {
				read: yield* orders,
				permissions: {
					judge: (_rows, _authority, give_way) =>
						Effect.gen(function* () {
							yield* Deferred.await(reading);
							yield* give_way;
							order_of.push('judged');
							return {};
						})
				}
			});
			yield* hub
				.register(c, 'slow', { read: yield* get(cat, 'orders', O(1)) })
				.pipe(Effect.forkScoped);
			yield* soon(() => order_of.length > 0);
			expect(order_of).toEqual([]);
			yield* Deferred.succeed(slow, undefined);
			yield* soon(() => order_of.length === 2);
			expect(order_of).toEqual(['read', 'judged']);
		})
	);
});

describe('engine/live: registration and budgets', () => {
	it.effect(
		'literal time and read requests need no live options; a cursor page registers like any read',
		() =>
			Effect.gen(function* () {
				const { hub, connect, disconnect } = yield* setup();
				const c = yield* connect();
				const timed = yield* read(cat, 'orders', {
					where: { created_at: { gte: '2026-09-24T10:00:00.000Z' } },
					all: true
				});
				yield* hub.register(c, 'a', { read: timed });
				yield* hub.register(c, 'q', {
					read: { kind: 'request', roots: [{ root: 'orders', read: timed }] }
				});
				const cursor = yield* read(cat, 'orders', { limit: 5 });
				if (cursor.kind !== 'read') throw new Error('The fixture requires a model read');
				yield* hub.register(c, 'p', {
					read: {
						...cursor,
						page: {
							_tag: 'Limit',
							limit: 5,
							after: encode_cursor('h', ['0199a000-0000-7000-8000-000000000001'])
						}
					}
				});
				yield* disconnect(c);
			})
	);

	it.effect(
		'an answer over 2 MiB errors that view alone; the stream and its other views go on',
		() =>
			Effect.gen(function* () {
				const big = 'x'.repeat(LIVE.subscriptionBytes);
				const { hub, frames, connect, ended } = yield* setup((r) =>
					r.kind === 'get' ? big : null
				);
				const c = yield* connect();
				yield* hub.register(c, 'big', { read: yield* get(cat, 'orders', 'o1') });
				yield* hub.register(c, 'all', { read: yield* read(cat, 'orders', { all: true }) });
				yield* TestClock.adjust(0);
				expect(frames.filter((f) => f.t === 'error')).toEqual([
					expect.objectContaining({ view: 'big', code: 'subscription_too_large' })
				]);
				expect(answers(frames)).toEqual(['all']);
				expect(ended()).toBe(false);
				expect(yield* hub.retained).toBeLessThan(100);
			})
	);

	it.effect('the 501st view on a connection is tooManySubscriptions', () =>
		Effect.gen(function* () {
			const { hub, connect, disconnect } = yield* setup();
			const c = yield* connect();
			for (let i = 0; i < LIVE.perConnection; i++)
				yield* hub.register(c, `v${i}`, { read: yield* get(cat, 'orders', `o${i}`) });
			expect(
				yield* Effect.flip(hub.register(c, 'one-more', { read: yield* get(cat, 'orders', 'x') }))
			).toMatchObject({ code: 'too_many_subscriptions' });
		})
	);

	it.effect('an authority change re-answers; a generation change closes with { release }', () =>
		Effect.gen(function* () {
			const { hub, frames, connect, ended } = yield* setup();
			const c = yield* connect();
			yield* hub.register(c, 'all', { read: yield* read(cat, 'orders', { all: true }) });
			yield* TestClock.adjust(0);
			frames.length = 0;
			yield* hub.authorize(c, rep);
			yield* TestClock.adjust(0);
			expect(answers(frames)).toEqual(['all']);
			yield* hub.close('r2');
			yield* TestClock.adjust(0);
			expect(frames.at(-1)).toEqual({ t: 'close', release: 'r2' });
			expect(ended()).toBe(true);
			expect(yield* hub.retained).toBe(0);
		})
	);
});

describe('protocol/wire', () => {
	it('maps outcomes to HTTP and gives public and API-key actors codes only', () => {
		const refused = {
			kind: 'refused',
			code: 'unique',
			message: 'That name is taken.',
			field: 'name'
		} as const;
		expect([
			status_of({ kind: 'committed', output: null, records: [] }),
			status_of({ kind: 'pending_approval', request_id: 'r', records: [] }),
			status_of({ kind: 'conflict', records: [] }),
			status_of({ kind: 'unknown', invocation: 'i' }),
			status_of(refused),
			status_of({ ...refused, code: 'forbidden' }),
			status_of({ ...refused, code: 'rate_limited' })
		]).toEqual([200, 202, 409, 504, 422, 403, 429]);
		expect(redact(refused, { kind: 'api_key', key: 'k' })).toEqual({
			kind: 'refused',
			code: 'unique',
			message: 'unique',
			field: 'name'
		});
		expect(redact(refused, member('u1'))).toBe(refused);
	});
});

const present = <A>(value: A | null | undefined): A => {
	if (value === null || value === undefined) throw new Error('Missing fixture value');
	return value;
};
const Page = Schema.Struct({
	rows: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
	next: Schema.NullOr(Schema.String)
});
/** A page client's read request answer: one root's page. */
type Orders = { orders: typeof Page.Type };
const OrdersAnswer = Schema.Struct({ orders: Page });
const all_orders: { readonly read: WireRead } = { read: { m: 'view', a: [{ orders: {} }] } };
const north_orders: { readonly read: WireRead } = {
	read: { m: 'view', a: [{ orders: { where: { region: { eq: 'north' } } } }] }
};
const observe = Effect.fn('Test.observeClient')(function* <A, E>(stream: Stream.Stream<A, E>) {
	const answers = yield* Queue.unbounded<A>();
	let current: A | undefined;
	const fiber = yield* stream.pipe(
		Stream.runForEach((value) =>
			Effect.gen(function* () {
				current = value;
				yield* Queue.offer(answers, value);
			})
		),
		Effect.forkScoped
	);
	return {
		current: () => present(current),
		next: Queue.take(answers),
		fiber,
		stop: Fiber.interrupt(fiber)
	};
});
const client = Effect.fn('Test.client')(function* (config: Partial<FuselageConfig> = {}) {
	const scope = yield* Scope.make();
	const close = Scope.close(scope, Exit.void);
	yield* Effect.addFinalizer(() => close);
	const sources: EventSourceLike[] = [],
		closed: number[] = [],
		registered: LiveBody[] = [];
	const opened = yield* Queue.unbounded<EventSourceLike>();
	const registration = yield* Queue.unbounded<LiveBody>();
	const fetch: typeof globalThis.fetch = async (_input, init) => {
		const body = Schema.decodeUnknownSync(Schema.fromJsonString(LiveBody))(
			await new Response(init?.body).text()
		);
		registered.push(body);
		Queue.offerUnsafe(registration, body);
		return Response.json({ errors: [] });
	};
	const fuselage = yield* create_fuselage({
		actor: null,
		policies: [],
		locale: 'en',
		base: 'http://localhost',
		fetch,
		...config,
		operation_outputs: { automations: {} },
		open_stream: () => {
			const index = sources.length;
			const source: EventSourceLike = {
				onmessage: null,
				onerror: null,
				close: () => {
					closed.push(index);
				}
			};
			sources.push(source);
			Queue.offerUnsafe(opened, source);
			return source;
		}
	}).pipe(Effect.provideService(Scope.Scope, scope));
	const statuses: SyncStatus[] = [];
	const status = yield* observe(fuselage.sync);
	yield* status.next;
	const tracked = yield* fuselage.sync.pipe(
		Stream.runForEach((value) =>
			Effect.sync(() => {
				statuses.push(value);
			})
		),
		Effect.forkScoped
	);
	void tracked;
	// Opening enqueues the source before the stream installs its callbacks.
	const push = (frame: Frame) =>
		TestClock.adjust(0).pipe(
			Effect.andThen(
				Effect.sync(() =>
					present(present(sources.at(-1)).onmessage)(
						new MessageEvent('message', { data: JSON.stringify(frame) })
					)
				)
			)
		);
	const drop = Effect.sync(() => present(sources.at(-1)).onerror?.(new Event('error')));
	const settle = TestClock.adjust(0);
	return {
		fuselage,
		scope,
		close,
		sources,
		closed,
		registered,
		registration: Queue.take(registration),
		opened: Queue.take(opened),
		status,
		statuses,
		push,
		drop,
		settle
	};
});
const midpoint = <A, E, R>(work: Effect.Effect<A, E, R>) =>
	work.pipe(
		Effect.provideService(Random.Random, { nextIntUnsafe: () => 0, nextDoubleUnsafe: () => 0.5 })
	);

describe('$fuselage client without a server', () => {
	it.effect(
		'a live consumer can await an act while every other consumer observes its final repaint',
		() =>
			Effect.gen(function* () {
				const written = {
					id: '0199a000-0000-7000-8000-000000000001',
					title: 'from live',
					revision: 1
				};
				const finalShown = yield* Deferred.make<void>();
				const allowAcknowledgement = yield* Deferred.make<void>();
				const completed = yield* Deferred.make<void>();
				const selfObserved = yield* Deferred.make<void>();
				const ready = yield* Deferred.make<void>();
				const fetch: typeof globalThis.fetch = async (input, init) => {
					const request = new Request(input, init);
					if (new URL(request.url).pathname.endsWith('/live')) return Response.json({ errors: [] });
					const body = Schema.decodeUnknownSync(ActBody)(await request.json());
					expect(body).toMatchObject({
						acts: { 'orders.create': [{ title: 'from live' }] }
					});
					// a read request's view is re-answered whole on a commit (the hub patches pages and records only)
					const frame: Frame = {
						t: 'answer',
						view: 'v1',
						v: 1,
						value: { orders: { rows: [written], next: null } }
					};
					present(present(transportClient.sources.at(-1)).onmessage)(
						new MessageEvent('message', { data: JSON.stringify(frame) })
					);
					return Response.json({
						outcome: {
							kind: 'committed',
							output: { 'orders.create': null },
							records: [{ model: 'orders', id: written.id, revision: 1 }]
						},
						v: 1
					});
				};
				const transportClient = yield* client({ fetch, uuid: () => 'live-act' });
				let other: Orders | undefined;
				const final = (value: Orders) =>
					value.orders.rows.length === 1 && value.orders.rows[0]?.['id'] === written.id;
				yield* transportClient.fuselage.observe(all_orders, OrdersAnswer).pipe(
					Stream.runForEach((value) =>
						Effect.gen(function* () {
							other = value;
							if (value.orders.rows.length === 0) yield* Deferred.succeed(ready, undefined);
							if (final(value)) {
								yield* Deferred.succeed(finalShown, undefined);
								yield* Deferred.await(allowAcknowledgement);
							}
						})
					),
					Effect.forkScoped
				);
				yield* transportClient.opened;
				yield* transportClient.push({ t: 'hello', conn: 'live-callback', v: 0 });
				yield* transportClient.push({
					t: 'answer',
					view: 'v1',
					v: 0,
					value: { orders: { rows: [], next: null } }
				});
				yield* Deferred.await(ready);
				let invoked = false;
				yield* transportClient.fuselage.observe(all_orders, OrdersAnswer).pipe(
					Stream.runForEach((value) =>
						Effect.gen(function* () {
							if (!invoked) {
								invoked = true;
								const result = yield* transportClient.fuselage.native_act({
									'orders.create': [
										{
											title: 'from live'
										}
									]
								});
								expect(result).toMatchObject({
									kind: 'committed',
									records: [{ model: 'orders', id: written.id, revision: 1 }]
								});
								expect(present(other).orders.rows).toEqual([written]);
								yield* Deferred.succeed(completed, undefined);
							}
							if (final(value)) yield* Deferred.succeed(selfObserved, undefined);
						})
					),
					Effect.forkScoped
				);
				yield* Deferred.await(finalShown);
				expect((yield* Deferred.poll(completed))._tag).toBe('None');
				yield* Deferred.succeed(allowAcknowledgement, undefined);
				yield* Deferred.await(completed);
				yield* Deferred.await(selfObserved);
				expect(present(other).orders.rows).toEqual([written]);
			})
	);
	it.effect(
		'late events from a closed stream neither replay notice arrivals nor retire its replacement',
		() =>
			midpoint(
				Effect.gen(function* () {
					const sources: EventSourceLike[] = [],
						closed: number[] = [],
						frames: Frame[] = [];
					const received = yield* Queue.unbounded<Frame>();
					const open = () => {
						const index = sources.length;
						const source: EventSourceLike = {
							onmessage: null,
							onerror: null,
							close: () => {
								closed.push(index);
							}
						};
						sources.push(source);
						return source;
					};
					const fiber = yield* liveStream(open).pipe(
						Stream.runForEach(({ message: frame }) =>
							Effect.sync(() => {
								frames.push(frame);
								Queue.offerUnsafe(received, frame);
							})
						),
						Effect.forkScoped
					);
					yield* TestClock.adjust(0);
					const first = present(sources[0]);
					first.onmessage?.(
						new MessageEvent('message', {
							data: JSON.stringify({ t: 'hello', conn: 'old', v: 10 })
						})
					);
					yield* Queue.take(received);
					first.onerror?.(new Event('error'));
					yield* TestClock.adjust(500);
					const next = present(sources[1]);
					next.onmessage?.(
						new MessageEvent('message', { data: JSON.stringify({ t: 'hello', conn: 'new', v: 0 }) })
					);
					yield* Queue.take(received);
					first.onmessage?.(
						new MessageEvent('message', {
							data: JSON.stringify({
								t: 'answer',
								view: 'v1',
								v: 11,
								value: { rows: [] },
								arrivals: [{ id: 'old-notice' }]
							})
						})
					);
					first.onerror?.(new Event('error'));
					yield* TestClock.adjust(0);
					expect(frames).toEqual([
						{ t: 'hello', conn: 'old', v: 10 },
						{ t: 'hello', conn: 'new', v: 0 }
					]);
					expect(closed).toEqual([0]);
					expect(fiber.pollUnsafe()).toBeUndefined();
					yield* Fiber.interrupt(fiber);
					expect(closed).toEqual([0, 1]);
				})
			)
	);
	it.effect(
		'notifies committed arrivals once across inbox views, without boot or reconnect history, and recovers after sequence reset',
		() =>
			Effect.gen(function* () {
				const arrived: Json[] = [];
				const c = yield* client({
					on_notice: (notice) => {
						arrived.push(notice['id'] ?? null);
					}
				});
				const query = { read: { m: 'inbox' as const, a: [] } };
				const first = yield* observe(c.fuselage.observe(query, Schema.Unknown));
				const second = yield* observe(
					c.fuselage.observe({ read: { m: 'inbox', a: [{ requests: true }] } }, Schema.Unknown)
				);
				yield* c.opened;
				const notice = (id: string) => ({ id, title: id, read: false });
				yield* c.push({ t: 'hello', conn: 'first', v: 0 });
				yield* c.registration;
				yield* c.push({
					t: 'answer',
					view: 'v1',
					v: 0,
					value: { rows: [notice('historical')], unread: 1 }
				});
				yield* first.next;
				expect(arrived).toEqual([]);
				yield* c.push({
					t: 'answer',
					view: 'v1',
					v: 1,
					value: { rows: [notice('fresh')], unread: 2 },
					arrivals: [notice('fresh')]
				});
				yield* first.next;
				yield* c.push({
					t: 'answer',
					view: 'v2',
					v: 1,
					value: { rows: [notice('fresh')], unread: 2 },
					arrivals: [notice('fresh')]
				});
				yield* second.next;
				expect(arrived).toEqual(['fresh']);
				yield* c.push({ t: 'hello', conn: 'reconnect', v: 9 });
				yield* c.registration;
				yield* c.push({
					t: 'answer',
					view: 'v1',
					v: 9,
					value: { rows: [notice('missed-while-offline')], unread: 3 }
				});
				yield* first.next;
				expect(arrived).toEqual(['fresh']);
				yield* c.push({
					t: 'answer',
					view: 'v1',
					v: 10,
					value: { rows: [notice('after-reconnect')], unread: 4 },
					arrivals: [notice('after-reconnect')]
				});
				yield* first.next;
				yield* c.push({ t: 'hello', conn: 'server-restart', v: 0 });
				yield* c.registration;
				yield* c.push({ t: 'answer', view: 'v1', v: 0, value: { rows: [], unread: 4 } });
				yield* first.next;
				yield* c.push({
					t: 'answer',
					view: 'v1',
					v: 1,
					value: { rows: [notice('after-restart')], unread: 5 },
					arrivals: [notice('after-restart')]
				});
				yield* first.next;
				expect(arrived).toEqual(['fresh', 'after-reconnect', 'after-restart']);
				yield* c.close;
			})
	);
	it.effect(
		'a refused write paints while in flight and un-paints; a network failure is unknown with the key',
		() =>
			Effect.gen(function* () {
				let during = -1,
					offline = false;
				const fetched = yield* Queue.unbounded<void>();
				const response = yield* Deferred.make<Response>();
				const painted = yield* Deferred.make<void>();
				const run = yield* FiberSet.makeRuntimePromise();
				const fetch: typeof globalThis.fetch = async (url, init) => {
					if (String(url).endsWith('/live')) return Response.json({ errors: [] });
					if (offline) throw new TypeError('offline');
					return run(
						Effect.gen(function* () {
							yield* Deferred.await(painted);
							during = view.current().orders.rows.length;
							yield* Queue.offer(fetched, undefined);
							return yield* Deferred.await(response);
						}),
						init?.signal == null ? {} : { signal: init.signal }
					);
				};
				const c = yield* client({ fetch, uuid: () => 'k1' });
				const view = yield* observe(c.fuselage.observe(all_orders, OrdersAnswer));
				yield* c.opened;
				yield* c.push({ t: 'hello', conn: 'c1', v: 0 });
				yield* c.push({
					t: 'answer',
					view: 'v1',
					v: 0,
					value: { orders: { rows: [order()], next: null } }
				});
				yield* view.next;
				const write = yield* c.fuselage
					.native_act({ 'orders.create': [{ title: 'x' }] })
					.pipe(Effect.flip, Effect.forkScoped);
				yield* view.next;
				yield* Deferred.succeed(painted, undefined);
				yield* Queue.take(fetched);
				yield* Deferred.succeed(
					response,
					Response.json(
						{ outcome: { kind: 'refused', code: 'forbidden', message: 'No.' }, v: 0 },
						{ status: 403 }
					)
				);
				expect(yield* Fiber.join(write)).toMatchObject({ _tag: 'ActRefused', code: 'forbidden' });
				yield* view.next;
				expect([during, view.current().orders.rows.length]).toEqual([2, 1]);
				offline = true;
				expect(
					yield* Effect.flip(c.fuselage.native_act({ 'orders.create': [{ title: 'x' }] }))
				).toMatchObject({
					_tag: 'ActUnknown',
					invocation: 'k1'
				});
				yield* c.settle;
				expect(view.current().orders.rows).toHaveLength(1);
				expect(c.fuselage.t('hello {name}', { name: 'Ada' })).toBe('hello Ada');
				yield* view.stop;
			})
	);
	it.effect(
		'applies each delta to the image its previous frame left, whatever its `v`, and re-registers a view one does not fit',
		() =>
			Effect.gen(function* () {
				const c = yield* client();
				// a page view (the inbox): the shape the hub patches in place
				const inbox = { m: 'inbox', a: [{ requests: true }] } as const;
				const view = yield* observe(c.fuselage.observe({ read: inbox }, Page));
				const titles = () => view.current().rows.map((row) => row['title']);
				yield* c.opened;
				yield* c.push({ t: 'hello', conn: 'c1', v: 0 });
				yield* c.registration;
				yield* c.push({ t: 'answer', view: 'v1', v: 1, value: { rows: [order()], next: null } });
				yield* view.next;
				yield* c.push({
					t: 'delta',
					view: 'v1',
					v: 2,
					ops: [
						{ op: 'upsert', path: [], index: 0, row: order({ id: 'o0', title: 'chair' }) },
						{ op: 'upsert', path: [], index: 1, row: order({ title: 'lamp' }) }
					]
				});
				yield* view.next;
				expect(titles()).toEqual(['chair', 'lamp']);
				// `v` is the lane's watermark, not a delta's base: one batch may stamp a view's answer and its delta alike
				yield* c.push({
					t: 'delta',
					view: 'v1',
					v: 2,
					ops: [{ op: 'remove', path: [], id: 'o0' }]
				});
				yield* view.next;
				expect(titles()).toEqual(['lamp']);
				c.registered.length = 0;
				yield* c.push({
					t: 'delta',
					view: 'v1',
					v: 3,
					ops: [
						{ op: 'remove', path: [], id: 'o1' },
						{ op: 'upsert', path: [], index: 5, row: order({ id: 'o9' }) }
					]
				});
				yield* c.registration;
				// no op of a delta that does not fit is applied
				expect(titles()).toEqual(['lamp']);
				expect(c.registered).toEqual([
					{
						conn: 'c1',
						drop: [],
						add: [{ view: 'v1', read: inbox }]
					}
				]);
				// until its whole answer, a re-registering view has no image for a delta to change
				yield* c.push({
					t: 'delta',
					view: 'v1',
					v: 4,
					ops: [{ op: 'remove', path: [], id: 'o1' }]
				});
				yield* c.settle;
				expect(titles()).toEqual(['lamp']);
				expect(c.registered).toHaveLength(1);
				yield* c.push({
					t: 'answer',
					view: 'v1',
					v: 4,
					value: { rows: [order({ title: 'desk' })], next: null }
				});
				yield* view.next;
				expect(titles()).toEqual(['desk']);
				yield* view.stop;
			})
	);
	it.effect('a delta changes the named root its path names and leaves the others as they are', () =>
		Effect.gen(function* () {
			const c = yield* client();
			const both = { read: { m: 'view', a: [{ orders: {}, customers: {} }] } } as const;
			const view = yield* observe(
				c.fuselage.observe(both, Schema.Struct({ orders: Page, customers: Page }))
			);
			yield* c.opened;
			yield* c.push({ t: 'hello', conn: 'c1', v: 0 });
			yield* c.registration;
			const customers = { rows: [{ id: 'c1', name: 'Acme' }], next: null };
			yield* c.push({
				t: 'answer',
				view: 'v1',
				v: 1,
				value: {
					orders: { rows: [order(), order({ id: 'o2', title: 'lamp' })], next: null },
					customers
				}
			});
			yield* view.next;
			yield* c.push({
				t: 'delta',
				view: 'v1',
				v: 2,
				ops: [
					{ op: 'upsert', path: ['orders'], index: 1, row: order({ id: 'o2', title: 'chair' }) }
				]
			});
			yield* view.next;
			expect(view.current()).toEqual({
				orders: { rows: [order(), order({ id: 'o2', title: 'chair' })], next: null },
				customers
			});
			yield* view.stop;
		})
	);
	it.effect(
		'a dropped link reports down, retries on a doubling backoff, and the next hello re-answers every view; scope closure retires it',
		() =>
			midpoint(
				Effect.gen(function* () {
					const c = yield* client();
					const view = yield* observe(c.fuselage.observe(all_orders, OrdersAnswer));
					yield* c.opened;
					expect(c.status.current()).toBe('connecting');
					yield* c.push({ t: 'hello', conn: 'c1', v: 0 });
					yield* c.registration;
					yield* c.push({
						t: 'answer',
						view: 'v1',
						v: 0,
						value: { orders: { rows: [order()], next: null } }
					});
					yield* view.next;
					expect(c.status.current()).toBe('live');
					expect(c.statuses.at(-1)).toBe('live');
					yield* c.drop;
					yield* c.settle;
					expect(c.closed).toEqual([0]);
					expect(c.status.current()).toBe('connecting');
					yield* TestClock.adjust(499);
					expect(c.sources).toHaveLength(1);
					yield* TestClock.adjust(1);
					yield* c.opened;
					expect(c.sources).toHaveLength(2);
					yield* c.drop;
					yield* TestClock.adjust(999);
					expect(c.sources).toHaveLength(2);
					yield* TestClock.adjust(1);
					yield* c.opened;
					expect(c.sources).toHaveLength(3);
					yield* c.push({ t: 'hello', conn: 'c2', v: 4 });
					yield* c.registration;
					yield* c.push({
						t: 'answer',
						view: 'v1',
						v: 4,
						value: { orders: { rows: [order({ id: 'o2' })], next: null } }
					});
					yield* view.next;
					expect(c.registered.map((body) => body.conn)).toEqual(['c1', 'c2']);
					expect(present(c.registered[1]).add?.map((item) => item.view)).toEqual(['v1']);
					expect(present(view.current().orders.rows[0])['id']).toBe('o2');
					expect(c.statuses.at(-1)).toBe('live');
					yield* c.close;
					yield* c.settle;
					expect(c.closed).toEqual([0, 1, 2]);
					expect(c.status.current()).toBe('idle');
					yield* view.stop;
				})
			)
	);
	it.effect(
		'a drop backs off from 0.5 s ±50% and wakes on online; background tabs keep retrying',
		() =>
			Effect.gen(function* () {
				let random = 0.5;
				const listeners: Record<string, () => void> = {};
				const signals = {
					hidden: false,
					addEventListener: (type: string, run: () => void) => {
						listeners[type] = run;
					},
					removeEventListener: (type: string) => {
						delete listeners[type];
					}
				};
				const test = Effect.gen(function* () {
					const c = yield* client({ signals });
					const view = yield* observe(c.fuselage.observe(all_orders, Schema.Unknown));
					yield* c.opened;
					let conns = 0;
					const hello = () =>
						c
							.push({ t: 'hello', conn: `c${++conns}`, v: conns })
							.pipe(Effect.andThen(c.registration));
					yield* hello();
					const drop = Effect.gen(function* () {
						const down = c.sources.length;
						yield* c.drop;
						yield* c.settle;
						expect(c.status.current()).toBe('connecting');
						return down;
					});
					const after = (ms: number, want: number) =>
						Effect.gen(function* () {
							const opening = want > c.sources.length;
							yield* TestClock.adjust(ms);
							if (opening) yield* c.opened;
							expect(c.sources).toHaveLength(want);
						});
					random = 0;
					const low = yield* drop;
					yield* after(249, low);
					yield* after(1, low + 1);
					random = 0.999;
					const high = yield* drop;
					yield* after(1498, high);
					yield* after(1, high + 1);
					random = 0.5;
					for (const wait of [2000, 4000, 8000, 16000, 30000]) {
						const down = yield* drop;
						yield* after(wait - 1, down);
						yield* after(1, down + 1);
					}
					const slept = yield* drop;
					present(listeners['online'])();
					yield* c.opened;
					expect(c.sources).toHaveLength(slept + 1);
					const capped = yield* drop;
					signals.hidden = true;
					present(listeners['visibilitychange'])();
					yield* c.settle;
					yield* after(30000, capped + 1);
					expect(c.closed).toHaveLength(capped);
					expect(c.status.current()).toBe('connecting');
					signals.hidden = false;
					listeners['visibilitychange']?.();
					yield* c.settle;
					expect(c.sources).toHaveLength(capped + 1);
					yield* hello();
					expect(c.registered.map((body) => body.conn)).toEqual(
						Array.from({ length: conns }, (_, i) => `c${i + 1}`)
					);
					expect(c.registered.at(-1)?.add?.map((item) => item.view)).toEqual(['v1']);
					expect(c.status.current()).toBe('live');
					yield* view.stop;
				});
				yield* test.pipe(
					Effect.provideService(Random.Random, {
						nextIntUnsafe: () => 0,
						nextDoubleUnsafe: () => random
					})
				);
			})
	);
	it.effect(
		'a closed client holds nothing: its signal listeners come off and no view grace timer stays armed',
		() =>
			midpoint(
				Effect.gen(function* () {
					const listening = new Set<string>();
					const signals = {
						hidden: false,
						addEventListener: (type: string) => {
							listening.add(type);
						},
						removeEventListener: (type: string) => {
							listening.delete(type);
						}
					};
					const c = yield* client({ signals });
					const view = yield* observe(c.fuselage.observe(all_orders, Schema.Unknown));
					yield* c.opened;
					yield* c.drop;
					yield* c.settle;
					expect([...listening].sort()).toEqual(['online', 'visibilitychange']);
					yield* c.close;
					yield* view.stop;
					expect(listening.size).toBe(0);
					expect(c.closed).toHaveLength(1);
					yield* TestClock.adjust(300000);
					expect(c.sources).toHaveLength(1);
				})
			)
	);
	it.effect('a cursor page registers on the stream like any read and takes its deltas', () =>
		Effect.gen(function* () {
			const c = yield* client();
			const later: { readonly read: WireRead } = {
				read: { m: 'view', a: [{ orders: { limit: 2, after: 'c1' } }] }
			};
			const view = yield* observe(c.fuselage.observe(later, OrdersAnswer));
			yield* c.opened;
			yield* c.push({ t: 'hello', conn: 'c1', v: 0 });
			expect((yield* c.registration).add).toEqual([{ view: 'v1', read: later.read }]);
			yield* c.push({
				t: 'answer',
				view: 'v1',
				v: 0,
				value: { orders: { rows: [order()], next: null } }
			});
			yield* view.next;
			yield* c.push({
				t: 'delta',
				view: 'v1',
				v: 1,
				ops: [{ op: 'patch', path: ['orders'], id: 'o1', set: { title: 'chair' } }]
			});
			expect((yield* view.next).orders.rows).toEqual([order({ title: 'chair' })]);
		})
	);
	it.effect(
		'a view a passing failure unregistered registers again on a backoff; a refusal stays',
		() =>
			Effect.gen(function* () {
				const posts: string[] = [];
				let code = 'internal';
				const fetch: typeof globalThis.fetch = async (_input, init) => {
					const body = Schema.decodeUnknownSync(Schema.fromJsonString(LiveBody))(
						await new Response(init?.body).text()
					);
					const added = body.add ?? [];
					posts.push(...added.map(({ view }) => `${view}:${code}`));
					return Response.json({
						errors: added.map(({ view }) => ({ view, code, message: 'failed' }))
					});
				};
				const c = yield* client({ fetch });
				yield* observe(c.fuselage.observe(all_orders, Schema.Unknown));
				yield* c.opened;
				yield* c.push({ t: 'hello', conn: 'c1', v: 0 });
				// each step lets the registration's reply arrive before the backoff's clock moves
				const wait = (registrations: number) =>
					Effect.gen(function* () {
						for (let i = 0; i < 40 && posts.length < registrations; i++) {
							yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
							yield* TestClock.adjust('500 millis');
						}
					});
				yield* wait(2);
				expect(posts).toEqual(['v1:internal', 'v1:internal']);
				code = 'invalid';
				yield* wait(3);
				yield* wait(4);
				expect(posts).toEqual(['v1:internal', 'v1:internal', 'v1:invalid']);
			})
	);
	it.effect('an inactive image is kept 5 minutes at most', () =>
		Effect.gen(function* () {
			const c = yield* client();
			// another consumer holds the connection while this one's grace passes
			yield* observe(c.fuselage.observe(north_orders, Schema.Unknown));
			const first = yield* observe(c.fuselage.observe(all_orders, OrdersAnswer));
			yield* c.opened;
			yield* c.push({ t: 'hello', conn: 'c1', v: 0 });
			yield* c.registration;
			yield* c.push({
				t: 'answer',
				view: 'v2',
				v: 0,
				value: { orders: { rows: [order()], next: null } }
			});
			yield* first.next;
			yield* first.stop;
			// View lingers live across tab hops within the 5-minute window
			yield* TestClock.adjust('30 seconds');
			yield* TestClock.adjust('270 seconds');
			expect((yield* c.registration).drop).toEqual(['v2']);
			yield* TestClock.adjust('5 minutes');
			yield* observe(c.fuselage.observe(all_orders, OrdersAnswer));
			expect((yield* c.registration).add).toEqual([{ view: 'v3', read: all_orders.read }]);
		})
	);
	it.effect('all queries share one connection that remains live in a visible tab', () =>
		Effect.gen(function* () {
			const signals = { hidden: false, addEventListener: () => {} };
			const c = yield* client({ signals });
			const first = yield* observe(c.fuselage.observe(all_orders, Schema.Unknown));
			yield* c.opened;
			expect(c.sources).toHaveLength(1);
			yield* TestClock.adjust(300000);
			expect(c.sources).toHaveLength(1);
			const next = yield* observe(c.fuselage.observe(north_orders, Schema.Unknown));
			yield* c.settle;
			expect(c.sources).toHaveLength(1);
			yield* TestClock.adjust(300000);
			expect(c.sources).toHaveLength(1);
			yield* first.stop;
			yield* next.stop;
		})
	);
	it.effect(
		'a page hidden for 30 s lets its connection go and reconnects the moment it is visible',
		() =>
			midpoint(
				Effect.gen(function* () {
					const listeners = new Set<() => void>();
					const signals = {
						hidden: false,
						addEventListener: (type: string, run: () => void) => {
							if (type === 'visibilitychange') listeners.add(run);
						},
						removeEventListener: (_type: string, run: () => void) => {
							listeners.delete(run);
						}
					};
					const c = yield* client({ signals });
					const flip = (hidden: boolean) =>
						Effect.sync(() => {
							signals.hidden = hidden;
							for (const run of [...listeners]) run();
						}).pipe(Effect.andThen(c.settle));
					const view = yield* observe(c.fuselage.observe(all_orders, Schema.Unknown));
					yield* c.opened;
					yield* c.push({ t: 'hello', conn: 'c1', v: 0 });
					yield* c.registration;
					yield* flip(true);
					yield* TestClock.adjust(29_999);
					yield* flip(false);
					yield* TestClock.adjust(1);
					expect(c.closed).toEqual([]);
					yield* flip(true);
					yield* TestClock.adjust(30_000);
					expect(c.closed).toEqual([0]);
					expect(c.status.current()).toBe('connecting');
					yield* TestClock.adjust(300_000);
					expect(c.sources).toHaveLength(1);
					yield* flip(false);
					yield* c.opened;
					expect(c.sources).toHaveLength(2);
					yield* c.push({ t: 'hello', conn: 'c2', v: 0 });
					const again = yield* c.registration;
					expect(again.conn).toBe('c2');
					expect(again.add?.map((item) => item.view)).toEqual(['v1']);
					expect(c.status.current()).toBe('live');
					yield* view.stop;
				})
			)
	);
	it.effect(
		'a missing server connection reconnects, and a late old registration cannot poison recovered views',
		() =>
			Effect.gen(function* () {
				const pending: ((response: Response) => void)[] = [];
				const requested = yield* Queue.unbounded<void>();
				const fetch: typeof globalThis.fetch = () =>
					new Promise<Response>((resolve) => {
						pending.push(resolve);
						Queue.offerUnsafe(requested, undefined);
					});
				const c = yield* client({ fetch });
				const view = yield* observe(c.fuselage.observe(all_orders, Schema.Unknown));
				yield* c.opened;
				yield* c.push({ t: 'hello', conn: 'c1', v: 0 });
				yield* Queue.take(requested);
				const another = yield* observe(c.fuselage.observe(north_orders, Schema.Unknown));
				yield* Queue.take(requested);
				const gone = () =>
					Response.json({
						errors: [{ view: 'v1', code: 'not_found', message: 'the live connection is gone' }]
					});
				present(pending[0])(gone());
				yield* c.opened;
				expect(view.fiber.pollUnsafe()).toBeUndefined();
				yield* c.push({ t: 'hello', conn: 'c1', v: 1 });
				yield* Queue.take(requested);
				yield* c.push({
					t: 'answer',
					view: 'v1',
					v: 1,
					value: { orders: { rows: [order()], next: null } }
				});
				yield* view.next;
				present(pending[1])(gone());
				present(pending[2])(Response.json({ errors: [] }));
				yield* c.settle;
				expect(view.fiber.pollUnsafe()).toBeUndefined();
				expect(c.sources).toHaveLength(2);
				expect(c.status.current()).toBe('live');
				yield* another.stop;
				yield* c.close;
			})
	);
	it.effect('one committed change reaches subscriptions on both tab connections', () =>
		Effect.gen(function* () {
			// the store's row: a single-row fetch reads the committed image
			let stored = order();
			const { hub } = yield* setup(() => ({ rows: [stored], next: null }));
			const tabs: Frame[][] = [[], []];
			for (const frames of tabs) {
				const conn = (yield* connection(hub, admin, frames)).id;
				yield* hub.register(conn, 'v1', { read: yield* read(cat, 'orders', { all: true }) });
				yield* TestClock.adjust(0);
				frames.length = 0;
			}
			stored = order({ title: 'updated in another tab' });
			hub.publish([cap(order(), stored)]);
			yield* hub.settled;
			yield* TestClock.adjust(0);
			for (const frames of tabs)
				expect(frames).toContainEqual(expect.objectContaining({ t: 'delta', view: 'v1' }));
		})
	);
});

describe("engine/live: a read request's named roots", () => {
	const O = (n: number) => `0199a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
	const row = (n: number, over: { [k: string]: Json } = {}) =>
		order({ id: O(n), title: `t${n}`, ...over });
	const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
	/** The view's image as a client holds it: its last answer with every later delta applied. */
	/** Orders and customers as a store holds them; the fake reader answers the request from it, as a fresh read would. */
	const group = Effect.fn('Test.liveGroup')(function* (seed: number) {
		const orders = new Map(Array.from({ length: seed }, (_, i) => [O(i + 1), row(i + 1)] as const));
		const customers = new Map([['c1', { id: 'c1', name: 'Acme', blocked: false }]]);
		const sorted = <R extends { readonly id: string }>(rows: ReadonlyMap<string, R>) =>
			[...rows.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
		const fresh = (): Json => ({
			orders: page(...sorted(orders).map(({ id, title }) => ({ id, title }))),
			customers: page(...sorted(customers).map(({ id, name }) => ({ id, name })))
		});
		const request: ReadIR = {
			kind: 'request',
			roots: [
				{
					root: 'orders',
					read: yield* read(cat, 'orders', { select: { title: true }, all: true })
				},
				{
					root: 'customers',
					read: yield* read(cat, 'customers', { select: { name: true }, all: true })
				}
			]
		};
		const live = yield* setup((r) => (r.kind === 'request' ? fresh() : null));
		const conn = yield* live.connect();
		yield* live.hub.register(conn, 'group', { read: request });
		yield* TestClock.adjust(0);
		live.asked.length = 0;
		/** Publishes each commit in one lane batch; the frames it caused, after the client's image matches a fresh read. */
		const commit = Effect.fn('Test.liveCommit')(function* (...captures: readonly Captured[]) {
			const from = live.frames.length;
			for (const c of captures) {
				const image = c.new ?? c.old;
				const id = String(image?.['id']);
				if (c.model === 'orders') {
					if (c.new === null) orders.delete(id);
					else orders.set(id, row(0, { id, title: String(c.new['title']) }));
				} else if (c.new === null) customers.delete(id);
				else customers.set(id, { id, name: String(c.new['name']), blocked: false });
				live.hub.publish([c]);
			}
			yield* live.hub.settled;
			yield* TestClock.adjust(0);
			// apply(old image, ops) is the fresh authorized read at the same state
			expect(held(live.frames, 'group')).toEqual(fresh());
			return live.frames.slice(from).filter((f) => f.t !== 'v');
		});
		return { ...live, conn, request, commit, fresh };
	});

	it.effect(
		'a one-row edit under a named root sends that row alone, at its root, with no read',
		() =>
			Effect.gen(function* () {
				const g = yield* group(7);
				const before = held(g.frames, 'group');
				const frames = yield* g.commit(cap(row(3), row(3, { title: 'edited' })));
				const edited = { id: O(3), title: 'edited' };
				expect(frames).toEqual([
					{
						t: 'delta',
						view: 'group',
						v: 1,
						ops: [{ op: 'patch', path: ['orders'], id: O(3), set: { title: 'edited' } }]
					}
				]);
				expect(g.asked).toEqual([]);
				// the changed row and bounded framing: no unchanged row, no other root, never the whole `orders` root
				const text = JSON.stringify(frames[0]);
				expect(bytes(frames[0])).toBeLessThanOrEqual(bytes(edited) + 128);
				for (const n of [1, 2, 4, 5, 6, 7]) expect(text).not.toContain(O(n));
				expect(text).not.toContain('Acme');
				const orders = Schema.decodeUnknownSync(Schema.Struct({ orders: Schema.Unknown }))(
					before
				).orders;
				expect(bytes(frames[0])).toBeLessThan(bytes(orders));
			})
	);

	it.effect(
		'a delta moves the retained size by what its ops add and take away, never serializing the whole image',
		() =>
			Effect.gen(function* () {
				const g = yield* group(7);
				const stringify = yield* Effect.acquireRelease(
					Effect.sync(() => vi.spyOn(JSON, 'stringify')),
					(spy) => Effect.sync(() => spy.mockRestore())
				);
				yield* g.commit(cap(row(3), row(3, { title: 'edited' })));
				yield* g.commit(
					cap(null, row(8)),
					cap(row(2), null),
					cap(null, { id: 'c0', name: 'Zeta', blocked: false }, 'customers')
				);
				const serialized = stringify.mock.results.flatMap((result) =>
					result.type === 'return' && typeof result.value === 'string' ? [result.value] : []
				);
				stringify.mockRestore();
				// routing serialized the rows its ops carried or took away, never a row they left alone
				expect(serialized.some((text) => text.includes(O(3)))).toBe(true);
				for (const n of [1, 4, 5, 6, 7])
					expect(serialized.some((text) => text.includes(O(n)))).toBe(false);
				// the size moved op by op equals the same image measured whole, as a fresh registration of the read measures
				// it: the two views then hold one answer, which the cell counts once
				const tracked = yield* g.hub.retained;
				yield* g.hub.register(g.conn, 'measured', { read: g.request });
				yield* TestClock.adjust(0);
				expect(held(g.frames, 'measured')).toEqual(held(g.frames, 'group'));
				expect(yield* g.hub.retained).toBe(tracked);
			})
	);

	it.effect('an insertion into a seven-row root and a delete each send their one op', () =>
		Effect.gen(function* () {
			const g = yield* group(7);
			expect(yield* g.commit(cap(null, row(8)))).toEqual([
				{
					t: 'delta',
					view: 'group',
					v: 1,
					ops: [{ op: 'upsert', path: ['orders'], index: 7, row: { id: O(8), title: 't8' } }]
				}
			]);
			expect(yield* g.commit(cap(row(2), null))).toEqual([
				{ t: 'delta', view: 'group', v: 2, ops: [{ op: 'remove', path: ['orders'], id: O(2) }] }
			]);
			expect(g.asked).toEqual([]);
		})
	);

	it.effect('one lane batch over two roots is one delta: each op at its own root', () =>
		Effect.gen(function* () {
			const g = yield* group(2);
			const frames = yield* g.commit(
				cap(null, row(3)),
				cap(null, { id: 'c0', name: 'Zeta', blocked: false }, 'customers'),
				cap(row(1), null)
			);
			expect(frames.length).toBe(1);
			expect(held(g.frames, 'group')).toEqual(g.fresh());
			expect(g.asked).toEqual([]);
		})
	);

	it.effect(
		'a batch past what one delta may carry is sent as the exact image, whole, with no read',
		() =>
			Effect.gen(function* () {
				const g = yield* group(0);
				const frames = yield* g.commit(
					...Array.from({ length: DELTA.ops + 1 }, (_, i) => cap(null, row(i + 1)))
				);
				expect(frames.map((f) => f.t)).toEqual(['answer']);
				expect(frames[0]).toMatchObject({ view: 'group', value: g.fresh() });
				expect(g.asked).toEqual([]);
			})
	);

	it.effect(
		'the root a commit touches is changed at its path; a model the request never read is skipped',
		() =>
			Effect.gen(function* () {
				const roots = {
					orders: yield* read(cat, 'orders', { all: true }),
					customers: yield* read(cat, 'customers', { all: true })
				};
				const request: ReadIR = {
					kind: 'request',
					roots: Object.entries(roots).map(([root, r]) => ({ root, read: r }))
				};
				const changed = { id: 'c1', name: 'changed' };
				const { hub, connect, asked, frames } = yield* setup((r) =>
					r.kind === 'request'
						? {
								orders: page({ id: 'orders-row', title: 'kept' }),
								customers: page({ id: 'customers-row', name: 'kept' })
							}
						: page(changed)
				);
				const id = yield* connect();
				yield* hub.register(id, 'group', { read: request });
				asked.length = 0;
				frames.length = 0;
				// lines are neither a root nor a layer of this request
				hub.publish([cap(null, { id: 'l1', label: 'a', amount: '1', order: 'o1' }, 'lines')]);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				expect(asked).toEqual([]);
				hub.publish([cap(null, changed, 'customers')]);
				yield* hub.settled;
				yield* TestClock.adjust(0);
				// the customers root alone: its one row read by id, placed in that root
				expect(asked).toEqual([byId('c1')]);
				expect(patches(frames)).toEqual([
					['group', [{ op: 'upsert', path: ['customers'], index: 0, row: changed }]]
				]);
			})
	);
});
