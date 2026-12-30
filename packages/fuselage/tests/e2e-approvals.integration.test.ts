// End to end through HTTP and live views: a routed write commits at once and is held by its approval request.
import { expect, layer } from '@effect/vitest';
import { Deferred, Effect, Fiber, Layer, Option, Queue, Schema, Stream } from 'effect';
import { Approvals, Live } from '../src/engine/services.ts';
import type { LiveView } from '../src/engine/services.ts';
import { json, q_reply, route_fixture } from './support/route-fixture.ts';
import type { Json } from '../src/decl/values.ts';
import type { Authority, ActOutcome as Outcome } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import { ActReply, type Frame } from '../src/protocol/schema.ts';
import { patched } from '../src/page/fuselage.ts';
import {
	NativeReadRow,
	TestWorkspace,
	type WorkspaceServices
} from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = {
	sales: { policies: ['sales', 'sales_approval'] },
	finance: { policies: ['finance'] },
	ops: { policies: [] }
};

const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		orders: {
			description: 'An order',
			record_label: 'record.title',
			fields: { title: { kind: 'text' }, note: { kind: 'text', optional: true } }
		}
	},
	relationships: {},
	exposures: {
		orders: {
			queries: { default: { orders: { fields: 'all' } } },
			create: { columns: { orders: ['title', 'note'] } },
			update: { columns: { orders: ['title', 'note'] } },
			// a buyer's order: the model opts into erasure
			erase: { fields: ['title', 'note'] }
		}
	},
	policies: {
		sales: {
			audience: 'member',
			description: 'Sales',
			grants: {
				orders: {
					queries: { default: {} },
					update: { columns: { orders: ['title'] } }
				}
			}
		},
		sales_approval: {
			audience: 'member',
			description: 'Sales approval',
			grants: {
				orders: {
					queries: { default: {} },
					create: { verdict: true },
					update: { columns: { orders: ['title', 'note'] }, verdict: true }
				}
			}
		},
		finance: {
			audience: 'member',
			description: 'Finance',
			grants: { orders: { queries: { default: {} } } }
		}
	},
	integrations: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};
const OrderPage = Schema.Struct({
	orders: Schema.Struct({
		rows: Schema.Array(
			Schema.StructWithRest(
				Schema.Struct({ ...NativeReadRow.schema.fields, title: Schema.String }),
				NativeReadRow.records
			)
		)
	})
});

