import { actor_id, actor_ref } from '../access/actor.ts';
// Approval requests, the provisional-commit model: a routed create or update is committed at once and held by
// its request; a routed delete commits only its request, holding its rows at their current revisions, and the approving
// decision deletes them (reject and withdraw restore nothing). Each move of the state machine (machine.ts) is one guarded statement with every effect it has — the log
// entry, the readable `approval_request` face, the queued approval effect and on rejection the rollback of every held
// record to its checkpoint. The requester's save in ChangesRequested resubmits inside that write (`resubmit`).
import { constraintIndex } from '../schema/plan.ts';
import { Clock, Effect, Layer, Option, Result, Schema } from 'effect';
import { audited, auditContext } from '../audit-operation.ts';
import { Audit } from '../audit.ts';

import { bindingsAt } from '../query/reader.ts';
import {
	Approvals,
	Activation,
	Guest,
	Live,
	Manifest,
	type ApprovalFilter,
	type GuestShape,
	type PlannedCommit,
	type Readable
} from '../services.ts';
import { TenantDb, type TenantDbShape } from '../db/tenant-db.ts';
import { Transport } from '../ports.ts';
import { capturePiece } from '../db/captured.ts';
import { storedCaptures, storedRowSql } from '../db/stored.ts';
import type { EngineManifest } from '../manifest.ts';
import { teamGraph, teamPolicies, type TeamGraph } from '../identity/graph.ts';
import type { Lock, Sql } from '@norbital-ai/host-api';
import { decodeRows } from '../db/rows.ts';
import {
	LIMITS,
	type Authority,
	type Bindings,
	type EngineActor,
	type Invocation,
	type Outcome,
	type QueuedRun,
	type RowData
} from '../contracts.ts';
import type { EngineError } from '../errors.ts';
import type { Json } from '../../decl/values.ts';
import type { NoticeInsert } from '../notifications/notify.ts';
import { MAILABLE, noticePiece, TEXTABLE } from '../notifications/queue.ts';
import { catalog_of } from '../access/pred.ts';
import { canonical, DEFAULT_OUTPUT, literal, q, RECORD_LABEL_COLUMN, SYSTEM_COLUMN_SET } from '@norbital-ai/store';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
import { message_text } from '../../decl/errors/refusal.ts';
import { FuselageError } from '../../protocol/errors.ts';
import {
	act,
	answerOf,
	guestFailure,
	hasCallback,
	k,
	readRows,
	wireRows,
	storedTrees,
	transformBridge,
	type ApprovalHook,
	type CarriedWrite,
	type HeldRecord,
	type WriteEngine
} from '../write/act.ts';
import { coalescing } from '../query/engine.ts';
import {
	ApprovalLogFields,
	ApprovalStateSchema,
	ApprovalVerbSchema,
	type ApprovalView
} from '../../protocol/approval-view.ts';
import { checked, compileCommit, committed, runCommit, type Commit, type CommitAnswer, type Write } from '../write/commit.ts';
import { Chain, GATED, minter, decided } from '../write/sql.ts';
import { EFFECT_DEPTH_MESSAGE, effectRun, enqueue, settleApprovalEffects, writerOf } from '../runs/queue.ts';
import { compileTimers } from '../runs/timers.ts';
import { is_zone } from '../../decl/zones.ts';
import { syncOutboxPiece } from '../sync/write.ts';
import type { ApprovalEffectEvent } from '../../protocol/effect-events.ts';
import {
	firstEligibleGate,
	gateSigners,
	isExactRequester,
	participant,
	rolesOf,
	sameFlow,
	stepSatisfied,
	unknownTeam
} from './route.ts';
import { memberTeams } from '../identity/teams.ts';
import {
	Checkpoint,
	stepGates,
	StoredSnapshot,
	type GateSnapshot,
	type RouteSnapshot,
	type Snapshot,
	type StepSnapshot
} from './snapshot.ts';
import { readGuardBaseline } from './read-guards.ts';
import { checkpoint } from './lock.ts';
import {
	decisionsFor,
	moveOf,
	OPEN,
	transition,
	type ApprovalDecision,
	type ApprovalMove,
	type ApprovalState,
	type Step
} from './machine.ts';
import { rollbackPlan, type RolledBack, type Skipped } from './rollback.ts';
import { Authorities } from '../identity/actor.ts';
import { open_sql, record_op_sql } from './sql.ts';

/** The readable face's status of each state (`approval_request.status`). */
const STATUS = {
	Pending: 'ONGOING',
	ChangesRequested: 'CHANGES_REQUESTED',
	Approved: 'APPROVED',
	Rejected: 'REJECTED',
	Superseded: 'SUPERSEDED',
	Withdrawn: 'WITHDRAWN'
} as const satisfies { [S in ApprovalState]: string };
/** What the requester is told of a decision that reaches each state; a step's approval that moves on tells nobody. */
const DECIDED: { readonly [S in ApprovalState]?: string } = {
	ChangesRequested: 'Changes requested',
	Approved: 'Approved',
	Superseded: 'Approved',
	Rejected: 'Rejected'
};
const LogEntry = Schema.Struct({
	...ApprovalLogFields,
	by: Schema.String
});
type LogEntry = typeof LogEntry.Type;
const StoredRow = Schema.Struct({
	id: Schema.String,
	state: ApprovalStateSchema,
	step: Schema.Number,
	requestor: Schema.String,
	requestor_user: Schema.NullOr(Schema.String),
	route: StoredSnapshot,
	model: Schema.String,
	record: Schema.String,
	/** What the act did to the record (`record_op_sql`). */
	action: Schema.Literals(['create', 'update', 'delete']),
	verb: ApprovalVerbSchema,
	records: Schema.Array(Checkpoint),
	log: Schema.Array(LogEntry),
	at_text: Schema.String
});
type Stored = Omit<typeof StoredRow.Type, 'requestor_user' | 'at_text'> & {
	user: typeof StoredRow.Type.requestor_user;
	at: typeof StoredRow.Type.at_text;
};
type Refusal = Extract<Outcome, { kind: 'refused' }>;
type Conflict = Extract<Outcome, { kind: 'conflict' }>;
export type Decision =
	{ kind: 'decided'; request_id: string; status: ApprovalState } | Refusal | Conflict;
export type { ApprovalView } from '../../protocol/approval-view.ts';
export type DecideInput = {
	request_id: string;
	decision: ApprovalDecision;
	reason?: string;
	authority: Authority;
	now: string;
};
type ApprovalsOptions = {
	publication: Live['Service']['publish'];
	/** Whether the host sends texts (`Transport.sms`): an approver's default channel may then be SMS. */
	sms: boolean;
	sourceEpoch?: string;
	bindings(at?: string): Effect.Effect<Bindings>;
	/** Publishes a decision's captured rows, and wakes the queue (the act path's own `committed`). */
	committed?(answer: CommitAnswer): Effect.Effect<void>;
	/** The approving decision's `on_approved` (`approvedWrites`): planned commits to join its statement, or why it cannot stand. */
	approved?(
		request: Stored,
		authority: Authority,
		bindings: Bindings
	): Effect.Effect<readonly PlannedCommit[] | Refusal | Conflict, EngineError>;
};

