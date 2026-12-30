// One act may write under several roots of its model: the lines of two orders, an order and another order's lines, an
// import that changes one order and prunes another. Its request holds every root it writes or writes rows under, as it
// holds one: each reads as pending, is listed in `$records`, is the approvers' to read, changes only through the
// request, is asked again on approval and goes back on rejection. A root it names and leaves as it is stays free.
import { randomUUID } from 'node:crypto';
import { expect, layer } from '@effect/vitest';
import { Effect, Layer, Schema } from 'effect';
import type { Json } from '../src/decl/values.ts';
import type { Authority } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import { Approvals, Callables } from '../src/engine/services.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { manifest as base } from './write-fixture.ts';
import { one_act } from './support/act-one.ts';

const required = <A>(value: A | undefined | null): A => {
	if (value === undefined || value === null) throw new Error('Missing approval fixture value.');
	return value;
};
const orders = required(base.models['orders']),
	exposed = required(base.exposures['orders']);
const manifest: EngineManifest = {
	...base,
	models: {
		...base.models,
		orders: { ...orders, key: ['title'], unique: [{ fields: ['title'], import_key: true }] }
	},
	exposures: {
		...base.exposures,
		orders: { ...exposed, update: { ...required(exposed.update), transform: true } }
	},
	policies: {
		clerk: {
			audience: 'member',
			description: 'Changes orders, each change held for a manager',
			grants: {
				orders: {
					queries: { default: {} },
					create: { verdict: true },
					update: { verdict: true },
					delete: { verdict: true }
				}
			}
		},
		manager: {
			audience: 'member',
			description: 'Decides a clerk’s change, and changes orders',
			grants: {
				orders: { queries: { default: {} }, update: {} },
				approval_request: { queries: { default: {} } }
			}
		},
		// reads no order of its own: the orders a request holds are its approvers' to read through it
		auditor: {
			audience: 'member',
			description: 'Decides beside the manager',
			grants: { approval_request: { queries: { default: {} } } }
		},
		editor: {
			audience: 'member',
			description: 'Changes orders and their lines, decides nothing',
			grants: {
				orders: { queries: { default: {} }, update: {}, delete: {} },
				lines: { queries: { default: {} }, update: {} }
			}
		}
	}
};
const approve = `{ verdict: function* (_changes, ctx) { return ctx.approve({ steps: [{ name: 'Review', teams: ['managers', 'auditors'] }] }); } }`;
// approved, an order's change leaves a tag of its title
const source = `export default {
	model: { orders: { bodies: { update: function* (changes) {
		return { sets: changes.map(({ set }) => set), on_approved: { tags: { create: changes.map(({ after }) => ({ name: after.title })) } } };
	} } } },
	policy: { clerk: { grants: { orders: { create: ${approve}, update: ${approve}, delete: ${approve} } } } }
};`;
const workspace = Layer.unwrap(
	program(source).pipe(
		Effect.map((guest) => TestWorkspace.layer({ manifest, guest, now: '2026-12-24T08:00:00.000Z' }))
	)
);

const Orders = Schema.Struct({
	orders: Schema.Struct({
		rows: Schema.Array(
			Schema.Struct({
				id: Schema.String,
				$approval: Schema.optionalKey(Schema.Struct({ request_id: Schema.String }))
			})
		)
	})
});
const Requests = Schema.Struct({
	approval_request: Schema.Struct({
		rows: Schema.Array(Schema.Struct({ $records: Schema.Array(Schema.String) }))
	})
});
type Order = {
	readonly id: string;
	readonly title: string;
	readonly first: string;
	readonly second: string;
};

