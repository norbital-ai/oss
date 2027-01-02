import * as BunCrypto from '@effect/platform-bun/BunCrypto';
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { memory_audit } from '../../fuselage-cli/src/test/audit.ts';
import { Verdict } from '../src/decl/access/policy.ts';
import type { Authority, EngineActor, RowData } from '../src/engine/contracts.ts';
import { DbError, type Rows, type Sql } from '@norbital-ai/host-api';
import { catalog_of } from '../src/engine/access/pred.ts';
import { approval_hook, ApprovalsLive } from '../src/engine/approvals/approvals.ts';
import { canApprove, canSupersede, rolesOf, type Request } from '../src/engine/approvals/route.ts';
import { decisionsFor, transition } from '../src/engine/approvals/machine.kernel.ts';
import { lockPieces, rowApproval } from '../src/engine/approvals/lock.ts';
import { inboxRequests } from '../src/engine/approvals/inbox.ts';
import { approvalList } from '../src/engine/approvals/list.ts';
import { Checkpoint } from '../src/engine/approvals/snapshot.ts';
import { Audit, audit_shape } from '../src/engine/audit.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { Drivers } from '../src/engine/ports.ts';
import { Activation, Approvals, Guest, Live, Manifest, Wake } from '../src/engine/services.ts';
import { Chain, decideError } from '../src/engine/write/sql.ts';
import { authority, grants, manifest, NOW, TODAY } from './write-fixture.ts';
import { id_of } from '../src/decl/id.ts';

const team = Schema.decodeUnknownSync(id_of('sys_team'));

const actor = (id: string, team: string): Extract<EngineActor, { kind: 'member' }> => ({
	kind: 'member',
	id,
	email: null,
	phone: null,
	external: false,
	teams: [team],
	team_path: [team],
	admin: false,
	party: null
});
const as = (id: string, team: string, admin = false): Authority => ({
	...authority({}, admin),
	actor: actor(id, team)
});
const request: Request = {
	status: 'Pending',
	step: 0,
	requester: 'member:requester',
	user: 'requester',
	requester_active: true,
	route: {
		steps: [
			{ name: 'Manager', teams: [], users: ['manager'], required: 1 },
			{ name: 'Finance', teams: ['finance'], users: [], required: 1 }
		],
		superseded_by: ['leadership']
	}
};

