// A read's row permissions end to end: asked with the read over `/q` and `/live`, judged under the caller, after the rows.
import { expect, layer } from '@effect/vitest';
import { Deferred, Effect, Queue, Schema, Stream } from 'effect';
import { Live } from '../src/engine/services.ts';
import type { Json } from '../src/decl/values.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import type { Frame } from '../src/protocol/schema.ts';
import { TestWorkspace, type WorkspaceServices } from '../../fuselage-cli/src/test/index.ts';
import { json, q_reply, route_fixture } from './support/route-fixture.ts';

const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		orders: {
			description: 'An order',
			record_label: 'record.title',
			fields: { title: { kind: 'text' }, note: { kind: 'text', optional: true } }
		},
		lines: {
			description: 'An order line',
			record_label: 'record.label',
			fields: { label: { kind: 'text' } }
		}
	},
	relationships: { 'lines.order': { to: 'orders', inverse: 'lines', owned: true } },
	exposures: {
		orders: {
			queries: { default: { orders: { fields: 'all' }, 'orders.lines': { fields: 'all' } } },
			create: { columns: { orders: ['title'], 'orders.lines': ['label'] } },
			update: { columns: { orders: ['title', 'note'], 'orders.lines': ['label'] } },
			delete: {}
		},
		lines: { queries: { default: { lines: { fields: 'all' } } } }
	},
	policies: {
		clerk: {
			audience: 'member',
			description: 'Notes orders and labels their lines',
			grants: {
				orders: {
					queries: { default: {} },
					update: { columns: { orders: ['note'], 'orders.lines': ['label'] } }
				},
				lines: { queries: { default: {} } }
			}
		}
	},
	integrations: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};

const Written = Schema.Struct({
	records: Schema.Array(
		Schema.Struct({ model: Schema.String, id: Schema.String, revision: Schema.Number })
	)
});
const setup = Effect.gen(function* () {
	const t = yield* TestWorkspace,
		route = yield* route_fixture(yield* Effect.context<TestWorkspace | WorkspaceServices>());
	const admin = yield* t.as(t.admin),
		clerk = yield* t.as(t.member(['clerk']));
	const write = (input: Readonly<Record<string, Json>>) =>
		Effect.flatMap(admin.wire_act(input), Schema.decodeUnknownEffect(Written));
	const made = yield* write({ 'orders.create': [{ title: 'Desk', lines: [{ label: 'Oak' }] }] });
	const of = (model: string) => {
		const record = made.records.find((row) => row.model === model);
		if (record === undefined) throw new Error(`No ${model} was made.`);
		return record;
	};
	return { route, write, clerk: clerk.authority, order: of('orders'), line: of('lines') };
});

layer(TestWorkspace.layer({ manifest }), { excludeTestServices: true })(
	"a read's row permissions",
	(it) => {
		it.effect(
			'/q answers each read that asks with its rows’ permissions, a child’s through its parent',
			() =>
				Effect.gen(function* () {
					const { route, clerk, order, line } = yield* setup;
					const own = { where: { id: { eq: order.id } } },
						lines = { where: { id: { eq: line.id } } };
					const parent = { model: 'orders', id: order.id, relation: 'lines' };
					const reply = yield* q_reply(route, clerk, {
						reads: [
							{ m: 'view', a: [{ orders: own }], permissions: true },
							{ m: 'view', a: [{ lines }], permissions: { parent } },
							{ m: 'view', a: [{ lines }], permissions: true },
							{ m: 'view', a: [{ orders: own }] }
						]
					});
					expect(reply.answers).toHaveLength(4);
					expect(reply.permissions?.[0]).toMatchObject({
						orders: {
							[order.id]: {
								model: 'orders',
								id: order.id,
								revision: order.revision,
								fields: {
									note: { writable: true },
									title: { writable: false, reasons: ['no_grant'] }
								},
								update: { allowed: true },
								delete: { allowed: false }
							}
						}
					});
					// the line is edited through its order alone: the clerk holds no grant on lines themselves
					expect(reply.permissions?.[1]?.['lines']?.[line.id]?.fields['label']?.writable).toBe(
						true
					);
					expect(reply.permissions?.[2]?.['lines']?.[line.id]?.update.allowed).toBe(false);
					expect(reply.permissions?.[3]).toBeNull();
					// no read asked: the answer is as it always was
					expect(
						yield* q_reply(route, clerk, { reads: [{ m: 'view', a: [{ orders: own }] }] })
					).not.toHaveProperty('permissions');
				})
		);

		it.effect(
			'a live view sends its rows, then their permissions; a parent’s change judges its children again',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { route, write, clerk, order, line } = yield* setup;
						const live = yield* Live;
						const frames = yield* Queue.unbounded<Frame>(),
							hello = yield* Deferred.make<string>();
						yield* live.connect(clerk).pipe(
							Stream.runForEach((frame) =>
								frame.t === 'hello'
									? Deferred.succeed(hello, frame.conn)
									: Queue.offer(frames, frame)
							),
							Effect.forkScoped
						);
						const register = (view: string, read: object) =>
							Effect.flatMap(Deferred.await(hello), (conn) =>
								Effect.flatMap(
									route.handle(
										clerk,
										new Request('http://cell/__fuselage/live', {
											method: 'POST',
											headers: { 'content-type': 'application/json' },
											body: JSON.stringify({ conn, add: [{ view, read }] })
										})
									),
									json
								)
							);
						/** The frames up to the next of `view`'s permissions. */
						const judged = (view: string) =>
							Effect.gen(function* () {
								const seen: Frame[] = [];
								for (;;) {
									const frame = yield* Queue.take(frames);
									seen.push(frame);
									if (frame.t === 'permissions' && frame.view === view)
										return { seen, rows: frame.rows };
								}
							});
						expect(
							yield* register('lines', {
								m: 'view',
								a: [{ lines: { where: { id: { eq: line.id } } } }],
								permissions: { parent: { model: 'orders', id: order.id, relation: 'lines' } }
							})
						).toEqual({ errors: [] });
						const first = yield* judged('lines');
						expect(first.seen.map(({ t }) => t).filter((t) => t !== 'v')).toEqual([
							'answer',
							'permissions'
						]);
						expect(first.rows['lines']?.[line.id]?.fields['label']?.writable).toBe(true);
						// the order changes, the line does not: no row moves, and the line is judged again under its order
						yield* write({
							'orders.update': [
								{ target: { id: order.id, revision: order.revision }, set: { note: 'Urgent' } }
							]
						});
						const again = yield* judged('lines');
						expect(again.seen.map(({ t }) => t).filter((t) => t !== 'v')).toEqual(['permissions']);
						expect(Object.keys(again.rows['lines'] ?? {})).toEqual([line.id]);
					})
				)
		);
	}
);