const fixture = Effect.gen(function* () {
	const t = yield* TestWorkspace,
		writes = yield* Callables,
		approvals = yield* Approvals;
	const clerk = (yield* t.as(t.member(['clerk'], { teams: ['clerks'] }))).authority,
		editor = (yield* t.as(t.member(['editor'], { teams: ['editors'] }))).authority,
		admin = yield* t.as(t.admin),
		managing = t.member(['manager'], { teams: ['managers'] }),
		manager = (yield* t.as(managing)).authority,
		auditor = t.member(['auditor'], { teams: ['auditors'] });
	yield* t.as(auditor);
	const act = (
		model: 'orders' | 'lines',
		verb: 'create' | 'update' | 'delete' | 'import',
		input: Json,
		authority: Authority
	) => {
		const key = randomUUID(),
			now = t.clock.now();
		return writes
			.acts(
				one_act({
					model,
					verb,
					input,
					authority,
					key,
					issuedAt: now,
					invocationId: key,
					bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
				})
			)
			.pipe(Effect.map((answer) => answer.outcome));
	};
	const read = (caller: typeof admin, ids: readonly string[]) =>
		caller.wire_query({ orders: { where: { id: { in: ids } }, fields: ['title'] } }).pipe(
			Effect.flatMap(Schema.decodeUnknownEffect(Orders)),
			Effect.map((answer) => answer.orders.rows)
		);
	return {
		act,
		manager,
		/** An order with two lines, as an administrator makes it: nothing held. */
		order: (title: string) =>
			Effect.gen(function* () {
				const made = yield* act(
					'orders',
					'create',
					[
						{
							title,
							lines: [
								{ label: '1', amount: '10.00' },
								{ label: '2', amount: '20.00' }
							]
						}
					],
					admin.authority
				);
				if (made.kind !== 'committed') throw new Error(JSON.stringify(made));
				const id = required(made.records.find((row) => row.model === 'orders')).id;
				const lines = yield* t.db.rows(Schema.Struct({ id: Schema.String }), {
					text: 'SELECT id::text AS id FROM lines WHERE "order" = $1::uuid ORDER BY label',
					params: [id]
				});
				return {
					id,
					title,
					first: required(lines[0]).id,
					second: required(lines[1]).id
				} satisfies Order;
			}),
		/** The clerk's act, held: its request. */
		held: (verb: 'update' | 'import', input: Json) =>
			Effect.map(act('orders', verb, input, clerk), (outcome) => {
				if (outcome.kind !== 'pending_approval') throw new Error(JSON.stringify(outcome));
				return outcome.request_id;
			}),
		/** The orders as stored, their lines and roll-up with them. */
		stored: (ids: readonly string[]) =>
			t.db.value(Schema.Json, {
				text: `SELECT coalesce(jsonb_agg(jsonb_build_object('title', o.title, 'note', o.note, 'total', o.total::text, 'lines',
					(SELECT coalesce(jsonb_agg(jsonb_build_object('label', l.label, 'amount', l.amount::text) ORDER BY l.label), '[]'::jsonb)
						FROM lines l WHERE l."order" = o.id)) ORDER BY o.title), '[]'::jsonb)
					FROM orders o WHERE o.id::text IN (SELECT jsonb_array_elements_text($1::jsonb))`,
				params: [JSON.stringify(ids)]
			}),
		/** The request each order reads as waiting on (`$approval`), to anyone who reads it. */
		pending: (ids: readonly string[]) =>
			Effect.map(read(admin, ids), (rows) =>
				ids.map((id) => rows.find((row) => row.id === id)?.$approval?.request_id ?? null)
			),
		/** The orders the auditor reads, as a sign-in resolves them now: those the open requests they decide hold. */
		reviewed: (ids: readonly string[]) =>
			new Authorities(manifest, 'test').member(t.db, 'bootstrap', auditor.id).pipe(
				Effect.map(required),
				Effect.flatMap(t.as),
				Effect.flatMap((caller) => read(caller, ids)),
				Effect.map((rows) => rows.map((row) => row.id).toSorted())
			),
		/** The request's own `$records`. */
		listed: (request: string) =>
			admin
				.wire_query({ approval_request: { where: { id: { eq: request } }, fields: ['record'] } })
				.pipe(
					Effect.flatMap(Schema.decodeUnknownEffect(Requests)),
					Effect.map((answer) => required(answer.approval_request.rows[0]).$records.toSorted())
				),
		/** What the approver was told is waiting. */
		alert: (request: string) =>
			t.db.value(Schema.String, {
				text: `SELECT title FROM sys_notification WHERE member = $1 AND once LIKE 'approval-needed:' || $2 || ':%'`,
				params: [managing.id, request]
			}),
		/** Someone with every right to it tries the order, a new line of it, a line the act left alone, and its removal. */
		tries: (o: Order) =>
			Effect.forEach(
				[
					act('orders', 'update', [{ target: o.id, set: { note: 'edited' } }], editor),
					act(
						'orders',
						'update',
						[{ target: o.id, set: { lines: { create: [{ label: '3', amount: '1.00' }] } } }],
						editor
					),
					act('lines', 'update', [{ target: o.second, set: { amount: '21.00' } }], editor),
					act('orders', 'delete', [{ target: o.id }], editor)
				],
				Effect.map((outcome) => (outcome.kind === 'refused' ? outcome.code : outcome.kind))
			),
		decide: (request_id: string, decision: 'approve' | 'reject') =>
			approvals.decide({
				request_id,
				decision,
				reason: 'Decided',
				authority: manager,
				now: t.clock.now()
			}),
		/** The tags an approved change left, of these titles. */
		tags: (titles: readonly string[]) =>
			t.db.value(Schema.Array(Schema.String), {
				text: `SELECT coalesce(jsonb_agg(name ORDER BY name), '[]'::jsonb) FROM tags WHERE name IN (SELECT jsonb_array_elements_text($1::jsonb))`,
				params: [JSON.stringify(titles)]
			})
	};
});