describe('approval flows', () => {
	it('keeps checkpoint storage keys stable while native rollback reads model names', () => {
		const stored = { collection: 'orders', id: 'order', op: 'update', before: 3 };
		const checkpoint = Schema.decodeUnknownSync(Checkpoint)(stored);
		expect(checkpoint).toEqual({ model: 'orders', id: 'order', op: 'update', before: 3 });
		expect(Schema.encodeSync(Checkpoint)(checkpoint)).toEqual(stored);
	});
	it('shows requesters their pending status with only withdraw, without exposing it to strangers', () => {
		const row = {
			id: 'request',
			status: 'Pending',
			model: 'orders',
			record: 'order',
			action: 'update',
			rows: 1,
			requester: 'member:requester',
			user: 'requester',
			requester_active: true,
			step: 0,
			route: request.route,
			at: '2026-10-25T00:00:00.000Z',
			by: 'Requester',
			label: null,
			revision: 1,
			decided: false
		};
		for (const status of ['Pending', 'ChangesRequested']) {
			const rows = [{ ...row, status }];
			expect(inboxRequests(rows, as('requester', 'staff'))).toMatchObject([
				{
					id: 'request',
					mine: true,
					canDecide: false,
					canSupersede: false,
					moves: [{ decision: 'withdraw', reason: 'optional' }]
				}
			]);
			expect(inboxRequests(rows, as('stranger', 'staff'))).toEqual([]);
		}
		expect(inboxRequests([row], as('manager', 'staff'))).toMatchObject([
			{ id: 'request', mine: false, canDecide: true }
		]);
	});
	it.effect(
		'decodes held approval steps and fails on malformed stored metadata, never reading it as free',
		() =>
			Effect.gen(function* () {
				const held = {
					request_id: 'request',
					revision: 1,
					status: request.status,
					step: request.step,
					steps: request.route.steps,
					requester: 'Requester'
				};
				expect(yield* rowApproval(held)).toEqual(held);
				for (const malformed of [
					{ ...held, steps: [] },
					{ ...held, steps: [{ name: 'Manager', teams: [], users: [42], required: 1 }] },
					{ ...held, status: 'Approved' }
				])
					expect(yield* Effect.flip(rowApproval(malformed))).toMatchObject({ code: 'corrupt' });
			})
	);
	it('snapshots literal steps and refuses an empty route', () => {
		const verdict = Verdict.approve({
			steps: [{ name: 'HR', teams: [team('finance')] }],
			superseded_by: [team('sales'), team('sales')]
		});
		expect(Verdict.dataOf(verdict)).toEqual({
			kind: 'approve',
			flow: {
				steps: [{ name: 'HR', teams: ['finance'], users: [], required: 1 }],
				superseded_by: ['sales']
			}
		});
		expect(() => Reflect.apply(Verdict.approve, undefined, [{ steps: [] }])).toThrow();
	});
	it('keeps linked senders and previewing requesters out of review and inbox decisions', () => {
		for (const r of [request, { ...request, requester: 'envoy:sender' }]) {
			for (const auth of [
				as('requester', 'leadership', true),
				{ ...as('manager', 'staff'), preview: { by: 'requester', team: null } }
			]) {
				expect(canApprove(r, auth)).toBe(false);
				expect(canSupersede(r, auth)).toBe(false);
				// the requester's own identity alone withdraws: never a linked sender's member or a previewer
				expect(decisionsFor('Pending', rolesOf(r, auth), true)).toEqual(
					r.requester === 'member:requester' && auth.preview === undefined
						? [{ decision: 'withdraw', reason: 'optional' }]
						: []
				);
			}
		}
		const rows = [
			{
				id: 'request',
				status: 'Pending',
				model: 'orders',
				record: 'order',
				action: 'update',
				rows: 1,
				requester: request.requester,
				user: request.user,
				requester_active: true,
				step: 0,
				route: {
					...request.route,
					steps: [{ name: 'Peers', teams: ['finance'], users: ['requester'], required: 1 }]
				},
				at: '2026-10-25T00:00:00.000Z',
				by: 'Requester',
				label: null,
				revision: 1,
				decided: false
			}
		];
		expect(inboxRequests(rows, as('requester', 'finance', true))).toMatchObject([
			{
				mine: true,
				canDecide: false,
				canSupersede: false,
				moves: [{ decision: 'withdraw', reason: 'optional' }]
			}
		]);
	});
	it('says who may withdraw', () => {
		expect(
			transition(request, 2, 'withdraw', rolesOf(request, as('manager', 'staff')), '', true)
		).toMatchObject({ message: 'Only the requester may withdraw.' });
	});
});

const REQUEST = '00000000-0000-7000-8000-0000000000aa',
	OPEN_ORDER = '00000000-0000-7000-8000-000000000001',
	PRIVATE_ORDER = '00000000-0000-7000-8000-000000000002';
const rows = (...found: Rows['rows'][number][]): Rows => ({ rows: found, affected: 0 });
const update = (id: string) => ({
	collection: 'orders',
	id,
	op: 'update',
	before: 1,
	o: { note: 'old' }
});
type Held = Omit<Request, 'user'> & {
	readonly action?: string;
	readonly verb?: string;
	readonly records?: readonly RowData[];
	readonly log?: readonly RowData[];
};
/** The people of the workspace, each in one team; the boss administers it. */
const TEAMS: Readonly<Record<string, string>> = {
	manager: 'staff',
	treasurer: 'finance',
	boss: 'staff'
};
/** A statement a decision wrote, as the database answers one it took. */
const TAKEN = {
	outcome: null,
	captured: [],
	next_due: null,
	changed_instances: [],
	approval_decided: 1
};
/**
 * A workspace of two teams holding one request over two orders, with what each order's note was and is. `asked` is
 * every statement it was sent.
 */