// one workspace per file; each test writes its own orders
const workspace = Layer.unwrap(
	program(
		`export default { policy: { sales_approval: { grants: { orders: {
	create: { verdict: function* (changes, ctx) { const row = changes.findIndex((change) => change.after.title === 'refuse'); return row >= 0 ? yield* ctx.refuse('This title is refused.', { row, field: 'title' }) : ctx.approve({ steps: [{ name: 'Finance', teams: ['finance'] }] }); } },
	update: { verdict: function* (changes, ctx) { return ctx.approve({ steps: [{ name: 'Finance', teams: ['finance'] }] }); } }
} } } } };`
	).pipe(Effect.map((guest) => TestWorkspace.layer({ manifest, guest })))
);
const setup = Effect.gen(function* () {
	const context = yield* Effect.context<TestWorkspace | WorkspaceServices>();
	const t = yield* TestWorkspace,
		live = yield* Live,
		approvals = yield* Approvals,
		route = yield* route_fixture(context);
	yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
	const rep = t.member(['sales', 'sales_approval']),
		fin = t.member(['finance']);
	yield* t.db.write({
		text: 'UPDATE sys_user SET team=CASE WHEN id=$1 THEN $3 ELSE $4 END WHERE id IN ($1,$2)',
		params: [rep.id, fin.id, 'sales', 'finance']
	});
	const authorities = new Authorities(manifest, 'e2e');
	const salesAuthority = yield* authorities.member(t.db, 'bootstrap', rep.id),
		financeAuthority = yield* authorities.member(t.db, 'bootstrap', fin.id);
	if (salesAuthority === null || financeAuthority === null)
		throw new Error('Missing test affiliation');
	const sales = () => salesAuthority,
		finance = () => financeAuthority;
	const held = (id: string) =>
		t.db
			.read([{ text: 'SELECT title, note FROM orders WHERE id::text = $1', params: [id] }])
			.pipe(Effect.map(([result]) => result?.rows[0]));
	const target = (id: string) =>
		t.db.value(Schema.String, {
			text: 'SELECT record FROM approval_request WHERE id=$1',
			params: [id]
		});
	const current = (id: string) =>
		t.db.value(Schema.Struct({ id: Schema.String, revision: Schema.Int }), {
			text: "SELECT jsonb_build_object('id',id,'revision',revision) FROM orders WHERE id=$1::uuid",
			params: [id]
		});
	const decide = (request_id: string, decision: 'approve' | 'reject' | 'request_changes') =>
		approvals.decide({
			request_id,
			decision,
			...(decision === 'approve' ? {} : { reason: 'Please revise.' }),
			authority: finance(),
			now: t.clock.now()
		});
	const post = (who: () => Authority, callable: string, input: Json) =>
		Effect.gen(function* () {
			const response = yield* route.handle(
				who(),
				new Request('http://cell/__fuselage/act', {
					method: 'POST',
					headers: { 'Idempotency-Key': crypto.randomUUID() },
					body: JSON.stringify({
						...(['orders.create', 'orders.update', 'orders.erase'].includes(callable)
							? { acts: { [callable]: input } }
							: { callable, input }),
						issued_at: t.clock.now()
					})
				})
			);
			return {
				status: response.status,
				reply: yield* Schema.decodeUnknownEffect(ActReply)(yield* json(response))
			};
		});
	const flushes: (() => Effect.Effect<void>)[] = [];
	const settled = Effect.gen(function* () {
		yield* live.settled;
		for (const flush of flushes) yield* flush();
	});
	const connect = (authority: Authority, view: string, read: LiveView) =>
		Effect.gen(function* () {
			const frames: Frame[] = [],
				received = yield* Queue.unbounded<Frame>(),
				hello = yield* Deferred.make<string>();
			const fiber = yield* live.connect(authority).pipe(
				Stream.runForEach((frame) =>
					Effect.gen(function* () {
						frames.push(frame);
						yield* Queue.offer(received, frame);
						if (frame.t === 'hello') yield* Deferred.succeed(hello, frame.conn);
					})
				),
				Effect.forkScoped
			);
			const conn = yield* Deferred.await(hello);
			yield* live.register(conn, view, read);
			while (!frames.some((frame) => frame.t === 'answer' && frame.view === view))
				yield* Queue.take(received);
			const flush = () =>
				Effect.gen(function* () {
					const v = yield* live.v;
					while (!frames.some((frame) => 'v' in frame && frame.v >= v)) yield* Queue.take(received);
				});
			flushes.push(flush);
			return { frames, fiber };
		});
	const inboxView = (authority: Authority) =>
		Effect.gen(function* () {
			if (authority.actor.kind !== 'member') throw new Error('Expected a member.');
			const { frames, fiber } = yield* connect(authority, 'inbox', {
				read: {
					kind: 'inbox',
					model: 'sys_notification',
					member: authority.actor.id,
					requests: true
				}
			});
			return {
				fiber,
				// the inbox as its client holds it: the last answer, with each delta after it applied
				value: () =>
					frames.reduce<Json | undefined>(
						(image, frame) =>
							frame.t === 'answer' && frame.view === 'inbox'
								? frame.value
								: frame.t === 'delta' && frame.view === 'inbox'
									? patched(image, frame.ops, 'page')
									: image,
						undefined
					)
			};
		});
	return {
		t,
		live,
		approvals,
		route,
		sales,
		finance,
		held,
		target,
		current,
		decide,
		post,
		settled,
		connect,
		inboxView
	};
});
const request = (outcome: Outcome) => {
	if (outcome.kind !== 'pending_approval') throw new Error(JSON.stringify(outcome));
	return outcome.request_id;
};
const ok = (outcome: Outcome) => {
	if (outcome.kind !== 'committed') throw new Error(JSON.stringify(outcome));
	return outcome;
};
const created = (outcome: Outcome) => {
	if (outcome.kind !== 'committed' || outcome.records[0] === undefined)
		throw new Error('Expected a stored order.');
	return outcome.records[0].id;
};