const refused = (code: Refusal['code'], message: string, field?: string): Refusal => ({
	kind: 'refused',
	code,
	message,
	...(field === undefined ? {} : { field })
});
const conflict = (id: string): Decision => ({
	kind: 'conflict',
	records: [{ model: 'approval_request', id }]
});
/** The `approval_request` columns a state of `route` shows: its steps' names, the current step's approvers, the superseders. */
const face = (route: Snapshot, next: Step) => {
	const open = OPEN.includes(next.state),
		step = route.steps[next.step],
		gates = step === undefined ? [] : stepGates(step);
	return {
		steps: route.steps.length,
		names: route.steps.map((s) => s.name),
		teams: open ? [...new Set(gates.flatMap((g) => g.teams))] : [],
		users: open ? [...new Set(gates.flatMap((g) => g.users))] : [],
		superseders: open ? route.superseded_by : []
	};
};
/** Resolves any `{ policy }` gate in `route` to the concrete `sys_team` ids holding that policy via `teamPolicies(graph)`. */
const resolveRoute = (
	route: RouteSnapshot,
	graph: TeamGraph,
	messages: EngineManifest['messages']
): Snapshot | Refusal => {
	const policies = teamPolicies(graph);
	const teamsForPolicy = (policy: string): readonly string[] =>
		Object.entries(policies)
			.filter(([, held]) => held.includes(policy))
			.map(([id]) => id)
			.sort();
	const noApprover = (stepName: string, policy: string, key?: string): Refusal =>
		key !== undefined
			? {
					kind: 'refused',
					code: 'refused',
					message: message_text(messages, key),
					key
				}
			: refused(
					'refused',
					`No team holds the '${policy}' policy required to approve step '${stepName}'.`
				);
	const steps: StepSnapshot[] = [];
	for (const step of route.steps) {
		if (step.all !== undefined) {
			const gates: GateSnapshot[] = [];
			for (const gate of step.all) {
				if (gate.policy !== undefined) {
					const teams = teamsForPolicy(gate.policy);
					if (teams.length === 0) return noApprover(step.name, gate.policy, gate.no_approver);
					gates.push({
						...(gate.name === undefined ? {} : { name: gate.name }),
						teams,
						users: [],
						required: gate.required
					});
				} else {
					gates.push({
						...(gate.name === undefined ? {} : { name: gate.name }),
						teams: gate.teams,
						users: gate.users,
						required: gate.required
					});
				}
			}
			steps.push({
				name: step.name,
				teams: [...new Set(gates.flatMap((g) => g.teams))].sort(),
				users: [...new Set(gates.flatMap((g) => g.users))].sort(),
				all: gates
			});
		} else if (step.policy !== undefined) {
			const teams = teamsForPolicy(step.policy);
			if (teams.length === 0) return noApprover(step.name, step.policy, step.no_approver);
			steps.push({
				name: step.name,
				teams,
				users: [],
				...(step.required === undefined ? {} : { required: step.required })
			});
		} else {
			steps.push({
				name: step.name,
				teams: step.teams,
				users: step.users,
				...(step.required === undefined ? {} : { required: step.required })
			});
		}
	}
	return {
		kind: 'steps',
		steps,
		superseded_by: route.superseded_by,
		...(route.distinct_approvers === undefined ? {} : { distinct_approvers: route.distinct_approvers })
	};
};
/** C12 strengthened: a users-only gate whose non-requester distinct users are fewer than `required` can never be approved. */
const unsatisfiableQuorum = (
	route: Snapshot,
	requestor: string,
	user: string | null
): string | undefined => {
	for (const step of route.steps) {
		for (const gate of stepGates(step)) {
			if (gate.teams.length > 0) continue;
			const eligibleUsers = new Set(
				gate.users.filter((u) => u !== user && `member:${u}` !== requestor)
			);
			if (eligibleUsers.size < gate.required)
				return `Step '${step.name}' requires ${gate.required} approver(s) from users, but only ${eligibleUsers.size} non-requester user(s) are eligible.`;
		}
	}
	return undefined;
};
function makeApprovals(m: EngineManifest, db: TenantDbShape, options: ApprovalsOptions) {
	const cat = catalog_of(m);
	const sourceAuthorities = new Authorities(m, 'approval');
	const table = (model: string) => cat.exposures.get(model)?.model.name ?? model;
	/** The type of `model`'s key: an id cast to it, never the key to text, lets the primary key answer. */
	const keyType = (model: string) => cat.models.get(model)?.fields.get('id')?.pg ?? 'text';
	/** The log entry `entry` with the record's stored label as this statement writes it (`allp`), else as it stands. */
	const labelled = (c: Chain, entry: LogEntry, model: string, record: string) => {
		if (cat.exposures.get(model)?.model.record_label?.stored !== true) return `${c.p(entry)}::jsonb`;
		const col = c.p(table(model)),
			rec = c.p(record);
		return `${c.p(entry)}::jsonb || jsonb_strip_nulls(jsonb_build_object('label', coalesce(
		(SELECT coalesce(p.n, p.o) ->> ${c.p(RECORD_LABEL_COLUMN)}::text FROM allp p WHERE p.c = ${col}::text AND p.id = ${rec}::text ORDER BY p.n IS NULL LIMIT 1),
		(SELECT t.${q(RECORD_LABEL_COLUMN)} FROM ${q(table(model))} t WHERE t.id = ${rec}::text::${keyType(model)}))))`;
	};
	const hasEffect = (a: Pick<Stored, 'model' | 'action'>) => m.exposures[a.model]?.[a.action]?.effect === true;
	const toStored = ({ requestor_user, at_text, ...stored }: typeof StoredRow.Type): Stored => ({
		...stored,
		user: requestor_user,
		at: new Date(at_text).toISOString()
	});
	const select = `SELECT id::text AS id, state, step, requestor, requestor_user, route, collection AS model, record,
		${record_op_sql('fus_approvals')} AS action, action AS verb, records, log, to_json(at)#>>'{}' AS at_text FROM fus_approvals`;
	/** The rows of its model a request holds: more than one names it by its verb and their count. */
	const heldRows = (a: Pick<Stored, 'model' | 'records'>) => a.records.filter((r) => r.model === a.model).length;
	const load = Effect.fn('Approvals.load')(function* (id: string) {
		if (!UUID_PATTERN.test(id)) return null;
		const rows = yield* db.rows(StoredRow, { text: `${select} WHERE id = $1::uuid`, params: [id] });
		return rows[0] === undefined ? null : toStored(rows[0]);
	});
	/** One statement's rows over `reader`, decoded: a coalescing reader's concurrent statements cross as one. */
	const rowsOver = <A>(reader: Pick<TenantDbShape, 'read'>, schema: Schema.Decoder<A>, statement: Sql) =>
		Effect.flatMap(reader.read([statement]), ([rows]) =>
			rows === undefined
				? Effect.fail(FuselageError.make('internal', 'decode', 'The database did not answer an approval read.'))
				: decodeRows(schema, rows)
		);
	/** An approval event keeps row ids when their current images no longer exist. */
	const current = Effect.fn('Approvals.current')(function* (reader: Pick<TenantDbShape, 'read'>, a: Stored) {
		const held = a.records.filter((r) => r.model === a.model).map((r) => r.id);
		const ids = held.length === 0 ? [a.record] : held;
		if (cat.exposures.get(a.model) === undefined) return ids.map((id) => ({ id, row: null }));
		const rows = yield* rowsOver(reader, Schema.Struct({ id: Schema.String, row: Schema.Record(Schema.String, Schema.Json) }), {
			text: `SELECT t.id::text AS id, ${storedRowSql(cat, a.model, 't')} AS row FROM ${q(table(a.model))} t
	WHERE t.id = ANY(ARRAY(SELECT x::${keyType(a.model)} FROM jsonb_array_elements_text($1::jsonb) x))`,
			params: [JSON.stringify(ids)]
		});
		const found = new Map(rows.map((r) => [r.id, r.row]));
		return ids.map((id) => ({ id, row: found.get(id) ?? null }));
	});
	/**
	 * The request, a resubmit, a step's approval handing it to the next step and the standing decision are events for the
	 * verb's effect, separate from committed row changes.
	 */
	/**
	 * Alerts the step's active staff approvers in their inbox and on their transactional channel, by default: a member who
	 * turned approval alerts off (`fus_notification_preferences.approvals`) is not. The channel is the one they chose,
	 * else what their account menu shows: email to an address mail reaches, else SMS to their mobile when the host texts.
	 * A request holding more than one row of its model is named by its act's verb and their count ("Import · 60
	 * Person-days", the model's catalogue label) and opens over the Approvals page; one row by its label, else its model.
	 */
	const notifySubscribedApprovers = (
		c: Chain,
		name: string,
		when: string,
		params: {
			stepName: string;
			teams: readonly string[];
			users: readonly string[];
			requesterUser: string | null;
			request: string;
			model: string;
			record: string;
			verb: typeof ApprovalVerbSchema.Type;
			rows: number;
			label?: string | undefined;
			/** SQL for the record's label when it is known only to this write (a request being opened). */
			labelSql?: string | undefined;
			oncePrefix: string;
			now: string;
		}
	) => {
		if (params.teams.length === 0 && params.users.length === 0) return;
		const direct = memberTeams(m.workspace, c.shared('now', params.now));
		// the model as the workspace's views name it (ui `label`, `singular`): its catalogue caption, else its name humanized
		const caption =
			m.messages?.[`models.${params.model}.label`] ??
			params.model.replace(/[_.]+/g, ' ').trim().replace(/^\w/, (first) => first.toUpperCase());
		const bulk =
			params.rows > 1
				? `${params.verb.charAt(0).toUpperCase()}${params.verb.slice(1)} · ${params.rows} ${caption}`
				: undefined;
		// a record without a label is named by its model, as the workspace's catalogue says it ("Person-day")
		const named =
			m.messages?.[`models.${params.model}.singular`] ??
			caption
				.replace(/ies$/, 'y')
				.replace(/(ss|x|ch|sh)es$/, '$1')
				.replace(/([^su])s$/, '$1');
		const display =
			bulk !== undefined
				? `${c.p(bulk)}::text`
				: params.label !== undefined
					? `${c.p(params.label)}::text`
					: params.labelSql !== undefined
						? `coalesce(${params.labelSql}, ${c.p(named)}::text)`
						: `${c.p(named)}::text`;
		const title = `${c.p('Approval needed · ')}::text || ${display}`;
		const body =
			bulk !== undefined
				? `${c.p(`${params.stepName}: ${bulk} awaits your decision.`)}::text`
				: `${c.p(`${params.stepName}: ${params.verb} on `)}::text || ${display} || ' awaits your decision.'`;
		const link =
			bulk !== undefined
				? { path: `/inbox?request=${params.request}`, label: 'Review approval' }
				: { model: params.model, id: params.record, label: 'Review approval' };
		noticePiece(
			c,
			name,
			`INSERT INTO sys_notification (id, recipient, member, title, body, link, once, attachments, at)
SELECT ${c.p(params.oncePrefix)} || ':' || u.id,
	jsonb_build_object('channel', 'inbox', 'recipients', jsonb_build_array(jsonb_build_object('user', u.id)),
		'email', ch.channel = 'email', 'sms', ch.channel = 'sms'),
	u.id, ${title}, ${body}, ${c.p(link)}::jsonb,
	${c.p(params.oncePrefix)} || ':' || u.id, '[]'::jsonb, ${c.shared('now', params.now)}::timestamptz
FROM sys_user u
LEFT JOIN fus_notification_preferences p ON p.member = u.id
CROSS JOIN LATERAL (SELECT coalesce(p.channel, CASE WHEN ${MAILABLE} THEN 'email'
	WHEN ${options.sms ? TEXTABLE : 'false'} THEN 'sms' ELSE 'email' END) AS channel) ch
WHERE u.active AND u.kind = 'staff' AND p.approvals IS NOT FALSE
	AND (${params.requesterUser === null ? 'true' : `u.id IS DISTINCT FROM ${c.p(params.requesterUser)}`})
	AND (u.id IN (SELECT jsonb_array_elements_text(${c.p([...params.users])}::jsonb))
		OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${c.p([...params.teams])}::jsonb) t(team) WHERE t.team = ANY(${direct})))
	AND (${when})
ON CONFLICT (once) DO NOTHING`
		);
	};
	const approvalEffects = (
		a: Pick<Stored, 'id' | 'model' | 'user' | 'action'>,
		route: Snapshot,
		move: ApprovalMove | 'request',
		next: Step,
		records: ApprovalEffectEvent['records'],
		now: string,
		auth: Authority
	) => {
		if (!hasEffect(a)) return [];
		const step = route.steps[next.step],
			gates = step === undefined ? [] : stepGates(step);
		const event: ApprovalEffectEvent = {
			kind: 'approval',
			move,
			step: next.step,
			steps: route.steps,
			done: !OPEN.includes(next.state),
			request: a.id,
			records,
			requester: a.user,
			approvers: {
				teams: [...new Set(gates.flatMap((g) => g.teams))],
				users: [...new Set(gates.flatMap((g) => g.users))]
			}
		};
		const writer = writerOf(auth);
		const run: QueuedRun = {
			automation: effectRun(a.model, a.action),
			input: { ids: records.map((record) => record.id), changes: [], event },
			due_at: now,
			cause: 'effect',
			...writer
		};
		return [run];
	};
	/** A move whose effect would run past the chain depth is refused whole, as `runs/queue.ts` refuses a write's. */
	const refuseDeep = (c: Chain, runs: readonly QueuedRun[], when: string) => {
		if (runs.some((run) => run.depth > LIMITS.writeDepth)) c.assert('false', 'depth', EFFECT_DEPTH_MESSAGE, when);
	};
	/**
	 * Released rows use this statement's images first, including carried writes. Approval sends every change;
	 * rollback only initializes missing replicas with the restored values they could not read while held.
	 */
	const releasedSyncRows = (
		c: Chain, a: Pick<Stored, 'records'>, actor: EngineActor, now: string,
		options: Parameters<typeof syncOutboxPiece>[6] = {}
	) => {
		const held = a.records.filter((record) => cat.exposures.has(record.model));
		const written = new Set(held.map((record) => record.model));
		const source = c.cte(
			'ap_out',
			[...written]
				.map((model) => {
					const records = held
						.filter((record) => record.model === model)
						.map(({ id, before }) => ({ id, before }));
					const col = c.p(model),
						key = keyType(model),
						// history keeps only uuid-keyed records (`fus_history.record`): another key has none
						history = key === 'uuid' ? 'r.id::uuid' : 'NULL::uuid';
					return `SELECT ${col}::text AS c, r.id, coalesce(t.revision,
				(SELECT max(h.revision) FROM fus_history h WHERE h.collection = ${col} AND h.record = ${history}), r.before + 1) AS revision,
				CASE WHEN t.id IS NULL THEN 'delete' WHEN r.before IS NULL THEN 'create' ELSE 'update' END::text AS op,
				'direct'::text AS cause, false AS erased,
				CASE WHEN t.id IS NOT NULL THEN NULL::jsonb ELSE (SELECT coalesce(jsonb_object_agg(p.key,p.value),'{}'::jsonb)
				 FROM (SELECT DISTINCT ON(e.key) e.key,e.value FROM fus_history h CROSS JOIN LATERAL jsonb_each(h.changes) e
				 WHERE h.collection = ${col} AND h.record = ${history} AND h.revision <= r.before ORDER BY e.key,h.revision DESC) p) END AS o,
				CASE WHEN t.id IS NULL THEN NULL::jsonb ELSE ${storedRowSql(cat, model, 't')} END AS n
			FROM jsonb_to_recordset(${c.p(records)}::jsonb) AS r(id text, before int)
			LEFT JOIN ${q(table(model))} t ON t.id = r.id::${key}
			WHERE (t.id IS NOT NULL OR r.before IS NOT NULL)
			AND NOT EXISTS (SELECT 1 FROM allp p WHERE p.c = ${col} AND p.id = r.id)`;
				})
				.concat(
					`SELECT p.c,p.id,p.revision,p.op,p.cause,p.erased,p.o,p.n FROM allp p
			WHERE p.cause IN ('direct','cascade') AND NOT p.erased
			`
				)
				.join(' UNION ALL ')
		);
		syncOutboxPiece(m, c, now, new Set(Object.keys(m.models)), actor, source, options);
	};

	const hook: ApprovalHook = {
		route: Effect.fn('Approvals.route')(function* (act) {
			const graph = yield* teamGraph(db);
			const resolved = resolveRoute(act.snapshot, graph, m.messages);
			if (resolved.kind === 'refused') return resolved;
			const route = resolved;
			const unknown = unknownTeam(graph, route);
			if (unknown !== undefined)
				return yield* Effect.fail(
					FuselageError.make(
						'invalid_spec',
						'admission',
						`The approval flow names the team '${unknown}', which this workspace does not have.`
					)
				);
			const b = act.bindings,
				auth = act.authority;
			// retry-stable: minted from the invocation and its key
			const request_id = minter(`approval:${act.seed}:${act.model}:${act.record}`, b.now)();
			const requestor = actor_ref(auth.actor),
				user = auth.preview?.by ?? actor_id(auth.actor);
			const quorumProblem = unsatisfiableQuorum(route, requestor, user);
			if (quorumProblem !== undefined)
				return yield* Effect.fail(FuselageError.make('invalid_spec', 'admission', quorumProblem));
			const entry: LogEntry = {
				move: 'request',
				by: requestor,
				at: b.now,
				from: null,
				to: 'Pending',
				step: 0,
				reason: null
			};
			const shown = face(route, { state: 'Pending', step: 0 });
			const runs = approvalEffects(
				{ id: request_id, model: act.model, user, action: act.action },
				route,
				'request',
				{ state: 'Pending', step: 0 },
				act.records.map((r: HeldRecord) => ({ id: r.id, row: { ...r.values, id: r.id } })),
				b.now,
				auth
			);
			// a held delete writes nothing yet: the request holds each row at the revision it would delete (write/act.ts `plan`)
			const deletes = act.records.flatMap((r) =>
				r.action === 'delete'
					? [{ collection: act.model, id: r.id, op: 'delete', before: Number(r.values['revision']) }]
					: []
			);
			return {
				request_id,
				route,
				pieces: (c: Chain, held: string | null) => {
					const col = c.p(act.model),
						rec = c.p(act.record),
						key = keyType(act.model);
					if (deletes.length > 0)
						c.assert(
							`NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(${c.p(deletes)}::jsonb) AS r(id text, before int)
	LEFT JOIN ${q(table(act.model))} t ON t.id = r.id::${key} WHERE t.revision IS DISTINCT FROM r.before)`,
							'conflict',
							JSON.stringify({ model: act.model, ids: deletes.map((d) => d.id) })
						);
					const records =
						deletes.length > 0
							? `${c.p(deletes)}::jsonb`
							: `(SELECT coalesce(jsonb_agg(e), '[]'::jsonb) FROM (
			SELECT jsonb_build_object('collection', ${col}::text, 'id', ${rec}::text, 'op', 'update', 'before', (SELECT revision FROM ${q(table(act.model))} WHERE id = ${rec}::text::${key}))
				AS e WHERE NOT EXISTS (SELECT 1 FROM allp WHERE c = ${col} AND id = ${rec} AND cause IN ('direct', 'cascade'))
			UNION ALL SELECT ${checkpoint('x')} FROM (SELECT DISTINCT ON (c, id) * FROM allp WHERE cause IN ('direct', 'cascade') AND NOT erased) x) s)`;
					capturePiece(c,
						'ap_state',
						'fus_approvals',
						`INSERT INTO fus_approvals (id, state, step, collection, record, action, requestor, requestor_user, route, records, log, at)
	SELECT ${c.p(request_id)}::uuid, 'Pending', 0, ${col}, ${rec}, ${c.p(act.verb)}, ${c.p(requestor)}, ${c.p(user)}, ${c.p(route)}::jsonb,
		${records},
		jsonb_build_array(${labelled(c, entry, act.model, act.record)}), ${c.p(b.now)}::timestamptz
	WHERE ${GATED}${held === null ? '' : ` AND NOT EXISTS (SELECT 1 FROM ${held})`} ON CONFLICT (id) DO NOTHING`,
						{ returning: 'id,records,log' }
					);
					capturePiece(c,
						'ap_request',
						'approval_request',
						`INSERT INTO approval_request (id, collection_name, record_id, action, status, step, steps, step_names, approver_teams,
		approver_users, superseder_teams, created_at)
	SELECT id, ${col}, ${rec}, ${c.p(act.action)}, 'ONGOING', 0, ${c.p(shown.steps)}::int, ${c.p(shown.names)}::jsonb, ${c.p(shown.teams)}::jsonb,
		${c.p(shown.users)}::jsonb, ${c.p(shown.superseders)}::jsonb, ${c.p(b.now)}::timestamptz FROM ap_state`
					);
					capturePiece(c,
						'ap_requestor',
						'requestor',
						`INSERT INTO requestor (id, approval_request_id, user_id) SELECT id::text || ':' || ${c.p(requestor)}, id, ${c.p(user ?? requestor)} FROM ap_state`
					);
					refuseDeep(c, runs, 'EXISTS (SELECT 1 FROM ap_state)');
					if (runs.length > 0) enqueue(c, runs, { when: 'EXISTS (SELECT 1 FROM ap_state)' });
					notifySubscribedApprovers(c, 'ap_notify', 'EXISTS (SELECT 1 FROM ap_state)', {
						stepName: route.steps[0]?.name ?? 'Approval',
						teams: shown.teams,
						users: shown.users,
						requesterUser: user,
						request: request_id,
						model: act.model,
						record: act.record,
						verb: act.verb,
						rows: act.records.length,
						labelSql: `(SELECT log->0->>'label' FROM ap_state)`,
						oncePrefix: `approval-needed:${request_id}:0:0`,
						now: b.now
					});
				}
			};
		}),

		resubmit: Effect.fn('Approvals.resubmit')(function* (act) {
			const a = yield* load(act.request);
			if (a === null)
				return yield* Effect.fail(
					FuselageError.make('not_found', 'admission', 'No approval request has this id.')
				);
			if (a.route.__fuselageReadGuards !== undefined)
				return yield* Effect.fail(
					FuselageError.make(
						'source_changed',
						'admission',
						'This request depends on earlier reads. Reject it and start a fresh request.'
					)
				);
			const graph = yield* teamGraph(db);
			const resolved =
				act.snapshot.kind === 'allow' ? a.route : resolveRoute(act.snapshot, graph, m.messages);
			if (resolved.kind === 'refused') return resolved;
			const routeBase = resolved;
			const unknown = unknownTeam(graph, routeBase);
			if (unknown !== undefined)
				return yield* Effect.fail(
					FuselageError.make(
						'invalid_spec',
						'admission',
						`The approval flow names the team '${unknown}', which this workspace does not have.`
					)
				);
			const quorumProblem = unsatisfiableQuorum(routeBase, a.requestor, a.user);
			if (quorumProblem !== undefined)
				return yield* Effect.fail(FuselageError.make('invalid_spec', 'admission', quorumProblem));
			// the same steps resume where changes were requested; changed steps restart at the first
			const next: Step = { state: 'Pending', step: sameFlow(a.route, routeBase) ? a.step : 0 };
			// truncate priorStepSigners to steps strictly below `next.step`, and always clear current-step gate signers
			const keptPrior = (a.route.__fuselagePriorSigners ?? []).filter((p) => p.step < next.step);
			const route: StoredSnapshot = {
				kind: 'steps',
				steps: routeBase.steps,
				superseded_by: routeBase.superseded_by,
				...(routeBase.distinct_approvers === undefined
					? {}
					: { distinct_approvers: routeBase.distinct_approvers }),
				...(keptPrior.length === 0 ? {} : { __fuselagePriorSigners: keptPrior })
			};
			const b = act.bindings,
				by = actor_ref(act.authority.actor);
			const entry: LogEntry = {
				move: 'resubmit',
				by,
				at: b.now,
				from: 'ChangesRequested',
				to: next.state,
				step: next.step,
				reason: null,
				changed: [
					...new Set(
						act.changed.flatMap((row) =>
							row.model === a.model && row.id === a.record
								? row.fields
								: row.fields.map((f) => `${row.model}.${f}`)
						)
					)
				]
			};
			const shown = face(route, next);
			const runs = approvalEffects(
				a,
				route,
				'resubmit',
				next,
				act.records.map((r: HeldRecord) => ({ id: r.id, row: { ...r.values, id: r.id } })),
				b.now,
				act.authority
			);
			return {
				request: a.id,
				pending: true,
				pieces: (c: Chain, held: string | null) => {
					capturePiece(c,
						'ap_resubmit',
						'fus_approvals',
						`UPDATE fus_approvals a SET state = ${c.p(next.state)}, step = ${c.p(next.step)}::int, route = ${c.p(route)}::jsonb,
		records = ${held === null ? 'a.records' : `coalesce((SELECT h.records FROM ${held} h WHERE h.id=a.id),a.records)`},
		log = log || jsonb_build_array(${labelled(c, entry, a.model, a.record)}), closed_at = NULL
	WHERE id = ${c.p(a.id)}::uuid AND state = 'ChangesRequested' AND requestor = ${c.p(by)} AND ${GATED}`
					);
					c.assert(
						'(SELECT count(*) FROM ap_resubmit) = 1',
						'conflict',
						JSON.stringify({ model: 'approval_request', ids: [a.id] })
					);
					capturePiece(c,
						'ap_resubmit_face',
						'approval_request',
						`UPDATE approval_request SET status = ${c.p(STATUS[next.state])}, step = ${c.p(next.step)}::int, steps = ${c.p(shown.steps)}::int,
		step_names = ${c.p(shown.names)}::jsonb, approver_teams = ${c.p(shown.teams)}::jsonb, approver_users = ${c.p(shown.users)}::jsonb,
		superseder_teams = ${c.p(shown.superseders)}::jsonb, closed_at = NULL,
		closed_by = NULL, revision = revision + 1 WHERE id IN (SELECT id FROM ap_resubmit)`
					);
					refuseDeep(c, runs, 'EXISTS (SELECT 1 FROM ap_resubmit)');
					if (runs.length > 0) enqueue(c, runs, { when: 'EXISTS (SELECT 1 FROM ap_resubmit)' });
					notifySubscribedApprovers(c, 'ap_resubmit_notify', 'EXISTS (SELECT 1 FROM ap_resubmit)', {
						stepName: route.steps[next.step]?.name ?? 'Approval',
						teams: shown.teams,
						users: shown.users,
						requesterUser: a.user,
						request: a.id,
						model: a.model,
						record: a.record,
						verb: a.verb,
						rows: heldRows(a),
						label: a.log.findLast((e) => e.label !== undefined)?.label,
						oncePrefix: `approval-needed:${a.id}:${next.step}:${a.log.length}`,
						now: b.now
					});
				}
			};
		})
	};

	/** A reviewer's current source authority (a stale preview or a moved team decides nothing). */
	const currentMember = Effect.fn('Approvals.currentMember')(function* (
		actor: Extract<Authority['actor'], { kind: 'member' }>,
		preview?: Authority['preview'],
		admin: boolean = false
	) {
		if (preview === undefined) return yield* sourceAuthorities.member(db, options.publication, actor.id, !admin);
		const real = yield* sourceAuthorities.member(db, options.publication, preview.by);
		if (real === null || !real.admin || real.actor.kind !== 'member') return null;
		if (preview.team !== null && actor.id !== preview.by) return null;
		const current =
			preview.team === null
				? yield* sourceAuthorities.member(db, options.publication, actor.id, !preview.impersonate)
				: yield* sourceAuthorities.team(db, real.actor, preview.team);
		return current === null ? null : { ...current, preview };
	});

	/**
	 * One decision: the guarded state change, its log entry, the readable face, the approval effect and (reject) the
	 * rollback. A superseder's approve supersedes; a request whose record or model a release removed ends by reject.
	 * Only members decide; `withdraw` is the requester's alone.
	 */
	const decide = Effect.fn('Approvals.decide')(function* (
		x: DecideInput
	): Effect.fn.Return<Decision, EngineError> {
		const actor = x.authority.actor;
		if (actor.kind !== 'member') return refused('forbidden', 'Only a member may decide an approval.');
		const a = yield* load(x.request_id);
		if (a === null) return refused('not_found', 'No approval request has this id.');
		const auth = yield* currentMember(actor, x.authority.preview, x.authority.admin);
		if (auth === null || auth.actor.kind !== 'member')
			return refused('forbidden', 'You are no longer authorized to act on this request.');
		const memberId = auth.actor.id;
		const roles = rolesOf(a, auth),
			move = moveOf(x.decision, roles),
			reason = x.reason?.trim() ?? '';
		// a retried withdraw of what its earlier attempt withdrew
		if (move === 'withdraw' && a.state === 'Withdrawn' && roles.has('requester'))
			return { kind: 'decided', request_id: a.id, status: a.state };
		const t = transition(a, a.route.steps.length, move, roles, reason);
		if ('refused' in t)
			return t.refused === 'forbidden'
				? refused('forbidden', t.message)
				: refused('invalid_input', t.message, t.refused === 'reason' ? 'reason' : undefined);
		const readGuards =
			move === 'approve' || move === 'supersede' ? a.route.__fuselageReadGuards : undefined;
		if (readGuards !== undefined && readGuards.sourceEpoch !== options.sourceEpoch)
			return refused(
				'source_changed',
				'This request was prepared by another source release. Reject it and start a fresh request.'
			);
		const { edge } = t;
		let next: Step = t.next;
		let nextRoute: StoredSnapshot = a.route;
		if (move === 'approve') {
			const stepObj = a.route.steps[a.step];
			const gateIndex = firstEligibleGate(a, auth);
			if (stepObj === undefined || gateIndex < 0)
				return refused('forbidden', 'You are not eligible to approve any remaining gate on this step.');
			const signers = gateSigners(a).map((gs) => [...gs]);
			const targetGate = signers[gateIndex];
			if (targetGate === undefined)
				return refused('forbidden', 'You are not eligible to approve any remaining gate on this step.');
			targetGate.push(memberId);
			const { __fuselageGateSigners: _dropGate, __fuselagePriorSigners: oldPrior, ...routeRest } = a.route;
			if (!stepSatisfied(stepObj, signers)) {
				next = { state: 'Pending', step: a.step };
				nextRoute = {
					...routeRest,
					...(oldPrior === undefined ? {} : { __fuselagePriorSigners: oldPrior }),
					__fuselageGateSigners: signers
				};
			} else {
				const priorEntry = { step: a.step, signers: [...new Set(signers.flat())] };
				nextRoute = {
					...routeRest,
					__fuselagePriorSigners: [...(oldPrior ?? []), priorEntry]
				};
			}
		} else if (move === 'request_changes') {
			const { __fuselageGateSigners: _dropGate, ...routeRest } = a.route;
			nextRoute = routeRest;
		}
		const now = x.now,
			by = actor_ref(auth.actor),
			open = OPEN.includes(next.state),
			stands = next.state === 'Approved' || next.state === 'Superseded',
			stepAdvanced = move === 'approve' && next.state === 'Pending' && next.step !== a.step;
		const b = yield* options.bindings(now);
		const plan =
			edge.rollback === true
				? yield* rollbackPlan(m, db, a.records, b)
				: {
						writes: [],
						restored: [],
						rolled_back: Array.of<RolledBack>(),
						skipped: Array.of<Skipped>(),
						observations: []
					};
		if (plan.skipped.some((record) => record.field === '*' && record.reason !== 'modelRemoved'))
			return refused(
				'invalid_input',
				'An approval checkpoint cannot be restored. The request and its records remain held.'
			);
		// a held delete is performed by the decision that approves it, in its one commit (write/act.ts `plan` deferred it)
		const deletes = a.records.filter((r) => r.op === 'delete' && cat.models.has(r.model));
		// the held records of each dynamic-zone cron's model, whose live zones arm their crons (`armTimers`) once it stands
		const zoned = stands
			? compileTimers(m).dynamicCrons.flatMap((dc) => {
					const ids = a.records.filter((r) => r.model === dc.model && r.op !== 'delete').map((r) => r.id);
					return ids.length === 0 ? [] : [{ dc, ids }];
				})
			: [];
		// no read here waits on another: `on_approved` asks the guest while the rest cross as one round trip
		const own = yield* coalescing(db);
		const [approved, live, images, zones] = yield* Effect.all(
			[
				// what the approved write carries `on_approved` commits in this statement, or the decision does not stand
				stands && options.approved !== undefined ? options.approved(a, auth, b) : Effect.succeed([]),
				stands && deletes.length > 0
					? readRows(own, cat, deletes.map((r) => [r.model, r.id] as const))
					: Effect.succeed(new Map<string, RowData>()),
				(stands || stepAdvanced) && hasEffect(a) ? current(own, a) : Effect.succeed([]),
				zoned.length === 0
					? Effect.succeed([])
					: rowsOver(own, Schema.Struct({ key: Schema.String, zone: Schema.String }), {
							text: zoned
								.map(
									({ dc }, index) => `SELECT DISTINCT ${literal(`${dc.model}.${dc.column}`)}::text AS key, ${q(dc.column)}::text AS zone
	FROM ${q(table(dc.model))} WHERE id = ANY(ARRAY(SELECT x::${keyType(dc.model)} FROM jsonb_array_elements_text($${index + 1}::jsonb) x))
	AND ${q(dc.column)} IS NOT NULL`
								)
								.join('\nUNION ALL\n'),
							params: zoned.map(({ ids }) => JSON.stringify(ids))
						})
			],
			{ concurrency: 'unbounded' }
		);
		if ('kind' in approved) return approved;
		const deletions: Write[] = deletes.flatMap((r) => {
			const row = live.get(k(r.model, r.id));
			return row === undefined ? [] : [{ model: r.model, id: r.id, op: 'delete' as const, revision: Number(row['revision']) }];
		});
		const carried = approved.map((planned) => planned.commit);
		const fingerprints = [
			...(readGuards?.fingerprints ?? []),
			...carried.flatMap((commit) => commit.fingerprints ?? [])
		];
		const entry: LogEntry = {
			move,
			by,
			at: now,
			from: a.state,
			to: next.state,
			step: a.step,
			reason: reason === '' ? null : reason,
			...(edge.rollback === true ? { rolled_back: plan.rolled_back, skipped: plan.skipped } : {})
		};
		// the decision that makes the held change stand calls the verb's effect, and so does a step's approval handing the
		// request to the next step (`done: false`, `approvers` the next step's); partial quorums, changes asked, reject and withdraw do not
		const runs = stands || stepAdvanced ? approvalEffects(a, nextRoute, move, next, images, now, auth) : [];
		const refreshKey = `approval:${a.id}:${a.log.length}`;
		// the requester hears of a decision someone else took on their request: changes asked, approved or rejected
		const told = DECIDED[next.state];
		const label = a.log.findLast((e) => e.label !== undefined)?.label;
		const notice: NoticeInsert[] =
			told === undefined || a.user === null || by === a.requestor
				? []
				: [{
						id: `${refreshKey}:requester`,
						to: [{ user: a.user }],
						via: [],
						email: false,
						title: label === undefined ? told : `${told} · ${label}`,
						body: reason === '' ? null : reason,
						link: { model: a.model, id: a.record },
						once: `${refreshKey}:requester`,
						attachments: []
					}];
		const armed = zones.filter(({ zone }) => is_zone(zone));
		const approvedWrittenZones =
			armed.length === 0
				? undefined
				: new Map(
						[...Map.groupBy(armed, ({ key }) => key)].map(
							([key, rows]) => [key, new Set(rows.map(({ zone }) => zone))] as const
						)
					);
		const mint = minter(`approval:${a.id}:${a.log.length}`, now);
		const shown = face(a.route, next);
		const commit: Commit = {
			key: `approval:${a.id}:${a.log.length}`,
			digest: canonical({ request: a.id, at: a.log.length, move, by }),
			issuedAt: now,
			now,
			today: b.today,
			actor: auth.actor,
			writer: writerOf(auth),
			writes: [...plan.writes, ...deletions, ...carried.flatMap((commit) => commit.writes)],
			rate: [],
			runs: [
				...runs.map((run) => ({ ...run, id: mint() })),
				...carried.flatMap((commit) => commit.runs)
			],
			notices: [...notice, ...carried.flatMap((commit) => commit.notices ?? [])],
			teams: teamPolicies(yield* teamGraph(db)),
			output: null,
			restored: plan.restored,
			...(fingerprints.length === 0 ? {} : { fingerprints }),
			mode: {
				kind: 'approvalDecision',
				request: a.id,
				stands,
				before: (c) => {
					refuseDeep(c, runs, GATED);
					// every record the rollback read still as it read it (null: still absent), one check per model
					for (const [model, seen] of Map.groupBy(plan.observations, (observation) => observation.model)) {
						const moved = `SELECT o.id FROM jsonb_to_recordset(${c.p(seen.map(({ id, revision }) => ({ id, revision })))}::jsonb) AS o(id text, revision int)
	LEFT JOIN ${q(table(model))} t ON t.id = o.id::${keyType(model)} WHERE t.revision IS DISTINCT FROM o.revision`;
						c.assertWith(
							`NOT EXISTS (${moved})`,
							'conflict',
							`(SELECT jsonb_build_object('model', ${c.p(model)}::text, 'ids', jsonb_agg(m.id))::text FROM (${moved}) m)`
						);
					}
					// the request as loaded, locked: a concurrent move on it waits, then finds it moved
					c.cte(
						'ap_authorize',
						`SELECT id FROM fus_approvals WHERE id = ${c.p(a.id)}::uuid AND state = ${c.p(a.state)} AND step = ${c.p(a.step)}::int
	AND jsonb_array_length(log) = ${c.p(a.log.length)}::int AND ${GATED} FOR UPDATE`
					);
					c.assert(
						'(SELECT count(*) FROM ap_authorize) = 1',
						'conflict',
						JSON.stringify({ model: 'approval_request', ids: [a.id] })
					);
				}
			},
			pieces: (c) => {
				capturePiece(c,
					'up',
					'fus_approvals',
					`UPDATE fus_approvals SET state = ${c.p(next.state)}, step = ${c.p(next.step)}::int, log = log || jsonb_build_array(${c.p(entry)}::jsonb),
	closed_at = ${c.p(open ? null : now)}::timestamptz, route = ${
		readGuards === undefined
			? `${c.p(nextRoute)}::jsonb`
			: `jsonb_set(${c.p(nextRoute)}::jsonb, '{__fuselageReadGuardRefresh}', to_jsonb(${c.p(refreshKey)}::text))`
	} WHERE id IN (SELECT id FROM ap_authorize)`,
					{ returning: (_, after) => `${after}.id, ${after}.state` }
				);
				capturePiece(c,
					'pr',
					'approval_request',
					`UPDATE approval_request SET status = ${c.p(STATUS[next.state])}, step = ${c.p(next.step)}::int,
	approver_teams = ${c.p(shown.teams)}::jsonb, approver_users = ${c.p(shown.users)}::jsonb, superseder_teams = ${c.p(shown.superseders)}::jsonb,
	closed_at = ${c.p(open ? null : now)}::timestamptz, closed_by = ${c.p(open ? null : by)}, revision = revision + 1 WHERE id IN (SELECT id FROM up)`
				);
				if (stands) releasedSyncRows(c, a, auth.actor, now);
				else if (!open && edge.rollback === true)
					releasedSyncRows(c, a, auth.actor, now, {
						preserve_local: true,
						missing_only: true
					});
				if (!open) settleApprovalEffects(m, c, a.id, stands, now, writerOf(auth).depth, approvedWrittenZones);
				if (stepAdvanced)
					notifySubscribedApprovers(c, 'ap_next_notify', 'EXISTS (SELECT 1 FROM up)', {
						stepName: a.route.steps[next.step]?.name ?? 'Approval',
						teams: shown.teams,
						users: shown.users,
						requesterUser: a.user,
						request: a.id,
						model: a.model,
						record: a.record,
						verb: a.verb,
						rows: heldRows(a),
						label,
						oncePrefix: `approval-needed:${a.id}:${next.step}:${a.log.length}`,
						now
					});
				c.assert(
					'(SELECT count(*) FROM up) = 1',
					'conflict',
					JSON.stringify({ model: 'approval_request', ids: [a.id] })
				);
			}
		};
		const approvedLockTables = approved.flatMap((planned) => planned.lock?.tables ?? []);
		const lockedTables = [
			...new Set([
				...(readGuards?.tables ?? []),
				...plan.observations.map((observation) => observation.model),
				...approvedLockTables
			])
		].sort();
		// One key per request, whatever it holds: its decisions serialize on it and on the request row (`ap_authorize`
		// FOR UPDATE), which every write to a held record locks too (lock.ts `ap_hit`); the rows the decision writes carry
		// their own row locks and revision checks. Read guards, rollback observations and fingerprinted `on_approved`
		// reads lock their tables instead.
		const advisory = [`fus_approval:${a.id}`];
		const decisionLock: Lock =
			lockedTables.length === 0
				? { advisory }
				: { tables: lockedTables, mode: 'SHARE ROW EXCLUSIVE', advisory };
		const result = yield* Effect.result(
			runCommit(
				db,
				(audit) => compileCommit(m, cat, commit, audit),
				(statement) => ({
					statements: [
						statement,
						...(readGuards === undefined
							? []
							: [readGuardBaseline(a.id, readGuards, readGuards.sourceEpoch, refreshKey)])
					],
					lock: decisionLock
				}),
				auth.actor,
				false,
				() => Effect.succeed(checked(commit))
			)
		);
		if (Result.isFailure(result)) {
			const outcome = decided(result.failure, yield* constraintIndex(m)).outcome;
			return outcome.kind === 'refused' || outcome.kind === 'conflict'
				? outcome
				: refused('internal', 'The decision could not be recorded.');
		}
		const answer = result.success[0];
		if (answer?.approval_decided !== 1) return conflict(a.id);
		yield* options.committed?.({ ...answer, captured: storedCaptures(cat, answer.captured) }) ?? Effect.void;
		return { kind: 'decided', request_id: a.id, status: next.state };
	});

	/** The fields of `model` the viewer reads: their granted outputs' own layer, and the default output a participant reads. */
	const readFields = (auth: Authority, model: string, participating: boolean): 'all' | ReadonlySet<string> => {
		if (auth.admin) return 'all';
		const fields = new Set<string>();
		const outputs = new Set([...Object.keys(auth.models[model]?.read ?? {}), ...(participating ? [DEFAULT_OUTPUT] : [])]);
		for (const output of outputs) {
			const layer = m.exposures[model]?.outputs[output]?.[model]?.fields;
			if (layer === 'all') return 'all';
			for (const field of layer ?? []) fields.add(field);
		}
		return fields;
	};
	const Changed = Schema.Struct({
		request: Schema.String,
		model: Schema.String,
		id: Schema.String,
		column: Schema.String,
		before: Schema.Json,
		after: Schema.Json
	});
	/**
	 * What each held update changed, keyed by request and row: every own field whose checkpoint value (what rejection
	 * restores) differs from the row as it stands, of the fields the viewer reads. One read for every request.
	 */
	const heldChanges = Effect.fn('Approvals.heldChanges')(function* (requests: readonly Stored[], auth: Authority) {
		const out = new Map<string, { field: string; before: Json; after: Json }[]>();
		const held = (a: Stored) => a.records.filter((r) => r.op === 'update' && cat.models.has(r.model));
		const updating = requests.filter((a) => held(a).length > 0);
		const own = new Map(
			[...new Set(updating.flatMap((a) => held(a).map((r) => r.model)))].map((model) => [
				model,
				[...(cat.models.get(model)?.fields.values() ?? [])].filter(
					(f) => !SYSTEM_COLUMN_SET.has(f.name) && f.computed !== true && f.derived !== true
				)
			] as const)
		);
		if (own.size === 0) return out;
		const params: string[] = [JSON.stringify(updating.map((a) => a.id))];
		const arms = [...own].map(([model, fields]) => {
			params.push(JSON.stringify(fields.map((f) => f.column)), JSON.stringify(fields.filter((f) => f.pg === 'numeric').map((f) => f.column)));
			const columns = `$${params.length - 1}::jsonb`,
				texts = `$${params.length}::jsonb`;
			// a decimal crosses as text, as a read gives it
			return `SELECT a.id::text AS request, ${literal(model)}::text AS model, r ->> 'id' AS id, e.key AS column,
		CASE WHEN ${texts} ? e.key THEN to_jsonb(e.value #>> '{}') ELSE e.value END AS before,
		CASE WHEN ${texts} ? e.key THEN to_jsonb(now.value #>> '{}') ELSE now.value END AS after
	FROM fus_approvals a CROSS JOIN LATERAL jsonb_array_elements(a.records) r
	JOIN ${q(table(model))} t ON t.id = (r ->> 'id')::${keyType(model)}
	CROSS JOIN LATERAL jsonb_each(r -> 'o') e
	CROSS JOIN LATERAL (SELECT to_jsonb(t) -> e.key AS value) now
	WHERE a.id = ANY(ARRAY(SELECT x::uuid FROM jsonb_array_elements_text($1::jsonb) x))
		AND r ->> 'collection' = ${literal(model)} AND r ->> 'op' = 'update' AND jsonb_typeof(r -> 'o') = 'object'
		AND ${columns} ? e.key AND e.value IS DISTINCT FROM now.value`;
		});
		const rows = yield* db.rows(Changed, { text: arms.join('\nUNION ALL\n'), params });
		const byId = new Map(updating.map((a) => [a.id, a]));
		const reads = new Map<string, 'all' | ReadonlySet<string>>();
		for (const row of rows) {
			const a = byId.get(row.request);
			const field = own.get(row.model)?.find((f) => f.column === row.column)?.name;
			if (a === undefined || field === undefined) continue;
			const scope = k(a.id, row.model);
			const readable = reads.get(scope) ?? readFields(auth, row.model, participant(a, auth));
			reads.set(scope, readable);
			if (readable !== 'all' && !readable.has(field)) continue;
			const at = k(a.id, k(row.model, row.id));
			out.set(at, [...(out.get(at) ?? []), { field, before: row.before, after: row.after }]);
		}
		return out;
	});

	const list = Effect.fn('Approvals.list')(function* (
		filter: ApprovalFilter,
		auth: Authority,
		readable: Readable
	) {
		const validIds =
			filter.ids === undefined ? undefined : filter.ids.filter((id) => UUID_PATTERN.test(id));
		if (validIds !== undefined && validIds.length === 0) return [];
		const rows = yield* db.rows(StoredRow, {
			text: `${select}
			WHERE ($1::jsonb IS NULL OR id = ANY(ARRAY(SELECT x::uuid FROM jsonb_array_elements_text($1::jsonb) x)))
				AND (($2::text IS NULL OR collection = $2) AND ($3::jsonb IS NULL OR record IN (SELECT jsonb_array_elements_text($3::jsonb)))
					OR EXISTS (SELECT 1 FROM jsonb_array_elements(records) r WHERE ($2::text IS NULL OR r->>'collection' = $2)
						AND ($3::jsonb IS NULL OR r->>'id' IN (SELECT jsonb_array_elements_text($3::jsonb)))))
				AND ($4 OR ${open_sql('state')})
			ORDER BY at DESC, seq DESC LIMIT 200`,
			params: [
				validIds === undefined ? null : JSON.stringify(validIds),
				filter.model ?? null,
				filter.records === undefined ? null : JSON.stringify(filter.records),
				filter.all === true
			]
		});
		const me = actor_ref(auth.actor);
		const stored = rows.map(toStored);
		// whoever asked or decided keeps the request, even once a rollback removed its record; anyone else reads its
		// record, every such check asked at once
		const kept = yield* Effect.forEach(
			stored,
			(a) =>
				participant(a, auth) || a.requestor === me || a.log.some((entry) => entry.by === me)
					? Effect.succeed(true)
					: readable(a.model, a.record),
			{ concurrency: 'unbounded' }
		);
		const seen = stored.filter((_, index) => kept[index] === true);
		// a pending step no active member but the requester may decide: shown, never refused after the fact
		const pending = seen
			.filter((a) => a.state === 'Pending' && UUID_PATTERN.test(a.id))
			.map((a) => a.id);
		const stalled = new Set(
			pending.length === 0
				? []
				: (yield* db.rows(Schema.Struct({ id: Schema.String }), {
						text: `SELECT a.id::text AS id FROM fus_approvals a
							WHERE a.id = ANY(ARRAY(SELECT x::uuid FROM jsonb_array_elements_text($1::jsonb) x)) AND NOT EXISTS (
								SELECT 1 FROM sys_user u WHERE u.active AND u.kind <> 'anonymous'
								AND 'member:' || u.id <> a.requestor AND u.id::text IS DISTINCT FROM a.requestor_user
								AND (CASE WHEN (a.route -> 'steps' -> a.step) ? 'all' THEN
									EXISTS (SELECT 1 FROM jsonb_array_elements(a.route -> 'steps' -> a.step -> 'all') g
										WHERE g -> 'users' ? u.id::text OR g -> 'teams' ?| ${memberTeams(m.workspace, '$2')})
								ELSE
									(a.route -> 'steps' -> a.step -> 'users' ? u.id::text
										OR a.route -> 'steps' -> a.step -> 'teams' ?| ${memberTeams(m.workspace, '$2')})
								END))`,
						params: [
							JSON.stringify(pending),
							...(m.workspace.memberships === undefined
								? []
								: [new Date(yield* Clock.currentTimeMillis).toISOString()])
						]
					})).map((row) => row.id)
		);
		const member = 'member:';
		const ids = [
			...new Set(
				seen.flatMap((a) => [
					...[a.requestor, ...a.log.map((d) => d.by)]
						.filter((x) => x.startsWith(member))
						.map((x) => x.slice(member.length)),
					...a.route.steps.flatMap((s) => stepGates(s).flatMap((g) => g.users))
				])
			)
		];
		const names =
			ids.length === 0
				? []
				: yield* db.rows(Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) }), {
						text: `SELECT id::text AS id, coalesce(name, email) AS name FROM sys_user WHERE id::text IN (SELECT jsonb_array_elements_text($1::jsonb))`,
						params: [JSON.stringify(ids)]
					});
		const name = new Map(names.map((n) => [n.id, n.name]));
		const who = (ref: string): ApprovalView['requestor'] => ({
			ref,
			name: ref.startsWith(member) ? (name.get(ref.slice(member.length)) ?? null) : null
		});
		const changes = yield* heldChanges(seen, auth);
		const graph = yield* teamGraph(db);
		return seen.map((a): ApprovalView => ({
			id: a.id,
			model: a.model,
			record: a.record,
			action: a.verb,
			label: a.log.findLast((entry) => entry.label !== undefined)?.label ?? null,
			at: a.at,
			status: a.state,
			step: a.step,
			steps: a.route.steps,
			superseded_by: a.route.superseded_by,
			...(a.route.distinct_approvers === true ? { distinct_approvers: true } : {}),
			team_names: Object.fromEntries(
				[
					...new Set([
						...a.route.steps.flatMap((s) => stepGates(s).flatMap((g) => g.teams)),
						...a.route.superseded_by
					])
				].map((id) => [id, (Object.hasOwn(graph.teams, id) ? graph.teams[id]?.name : undefined) ?? id])
			),
			user_names: Object.fromEntries(
				[...new Set(a.route.steps.flatMap((s) => stepGates(s).flatMap((g) => g.users)))].map((id) => [
					id,
					name.get(id) ?? id
				])
			),
			requestor: who(a.requestor),
			log: a.log.map(({ by, ...entry }) => ({ ...entry, by: who(by) })),
			records: a.records.map(({ model, id, op }) =>
				op === 'update' ? { model, id, op, changes: changes.get(k(a.id, k(model, id))) ?? [] } : { model, id, op }
			),
			moves: decisionsFor(a.state, rolesOf(a, auth)),
			mine: isExactRequester(a, auth),
			participant: participant(a, auth),
			stalled: stalled.has(a.id)
		}));
	});

	return {
		hook,
		decide,
		list,
		view: Effect.fn('Approvals.view')(function* (
			request_id: string,
			auth: Authority,
			readable: Readable
		) {
			return (yield* list({ ids: [request_id], all: true }, auth, readable))[0] ?? null;
		})
	};
}