const workspace = (stored: Held, asked: Sql[] = []) => {
	const answer = (statement: Sql): Rows => {
		asked.push(statement);
		const { text, params } = statement;
		if (text.includes('AS approval_decided')) return rows(TAKEN);
		if (text.startsWith('SELECT u.id, u.email')) {
			const id = String(params[0]);
			return rows({
				id,
				email: null,
				phone: null,
				kind: 'staff',
				active: true,
				admin: id === 'boss',
				team: TEAMS[id] ?? null,
				party: null,
				signup: false,
				revision: 1
			});
		}
		// the schema the orders' history is read by: it keeps no revision of them
		if (text.includes('AS current FROM fus_history_schema'))
			return rows({
				id: '00000000-0000-7000-8000-0000000000f1',
				lineage: '00000000-0000-7000-8000-0000000000f2',
				model: 'orders',
				definition: { fields: {} },
				fields: {},
				current: true
			});
		if (text.includes('FROM sys_team'))
			return rows(
				...['staff', 'finance', 'leadership'].map((id) => ({
					id,
					name: id,
					parent: null,
					policies: [],
					revision: 1
				}))
			);
		const changed = (after: (id: string) => string) =>
			rows(
				...[OPEN_ORDER, PRIVATE_ORDER].map((id) => ({
					request: REQUEST,
					op: 'update',
					model: 'orders',
					id,
					column: 'note',
					before: 'old',
					after: after(id)
				}))
			);
		if (text.includes('h.request = a.id')) return changed((id) => `${id} asked`);
		if (text.includes("jsonb_each(r -> 'o')")) return changed((id) => `${id} now`);
		if (text.includes(' AS at_text FROM fus_approvals'))
			return rows({
				id: REQUEST,
				revision: 4,
				user: 'requester',
				model: 'orders',
				record: OPEN_ORDER,
				action: 'update',
				verb: 'update',
				records: [update(OPEN_ORDER), update(PRIVATE_ORDER)],
				log: [],
				at_text: NOW,
				...stored
			});
		if (text.includes('AS j FROM "orders"'))
			return rows(
				...[OPEN_ORDER, PRIVATE_ORDER].map((id) => ({ j: { id, revision: 3, note: 'new' } }))
			);
		return rows();
	};
	return TenantDb.typed({
		read: (statements) => Effect.sync(() => statements.map(answer)),
		write: (statement) => Effect.sync(() => answer(statement)),
		transaction: ({ statements }) => Effect.sync(() => statements.map(answer))
	});
};
/** The approvals of a workspace, as its pages call them. */
const approvals = (db: TenantDb['Service']) =>
	Effect.map(
		Layer.build(
			ApprovalsLive.pipe(
				Layer.provide(
					Layer.mergeAll(
						Layer.succeed(Manifest, manifest),
						Layer.succeed(TenantDb, db),
						Layer.effect(Audit, audit_shape(memory_audit().port)),
						Layer.mock(Activation, {
							scope: 'w',
							epoch: '1',
							release: 'r1',
							public_url: 'https://workspace.test',
							guest: Option.none()
						}),
						Layer.mock(Live, { publish: () => 0, identityEpoch: () => 0, written: () => 0 }),
						Layer.mock(Guest, {}),
						Layer.mock(Wake, {}),
						Layer.mock(Drivers, { available: false })
					).pipe(Layer.provideMerge(BunCrypto.layer))
				)
			)
		),
		(services) => Context.get(services, Approvals)
	);