layer(workspace, { excludeTestServices: true })('an approval flow in the policy grant', (it) => {
	// first: the finance inbox holds no other test's request yet
	it.effect('a rejection closes its request in both inboxes; an erase purges its request', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, approvals, sales, finance, held, target, current, post, settled, inboxView } =
					yield* setup;
				const adminAuthority = (yield* t.as(t.admin)).authority;
				const admin = () => adminAuthority;
				const id = created(
					(yield* post(admin, 'orders.create', [{ title: 'Erase fixture' }])).reply.outcome
				);
				const own = yield* inboxView(sales()),
					reviewer = yield* inboxView(finance());
				try {
					const rejected = request(
						(yield* post(sales, 'orders.create', [{ title: 'reject' }])).reply.outcome
					);
					const rejectedId = yield* target(rejected);
					// the inbox lists newest first; a later request needs a later instant
					t.clock.advance('1s');
					const erased = request(
						(yield* post(sales, 'orders.update', [
							{ target: yield* current(id), set: { note: 'Prospective' } }
						])).reply.outcome
					);
					yield* settled;
					expect(reviewer.value()).toMatchObject({ requests: [{ revision: 1 }, { revision: 1 }] });
					expect(
						(yield* post(finance, 'approvals.decide', {
							request_id: rejected,
							revision: 1,
							decision: 'reject',
							reason: 'Not accepted.'
						})).status
					).toBe(200);
					yield* settled;
					// the decided request stays listed for whoever decided it, closed
					expect(reviewer.value()).toMatchObject({
						requests: [
							{ id: erased, status: 'Pending' },
							{ id: rejected, status: 'Rejected', moves: [] }
						]
					});
					expect(yield* held(rejectedId)).toBeUndefined();
					expect(yield* post(sales, 'orders.erase', { target: yield* current(id) })).toMatchObject({
						status: 403,
						reply: { outcome: { kind: 'refused', code: 'forbidden' } }
					});
					expect(yield* post(admin, 'orders.erase', { target: yield* current(id) })).toMatchObject({
						status: 200
					});
					yield* settled;
					// the erase purges its request; the rejected one remains, and its requester was told why
					expect(own.value()).toMatchObject({
						rows: [{ title: expect.stringMatching(/^Rejected/), body: 'Not accepted.' }],
						unread: 1,
						requests: [{ id: rejected, status: 'Rejected' }]
					});
					// the reviewer's alert of the rejected request stays; the erased record's went with it
					expect(reviewer.value()).toMatchObject({
						rows: [{ title: expect.stringMatching(/^Approval needed/) }],
						requests: [{ id: rejected, status: 'Rejected' }]
					});
					expect(yield* held(id)).toBeUndefined();
					expect(
						Option.getOrNull(
							yield* approvals.view(erased, sales(), (refs) =>
								Effect.succeed(refs.map(() => false))
							)
						)
					).toBeNull();
				} finally {
					for (const view of [own, reviewer]) yield* Fiber.interrupt(view.fiber);
				}
			})
		)
	);

	// an anonymised record stays, so no link to it reaches its request's notices: they go by the request's own keys
	it.effect(
		'an anonymise purges the request holding its record and every notice of that request',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, sales, held, current, post, settled } = yield* setup;
					const adminAuthority = (yield* t.as(t.admin)).authority;
					const admin = () => adminAuthority;
					const id = created(
						(yield* post(admin, 'orders.create', [{ title: 'Anonymise fixture' }])).reply.outcome
					);
					const pending = request(
						(yield* post(sales, 'orders.update', [
							{ target: yield* current(id), set: { note: 'Prospective' } }
						])).reply.outcome
					);
					yield* settled;
					const notices = t.db.value(Schema.Number, {
						text: `SELECT count(*)::int FROM sys_notification
						WHERE starts_with(once, 'approval-needed:' || $1 || ':') OR starts_with(once, 'approval:' || $1 || ':')`,
						params: [pending]
					});
					expect(yield* notices).toBeGreaterThan(0);
					expect(
						yield* post(admin, 'orders.erase', {
							target: yield* current(id),
							set: { title: 'Erased' }
						})
					).toMatchObject({
						status: 200
					});
					yield* settled;
					expect(yield* held(id)).toMatchObject({ title: 'Erased' });
					expect(yield* notices).toBe(0);
				})
			)
	);

	it.effect('records a pure approval callback refusal even when no write callback runs', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, sales, post } = yield* setup;
				const outcomes = t.db.value(Schema.Number, {
					text: 'SELECT count(*)::int FROM fus_idem_outcome',
					params: []
				});
				const before = yield* outcomes;
				expect(
					(yield* post(sales, 'orders.create', [{ title: 'refuse' }])).reply.outcome
				).toMatchObject({ kind: 'refused', code: 'refused', message: 'This title is refused.' });
				expect(yield* outcomes).toBe(before + 1);
			})
		)
	);

	it.effect(
		'an approvals read lists the request to its approver, live; kit reads keep `$approval` as the wire carries it',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, sales, finance, target, post, route, connect, decide, settled } = yield* setup;
					const request_id = request(
						(yield* post(sales, 'orders.create', [{ title: 'listed' }])).reply.outcome
					);
					const id = yield* target(request_id);
					const Listed = Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String }));
					const listed = (filter: Json) =>
						q_reply(route, finance(), { reads: [{ m: 'approvals', a: [filter] }] }).pipe(
							Effect.map(({ answers }) =>
								Schema.decodeUnknownSync(Listed)(answers[0]).map((view) => view.id)
							)
						);
					expect(yield* listed({})).toContain(request_id);
					expect(yield* listed({ model: 'orders', records: [id], all: true })).toEqual([
						request_id
					]);
					// an unknown filter is refused, never read as no filter
					expect(yield* Effect.flip(listed({ record: id }))).toMatchObject({ code: 'invalid' });
					// the same read on a page follows the request's moves
					const viewed = yield* connect(finance(), 'requests', {
						read: {
							kind: 'approvals',
							model: 'fus_approvals',
							filter: { records: [id], all: true }
						}
					});
					const statuses = () =>
						viewed.frames.flatMap((frame) =>
							frame.t === 'answer' && frame.view === 'requests'
								? Schema.decodeUnknownSync(Listed)(frame.value).map(({ status }) => status)
								: []
						);
					expect(statuses()).toEqual(['Pending']);
					yield* decide(request_id, 'request_changes');
					yield* settled;
					expect(statuses()).toEqual(['Pending', 'ChangesRequested']);
					yield* Fiber.interrupt(viewed.fiber);
					const $approval = {
						request_id,
						revision: 2,
						status: 'ChangesRequested',
						step: 0,
						steps: [{ name: 'Finance', teams: ['finance'], users: [], required: 1 }],
						requester: expect.any(String)
					};
					const reader = yield* t.as(t.member(['finance']));
					const listedRows = (answer: typeof OrderPage.Type) =>
						answer.orders.rows.filter((row) => row.title === 'listed');
					expect(
						(yield* reader.query.orders({ name: 'default' })).rows.filter(
							(row) => 'title' in row && row.title === 'listed'
						)
					).toEqual([expect.objectContaining({ title: 'listed', $approval })]);
					// the same layer map built at runtime: checked host-side, answered as JSON rows
					const dynamic = { orders: { fields: ['title'] } };
					expect(
						yield* reader
							.wire_query(dynamic)
							.pipe(Effect.flatMap(Schema.decodeUnknownEffect(OrderPage)), Effect.map(listedRows))
					).toEqual([{ id: expect.any(String), title: 'listed', $approval }]);
				})
			)
	);

	it.effect(
		'history.preview lists the change; history.restore commits it as a restored revision',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, held, current, post } = yield* setup;
					const adminAuthority = (yield* t.as(t.admin)).authority;
					const admin = () => adminAuthority;
					const id = created(
						(yield* post(admin, 'orders.create', [{ title: 'desk', note: 'a' }])).reply.outcome
					);
					ok(
						(yield* post(admin, 'orders.update', [
							{ target: yield* current(id), set: { note: 'b' } }
						])).reply.outcome
					);
					const target = { model: 'orders', record: id, revision: 1 };
					expect((yield* post(admin, 'history.preview', target)).reply.outcome).toMatchObject({
						kind: 'committed',
						output: {
							live: 2,
							changes: [{ field: 'note', current: 'b', restored: 'a', approval: false }],
							skipped: []
						}
					});
					ok((yield* post(admin, 'history.restore', target)).reply.outcome);
					expect(yield* held(id)).toEqual({ title: 'desk', note: 'a' });
					expect(
						yield* t.db.value(Schema.Number, {
							text: "SELECT restored_from FROM fus_history WHERE record = $1::uuid AND cause = 'restored'",
							params: [id]
						})
					).toBe(1);
				})
			)
	);
});