const price = (o: Order): Json => ({
	lines: { update: [{ target: o.first, set: { amount: '11.00' } }] }
});
const note: Json = { note: 'proposed' };
/** What one update asks of each of its orders, in turn: every one is written, or written under. */
const SHAPES: {
	readonly [name: string]: readonly [orders: number, set: (o: Order, at: number) => Json];
} = {
	"one order's lines": [1, price],
	"two orders' lines": [2, price],
	'two orders themselves': [2, () => note],
	"an order, and another order's lines": [2, (o, at) => (at === 0 ? note : price(o))],
	"an order's lines, and another order": [2, (o, at) => (at === 0 ? price(o) : note)],
	"three orders' lines": [3, price],
	'lines removed from two orders': [2, (o) => ({ lines: { delete: [o.first] } })],
	'lines added to two orders': [2, () => ({ lines: { create: [{ label: '0', amount: '5.00' }] } })]
};

layer(workspace)('a request holds every root its act writes under', (it) => {
	for (const [name, [count, set]] of Object.entries(SHAPES))
		it.effect(
			`${name}: each order is pending, listed, readable to the approver, locked, and decided with the rest`,
			() =>
				Effect.gen(function* () {
					const f = yield* fixture;
					for (const decision of ['reject', 'approve'] as const) {
						const made = yield* Effect.forEach(
							Array.from({ length: count }, (_, at) => `${name} / ${decision} / ${at}`),
							f.order
						);
						const ids = made.map((o) => o.id),
							titles = made.map((o) => o.title);
						const before = yield* f.stored(ids);
						const request = yield* f.held(
							'update',
							made.map((o, at) => ({ target: o.id, set: set(o, at) }))
						);
						const proposed = yield* f.stored(ids);
						expect(yield* f.pending(ids)).toEqual(ids.map(() => request));
						expect(yield* f.listed(request)).toEqual(ids.toSorted());
						expect(yield* f.reviewed(ids)).toEqual(ids.toSorted());
						expect(yield* f.alert(request)).toBe(
							count === 1
								? `Approval needed · ${titles[0]}`
								: `Approval needed · Update · ${count} Orders`
						);
						for (const o of made)
							expect(yield* f.tries(o)).toEqual(['locked', 'locked', 'locked', 'locked']);
						if (decision === 'reject') {
							// an approver's own edit of any of them joins the request, and goes back with it
							const edit = [{ target: required(ids.at(-1)), set: { note: 'reviewed' } }];
							expect(yield* f.act('orders', 'update', edit, f.manager)).toMatchObject({
								kind: 'committed'
							});
						}
						expect(yield* f.decide(request, decision)).toMatchObject({
							kind: 'decided',
							skipped: []
						});
						expect(yield* f.pending(ids)).toEqual(ids.map(() => null));
						expect(yield* f.stored(ids)).toEqual(decision === 'reject' ? before : proposed);
						// approved, the callback is asked again for every order
						expect(yield* f.tags(titles)).toEqual(decision === 'reject' ? [] : titles.toSorted());
					}
				})
		);

	it.effect('an order the act names and changes nothing under stays free', () =>
		Effect.gen(function* () {
			const f = yield* fixture;
			const same = yield* f.order('named, left as it is'),
				changed = yield* f.order('named, a line changed');
			const request = yield* f.held('update', [
				{ target: same.id, set: {} },
				{ target: changed.id, set: price(changed) }
			]);
			expect(yield* f.pending([same.id, changed.id])).toEqual([null, request]);
			expect(yield* f.listed(request)).toEqual([changed.id]);
			expect(yield* f.tries(changed)).toEqual(['locked', 'locked', 'locked', 'locked']);
			expect(yield* f.tries(same)).toEqual(['committed', 'committed', 'committed', 'committed']);
		})
	);

	it.effect(
		'an import holds every order it changes, adds a line to or prunes, and none it leaves as it is',
		() =>
			Effect.gen(function* () {
				const f = yield* fixture;
				for (const decision of ['reject', 'approve'] as const) {
					const changed = yield* f.order(`imported changed / ${decision}`),
						lined = yield* f.order(`imported with a line / ${decision}`),
						same = yield* f.order(`imported as it is / ${decision}`),
						pruned = yield* f.order(`pruned / ${decision}`);
					const ids = [changed.id, lined.id, same.id, pruned.id];
					const before = yield* f.stored(ids);
					const request = yield* f.held('import', {
						rows: [
							{ title: changed.title, note: 'imported' },
							{ title: lined.title, lines: [{ label: '0', amount: '5.00' }] },
							{ title: same.title }
						],
						on_conflict: 'update',
						prune: { id: { in: ids } }
					});
					const proposed = yield* f.stored(ids);
					// the pruned order is gone while the request waits, as a line an update removes is
					expect(yield* f.pending(ids)).toEqual([request, request, null, null]);
					expect(yield* f.listed(request)).toEqual([changed.id, lined.id, pruned.id].toSorted());
					for (const o of [changed, lined])
						expect(yield* f.tries(o)).toEqual(['locked', 'locked', 'locked', 'locked']);
					expect(yield* f.decide(request, decision)).toMatchObject({
						kind: 'decided',
						skipped: []
					});
					expect(yield* f.stored(ids)).toEqual(decision === 'reject' ? before : proposed);
				}
			})
	);
});