describe('a record under approval', () => {
	it.effect('refuses a change by an approver of its step, who may request changes instead', () =>
		Effect.gen(function* () {
			const waiting = { ...request, step: 1 },
				approver = as('other', 'finance');
			expect(decisionsFor('Pending', rolesOf(waiting, approver), true)).toContainEqual({
				decision: 'request_changes',
				reason: 'required'
			});
			// the lock asks of them what it asks of a member of no team: who decides the step opens nothing
			const asked = (teams: readonly string[]) => {
				const statement = new Chain();
				lockPieces(
					manifest,
					catalog_of(manifest),
					statement,
					{ ...actor('other', 'finance'), teams: [...teams] },
					'allp',
					false
				);
				return statement.sql('1');
			};
			expect(asked(['finance'])).toEqual(asked([]));
			const refusal = (told: string) =>
				Effect.map(
					decideError(DbError.make('BA001', `held_by ${REQUEST} ${told}`), new Map()),
					({ outcome }) => outcome
				);
			expect(yield* refusal('Pending Finance\nAda Lim')).toEqual({
				kind: 'refused',
				code: 'locked',
				message:
					'Under approval: nobody may change it until it is decided. Finance or Ada Lim may request changes.',
				values: { approvers: 'Finance\nAda Lim' },
				data: { request_id: REQUEST }
			});
			expect(yield* refusal('ChangesRequested Ada Lim')).toEqual({
				kind: 'refused',
				code: 'locked',
				message: 'Under approval: changes were requested, and only Ada Lim may make them.',
				values: { who: 'Ada Lim' },
				data: { request_id: REQUEST }
			});
		})
	);
	it.effect('starts again at its first step, with no signature kept, when it is resubmitted', () =>
		Effect.gen(function* () {
			const { steps, superseded_by } = request.route;
			const hook = approval_hook(
				manifest,
				workspace({
					...request,
					status: 'ChangesRequested',
					step: 1,
					route: {
						...request.route,
						__fuselagePriorSigners: [{ step: 0, signers: ['manager'] }]
					}
				}),
				() => 0
			);
			// the same flow, whether the policy allows the change now or asks for it once more
			for (const flow of [null, { steps, superseded_by }]) {
				const resubmitted = yield* hook.resubmit({
					request: REQUEST,
					authority: as('requester', 'staff'),
					bindings: { now: NOW, today: TODAY, tz: 'UTC' },
					flow,
					changed: []
				});
				if ('kind' in resubmitted) throw new Error(`not resubmitted: ${resubmitted.kind}`);
				const statement = new Chain();
				resubmitted.pieces(statement, null);
				const { text, params } = statement.sql('1');
				/** What the statement saves in `column` of `table`'s row. */
				const saved = (table: string, column: string) =>
					params[
						Number(new RegExp(`UPDATE ${table} [^;]*?\\b${column} = \\$(\\d+)`).exec(text)?.[1]) - 1
					];
				expect(saved('fus_approvals', 'state')).toBe('Pending');
				expect(saved('fus_approvals', 'step')).toBe(0);
				expect(JSON.parse(String(saved('fus_approvals', 'route')))).toEqual({
					steps,
					superseded_by
				});
				expect(saved('approval_request', 'step')).toBe(0);
				expect(JSON.parse(String(saved('approval_request', 'approver_users')))).toEqual([
					'manager'
				]);
			}
		})
	);
	it.effect('shows someone who is no party to the request only the rows they may read', () =>
		Effect.gen(function* () {
			const list = approvalList(manifest, workspace(request));
			const seen = (id: string) =>
				Effect.map(
					list({}, { ...as(id, 'staff'), models: { orders: grants('orders') } }, (refs) =>
						Effect.succeed(refs.map(([, order]) => order === OPEN_ORDER))
					),
					(requests) => requests.map(({ records }) => records)
				);
			const shown = (id: string) => ({
				model: 'orders',
				id,
				op: 'update',
				changes: [{ field: 'note', before: 'old', after: `${id} now` }]
			});
			expect(yield* seen('stranger')).toEqual([[shown(OPEN_ORDER)]]);
			// who decides it sees all it holds
			expect(yield* seen('manager')).toEqual([[shown(OPEN_ORDER), shown(PRIVATE_ORDER)]]);
		})
	);
});