const bindingOf = (m: EngineManifest, at?: string) =>
	Effect.gen(function* () {
		const now = at ?? new Date(yield* Clock.currentTimeMillis).toISOString();
		return bindingsAt(now, m.workspace.tz);
	});
/**
 * The approving decision's `on_approved`, in bulk: every held row of the request's model asked again as it now stands
 * (`ctx.approving`), one invocation per verb, and what they answer planned as acts (carried by that model: straight to
 * storage) all at once over one coalesced reader, for the decision's one statement. A held delete's rows still stand: its
 * callback is asked with each as it now is, and both its `with` and its `on_approved` join the decision that deletes
 * them. A refusal or a conflict leaves the request pending.
 */
const approvedWrites = Effect.fn('Approvals.approvedWrites')(function* (
	m: EngineManifest,
	db: TenantDbShape,
	guest: GuestShape,
	a: Stored,
	auth: Authority,
	b: Bindings
): Effect.fn.Return<readonly PlannedCommit[] | Refusal | Conflict, EngineError> {
	const cat = catalog_of(m);
	const held = [
		...Map.groupBy(
			a.records.filter((record) => record.model === a.model),
			(record) => record.op
		)
	].flatMap(([verb, records]) => hasCallback(m, a.model, verb) ? [{ verb, records }] : []);
	const ask = Effect.fn('Approvals.askAgain')(function* (
		verb: 'create' | 'update' | 'delete',
		records: readonly Checkpoint[]
	): Effect.fn.Return<readonly CarriedWrite[] | Refusal, EngineError> {
		const ids = records.map((record) => record.id);
		// a held delete's rows still stand: the decision deletes them, asking with each as it now is
		const input = verb === 'delete'
			? (yield* wireRows(db, cat, a.model, ids, b)).flatMap((row) => row === null ? [] : [{ before: row, set: {}, after: null }])
			: (yield* storedTrees(db, m, cat, a.model, ids, b, Object.keys(m.exposures[a.model]?.[verb]?.columns ?? {}))).flatMap((row) =>
					row === null ? [] : [{ before: verb === 'create' ? null : row, set: verb === 'create' ? row : {}, after: row }]);
		if (input.length === 0) return [];
		const seed = `approval:${a.id}:${a.log.length}:${verb}`;
		const invocation: Invocation = {
			id: seed,
			kind: verb,
			target: a.model,
			input,
			ctx: {
				actor: auth.actor,
				policies: auth.policies,
				admin: auth.admin,
				now: b.now,
				today: b.today,
				tz: b.tz,
				seed,
				approving: true
			},
			budget: { crossings: LIMITS.crossings.write, readBytes: LIMITS.readBytes }
		};
		// the held rows are stored already: an `as_of: 'act'` root reads them as a plain read
		const bridge = transformBridge(m, db, invocation);
		const g = yield* guest.invoke(invocation, {
			...bridge,
			cross: (calls) =>
				bridge.cross(calls.map((call) =>
					call._tag === 'read' && call.read.kind === 'request'
						? { ...call, read: { ...call.read, roots: call.read.roots.map((root) => { if (!('read' in root)) return root; const { prospective: _, ...plain } = root; return plain; }) } }
						: call))
		});
		if (g.kind === 'refused')
			return {
				kind: 'refused',
				code: 'refused',
				message: g.message,
				rule: `${a.model}.${verb}`,
				...(g.field === undefined ? {} : { field: g.field })
			};
		if (g.kind === 'failed') {
			const failure = yield* guestFailure(g.error);
			return failure.kind === 'refused'
				? failure
				: refused('internal', 'The approved write could not be asked again.');
		}
		const answer = answerOf(verb, g.output, input.length, m, a.model);
		if (typeof answer === 'string') return yield* FuselageError.make('transform_shape', 'guest', answer);
		// a held delete committed nothing when asked: what it carries `with` commits now, with the delete
		return verb === 'delete' ? [...answer.with, ...answer.on_approved] : answer.on_approved;
	});
	const asked = yield* Effect.forEach(
		held,
		({ verb, records }) => ask(verb, records),
		{ concurrency: 'unbounded' }
	);
	const carried: CarriedWrite[] = [];
	for (const answer of asked) {
		if ('kind' in answer) return answer;
		carried.push(...answer);
	}
	// each model's creates and updates are one act, carried by the request's model and admitted by its approval
	const groups = [...Map.groupBy(carried, (write) => `${write.model}:${write.op}`).values()];
	if (groups.length === 0) return [];
	const shared = yield* coalescing(db, groups.length);
	const engine: WriteEngine = { manifest: m, db: shared, guest };
	const planned: (PlannedCommit | undefined)[] = groups.map(() => undefined);
	const outcomes = yield* Effect.forEach(
		groups,
		(group, index) => {
			const first = group[0];
			if (first === undefined) return Effect.fail(FuselageError.make('corrupt', 'admission', 'The approved write group has no rows.')).pipe(Effect.ensuring(shared.done));
			return act(engine, {
				model: first.model,
				verb: first.op,
				input: group.map((write) =>
					write.op === 'create'
						? write.row
						: { target: write.target ?? null, set: write.set ?? null }
				),
				mode: {
					carriedBy: a.model,
					pending: new Map(),
					sink: (commit) => {
						planned[index] = commit;
					}
				},
				authority: { ...auth, admin: true },
				key: `approval:${a.id}:${a.log.length}:${first.model}:${first.op}`,
				invocationId: `approval:${a.id}:${a.log.length}:${first.model}:${first.op}`,
				bindings: b
			}).pipe(Effect.ensuring(shared.done));
		},
		{ concurrency: 'unbounded' }
	);
	for (const [index, outcome] of outcomes.entries()) {
		if (outcome.kind === 'refused' || outcome.kind === 'conflict') return outcome;
		if (outcome.kind !== 'committed')
			return refused(
				'internal',
				`The approved write's ${groups[index]?.[0]?.model ?? ''} rows could not be planned.`
			);
	}
	return planned.flatMap((commit) => (commit === undefined ? [] : [commit]));
});
/** Source routing is a direct planner dependency; it never acquires Approvals or Callables. */
export const approval_hook = (
	manifest: EngineManifest,
	db: TenantDbShape,
	publication: Live['Service']['publish'],
	sms: boolean
): ApprovalHook => makeApprovals(manifest, db, { publication, sms, bindings: (at) => bindingOf(manifest, at) }).hook;
export const ApprovalsLive = Layer.effect(
	Approvals,
	Effect.gen(function* () {
		const manifest = yield* Manifest,
			audit = yield* Audit,
			activation = yield* Activation,
			db = yield* TenantDb,
			live = yield* Live,
			guest = yield* Guest,
			transport = Option.getOrUndefined(yield* Effect.serviceOption(Transport)),
			context = yield* Effect.context<Effect.Services<ReturnType<typeof committed>>>();
		const area = makeApprovals(manifest, db, {
			publication: live.publish,
			sms: transport?.sms !== false,
			sourceEpoch: activation.release,
			bindings: (at) => bindingOf(manifest, at),
			approved: (request, authority, bindings) =>
				approvedWrites(manifest, db, guest, request, authority, bindings),
			committed: (answer) => committed(answer).pipe(Effect.provideContext(context), Effect.asVoid)
		});
		return Approvals.of({
			decide: (input: DecideInput) =>
				audited(
					db,
					{
						category: 'approval',
						action: input.decision,
						approval: input.request_id,
						...auditContext(input.authority, {
							request_id: input.request_id,
							decision: input.decision,
							...(input.reason === undefined ? {} : { reason: input.reason })
						})
					},
					area.decide(input)
				).pipe(Effect.provideService(Audit, audit)),
			list: area.list,
			view: (id, authority, readable) =>
				area.view(id, authority, readable).pipe(Effect.map(Option.fromNullishOr))
		});
	})
);