const logged = (move: string, by: string, at: string, more: RowData = {}) => ({
	move,
	by: `member:${by}`,
	at,
	from: null,
	to: 'Pending',
	step: 0,
	reason: null,
	...more
});
const ASKED = '2026-09-20T10:00:00.000Z',
	SENT_BACK = '2026-09-21T10:00:00.000Z',
	ASKED_AGAIN = '2026-09-22T10:00:00.000Z',
	DECIDED = '2026-09-23T10:00:00.000Z';

describe('a request once it has closed', () => {
	const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
	const many = (count: number, op: string) =>
		Array.from({ length: count }, (_, n) => ({
			collection: 'orders',
			id: id(n + 1),
			op,
			before: op === 'create' ? null : 1,
			...(op === 'create' ? { o: null } : {})
		}));
	const closed = [
		{ name: 'an approved delete', status: 'Approved', verb: 'delete', records: many(3, 'delete') },
		{ name: 'a rejected create', status: 'Rejected', verb: 'create', records: many(1, 'create') },
		{ name: 'a rejected import', status: 'Rejected', verb: 'import', records: many(60, 'create') }
	] as const;
	it.effect.each(closed)(
		'still shows who asked and who decided every row it held: $name',
		({ status, verb, records }) =>
			Effect.gen(function* () {
				const list = approvalList(
					manifest,
					workspace({
						...request,
						status,
						verb,
						action: verb === 'delete' ? 'delete' : 'create',
						records,
						log: [
							logged('request', 'requester', ASKED, { label: 'Two desks' }),
							logged(status === 'Approved' ? 'approve' : 'reject', 'manager', DECIDED)
						]
					})
				);
				/** What `who` sees of it where they may read the first `readable` of its rows, as the tables are now. */
				const seen = (who: string, readable: number) =>
					list(
						{ all: true },
						{ ...as(who, 'staff'), models: { orders: grants('orders') } },
						(refs) => Effect.succeed(refs.map(([, order]) => order <= id(readable)))
					);
				for (const who of ['requester', 'manager']) {
					const [view] = yield* seen(who, 0);
					expect(view).toMatchObject({ action: verb, label: 'Two desks', status });
					expect(view?.records.map((held) => [held.id, held.op])).toEqual(
						records.map((held) => [held.id, held.op])
					);
				}
				// someone who took no part: nothing of a request they read no record of, else the rows they read
				expect(yield* seen('stranger', 0)).toEqual([]);
				expect((yield* seen('stranger', 1)).map((view) => view.records.length)).toEqual([1]);
			})
	);
	it.effect('tells each of them the changes they acted on, never the rows as they are now', () =>
		Effect.gen(function* () {
			const asked: Sql[] = [];
			const list = approvalList(
				manifest,
				workspace(
					{
						...request,
						status: 'Rejected',
						log: [
							logged('request', 'requester', ASKED),
							logged('request_changes', 'treasurer', SENT_BACK),
							logged('resubmit', 'requester', ASKED_AGAIN),
							logged('reject', 'manager', DECIDED)
						]
					},
					asked
				)
			);
			const seen = (who: string) =>
				Effect.gen(function* () {
					asked.length = 0;
					const views = yield* list(
						{ all: true },
						{ ...as(who, 'staff'), models: { orders: grants('orders') } },
						(refs) => Effect.succeed(refs.map(([, order]) => order === OPEN_ORDER))
					);
					return {
						changes: views.flatMap(({ records }) => records.flatMap((held) => held.changes ?? [])),
						// what each read of the changes was asked up to
						until: asked.flatMap(({ text, params }) =>
							text.includes('h.request = a.id') ? [JSON.parse(String(params[0]))] : []
						),
						live: asked.some(({ text }) => text.includes('JOIN "orders"'))
					};
				});
			const recorded = (until: string) => ({
				changes: [OPEN_ORDER, PRIVATE_ORDER].map((order) => ({
					field: 'note',
					before: 'old',
					after: `${order} asked`
				})),
				until: [[{ id: REQUEST, until }]],
				live: false
			});
			expect(yield* seen('requester')).toEqual(recorded(ASKED_AGAIN));
			expect(yield* seen('manager')).toEqual(recorded(ASKED_AGAIN));
			// who sent it back decided on what was first asked, and sees that
			expect(yield* seen('treasurer')).toEqual(recorded(ASKED));
			// no party to it: the rows they read, as they are now
			expect(yield* seen('stranger')).toEqual({
				changes: [{ field: 'note', before: 'old', after: `${OPEN_ORDER} now` }],
				until: [],
				live: true
			});
		})
	);
});

describe('asking for changes', () => {
	const offered = (r: Held) =>
		Effect.gen(function* () {
			const area = yield* approvals(workspace(r));
			const [view] = yield* area.list({}, as('manager', 'staff'), (refs) =>
				Effect.succeed(refs.map(() => true))
			);
			const outcome = yield* area.decide({
				request_id: REQUEST,
				decision: 'request_changes',
				reason: 'Add the quote',
				authority: as('manager', 'staff'),
				now: NOW
			});
			return { offered: view?.moves.map(({ decision }) => decision), outcome };
		}).pipe(Effect.scoped);
	it.effect.each(['member:requester', 'envoy:6591234567', 'api_key:erp'])(
		'is offered where who asked can save the record again: %s',
		(requester) =>
			Effect.gen(function* () {
				expect(yield* offered({ ...request, requester })).toEqual({
					offered: ['approve', 'reject', 'request_changes'],
					outcome: {
						kind: 'decided',
						request_id: REQUEST,
						status: 'ChangesRequested',
						skipped: []
					}
				});
			})
	);
	it.effect.each([
		{ name: 'a run of an automation', requester: 'system:run', requester_active: true },
		{ name: 'a visitor of a public page', requester: 'visitor:guest', requester_active: true },
		{ name: 'a member who has left', requester: 'member:requester', requester_active: false }
	])('is neither offered nor taken where nobody can answer it: $name', ({ name: _, ...of }) =>
		Effect.gen(function* () {
			expect(yield* offered({ ...request, ...of })).toEqual({
				offered: ['approve', 'reject'],
				outcome: {
					kind: 'refused',
					code: 'invalid_input',
					message: 'Whoever asked for this can no longer change it. Approve or reject it instead.'
				}
			});
		})
	);
});

describe('a request sent back to someone who has left', () => {
	it.effect('is decided as it stands, also where its old values cannot be restored', () =>
		Effect.gen(function* () {
			const decided = (who: string, decision: 'approve' | 'reject' | 'request_changes') =>
				Effect.gen(function* () {
					const area = yield* approvals(
						workspace({ ...request, status: 'ChangesRequested', requester_active: false })
					);
					return yield* area.decide({
						request_id: REQUEST,
						decision,
						reason: 'They left last week',
						authority: as(who, TEAMS[who] ?? '', who === 'boss'),
						now: NOW
					});
				}).pipe(Effect.scoped);
			// a rejection puts the old values back or does not happen: it says which record it cannot restore
			expect(yield* decided('manager', 'reject')).toEqual({
				kind: 'refused',
				code: 'invalid_input',
				message: `An approval checkpoint cannot be restored (orders ${OPEN_ORDER}: Revision 1 cannot be rebuilt from this record's history.). The request and its records remain held.`
			});
			// so whoever may decide its step, or the whole request, approves it as it stands
			expect(yield* decided('manager', 'approve')).toMatchObject({
				kind: 'decided',
				status: 'Pending'
			});
			expect(yield* decided('boss', 'approve')).toMatchObject({
				kind: 'decided',
				status: 'Superseded'
			});
			expect(yield* decided('manager', 'request_changes')).toMatchObject({ kind: 'refused' });
		})
	);
});
