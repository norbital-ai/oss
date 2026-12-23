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
import type { NoticeInsert } from '../notifications/notify.ts';
import { noticePiece, ownRecipient } from '../notifications/queue.ts';
import { catalog_of } from '../access/pred.ts';
import { canonical, literal, q, RECORD_LABEL_COLUMN } from '@norbital-ai/store';
import { label_expression, label_text_sql } from '@norbital-ai/store/label';
import type { NoticeI18n } from '../../protocol/schema.ts';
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
	ApprovalVerbSchema,
	type ApprovalDecided,
	type ApprovalStatus,
	type RolledBack,
	type Skipped
} from '../../protocol/approval-view.ts';
import { checked, compileCommit, committed, runCommit, type Commit, type CommitAnswer, type Write } from '../write/commit.ts';
import { readTargets } from '../query/engine.ts';
import { treeSelect } from '../write/shared.ts';
import { Chain, GATED, minter, decided, fingerprinting, fingerprintAsserts, type Fingerprint } from '../write/sql.ts';
import { EFFECT_DEPTH_MESSAGE, effectRun, enqueue, settleApprovalEffects, writerOf } from '../runs/queue.ts';
import { compileTimers } from '../runs/timers.ts';
import { is_zone } from '../../decl/zones.ts';
import { syncOutboxPiece } from '../sync/write.ts';
import type { ApprovalEffectEvent } from '../../protocol/effect-events.ts';
import {
	firstEligibleGate,
	gateSigners,
	rolesOf,
	sameFlow,
	stepSatisfied,
	unknownTeam
} from './route.ts';
import { memberTeams } from '../identity/teams.ts';
import type {
	ApprovalGate,
	ApprovalRoute,
	ApprovalSnapshot,
	ApprovalStep,
	RouteGate
} from '../../protocol/approval-flow.ts';
import { Checkpoint, stepGates, StoredSnapshot } from './snapshot.ts';
import { readGuardBaseline, still_reads } from './read-guards.ts';
import { checkpoint } from './lock.ts';
import { approvalList, LogEntry, STORED, StoredRow, toStored, type Stored } from './list.ts';
import {
	moveOf,
	OPEN,
	transition,
	type ApprovalDecision,
	type ApprovalMove,
	type Step
} from './machine.ts';
import { modelRemoved, rollbackPlan } from './rollback.ts';
import { Authorities } from '../identity/actor.ts';

/** What the requester is told of a decision that reaches each status; a step's approval that moves on tells nobody. */
const DECIDED: { readonly [S in ApprovalStatus]?: string } = {
	ChangesRequested: 'Changes requested',
	Approved: 'Approved',
	Superseded: 'Approved',
	Rejected: 'Rejected'
};
type Refusal = Extract<Outcome, { kind: 'refused' }>;
type Conflict = Extract<Outcome, { kind: 'conflict' }>;
export type Decision = ({ kind: 'decided' } & ApprovalDecided) | Refusal | Conflict;
export type { ApprovalView } from '../../protocol/approval-view.ts';
export type DecideInput = {
	revision?: number;
	request_id: string;
	decision: ApprovalDecision;
	reason?: string;
	authority: Authority;
	now: string;
};
type ApprovalReads = { tables: Set<string>; fingerprints: Fingerprint[] };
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
		bindings: Bindings,
		reads: ApprovalReads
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
/** The `approval_request` columns `route` shows at `next`: its steps' names, the current step's approvers, who may supersede. */
const face = (route: ApprovalSnapshot, next: Step) => {
	const open = OPEN.includes(next.status),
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
/** `route` with each `{ policy }` gate as the `sys_team` ids holding that policy (`teamPolicies`); a policy no team holds refuses. */
const resolveRoute = (
	route: ApprovalRoute,
	graph: TeamGraph,
	messages: EngineManifest['messages']
): ApprovalSnapshot | Refusal => {
	const policies = Object.entries(teamPolicies(graph));
	const resolve = (step: string, gate: RouteGate): ApprovalGate | Refusal => {
		if (!('policy' in gate)) return gate;
		const { policy, no_approver, ...rest } = gate;
		const teams = policies.flatMap(([id, held]) => (held.includes(policy) ? [id] : [])).sort();
		if (teams.length > 0) return { ...rest, teams, users: [] };
		return no_approver === undefined
			? refused('refused', `No team holds the '${policy}' policy required to approve step '${step}'.`)
			: {
					kind: 'refused',
					code: 'refused',
					message: message_text(messages, no_approver),
					key: no_approver
				};
	};
	const steps: ApprovalStep[] = [];
	for (const step of route.steps) {
		const all: ApprovalGate[] = [];
		for (const gate of stepGates(step)) {
			const resolved = resolve(step.name, gate);
			if ('kind' in resolved) return resolved;
			all.push(resolved);
		}
		const [only] = all;
		if ('all' in step) steps.push({ name: step.name, all });
		else if (only !== undefined) steps.push({ ...only, name: step.name });
	}
	return { ...route, steps };
};
/** C12 strengthened: a users-only gate whose non-requester distinct users are fewer than `required` can never be approved. */
const unsatisfiableQuorum = (
	route: ApprovalSnapshot,
	requester: string,
	user: string | null
): string | undefined => {
	for (const step of route.steps) {
		for (const gate of stepGates(step)) {
			if (gate.teams.length > 0) continue;
			const eligibleUsers = new Set(
				gate.users.filter((u) => u !== user && `member:${u}` !== requester)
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
	/** SQL expression for a row JSONB of `targetModel` by its id expression `fkExpr`, preferring `allp` over storage. */
	const rowJsonOf = (c: Chain, targetModel: string, fkExpr: string) =>
		`coalesce((SELECT coalesce(p.n, p.o) FROM allp p WHERE p.c = ${c.p(table(targetModel))}::text AND p.id = (${fkExpr}) ORDER BY p.n IS NULL LIMIT 1), (SELECT to_jsonb(t) FROM ${q(table(targetModel))} t WHERE t.id = (${fkExpr})::${keyType(targetModel)}))`;
	/**
	 * For a relation-following `record_label` (e.g. `roster_entry -> employment -> employee_profile.name`), returns a SQL
	 * builder for the row's subject name (or `null` when the model's label crosses no relation).
	 */
	const relationSubjectOf = (model: string): ((c: Chain, rowExpr: string) => string) | null => {
		const info = cat.exposures.get(model)?.model;
		const rl = info?.record_label;
		if (info === undefined || rl === undefined || rl.stored) return null;
		for (const path of rl.paths) {
			const [field = path, ...tail] = path.split('.');
			const rel = info.one.get(field);
			if (tail.length === 0 || rel === undefined || rel.targets.length !== 1) continue;
			const target = rel.targets[0];
			if (target === undefined) continue;
			const targetModel = cat.models.get(target);
			const targetLabel = targetModel?.record_label;
			// If the 1-hop target's own label crosses a to-one relation (e.g. employment -> employee_profile.name), use that person/subject name.
			if (targetModel !== undefined && targetLabel !== undefined && !targetLabel.stored) {
				for (const subPath of targetLabel.paths) {
					const [subField = subPath, ...subTail] = subPath.split('.');
					const subRel = targetModel.one.get(subField);
					if (subTail.length === 0 || subRel === undefined || subRel.targets.length !== 1) continue;
					const subTarget = subRel.targets[0];
					if (subTarget === undefined) continue;
					return (c: Chain, rowExpr: string) => {
						const mid = rowJsonOf(c, target, `(${rowExpr}) ->> ${literal(field)}`);
						const leaf = rowJsonOf(c, subTarget, `(${mid}) ->> ${literal(subField)}`);
						return `nullif(btrim((${leaf}) #>> ARRAY[${subTail.map(literal).join(', ')}]), '')`;
					};
				}
			}
			// Otherwise use the 1-hop target's stored label, else the referenced leaf field.
			return (c: Chain, rowExpr: string) => {
				const mid = rowJsonOf(c, target, `(${rowExpr}) ->> ${literal(field)}`);
				return targetLabel?.stored === true
					? `nullif(btrim((${mid}) ->> ${c.p(RECORD_LABEL_COLUMN)}::text), '')`
					: `nullif(btrim((${mid}) #>> ARRAY[${tail.map(literal).join(', ')}]), '')`;
			};
		}
		return null;
	};
	/** SQL expression computing `model`'s declared `record_label` for one row JSONB `rowExpr` (stored or 1-hop relation). */
	const singleLabelSql = (c: Chain, model: string, rowExpr: string): string | null => {
		const info = cat.exposures.get(model)?.model;
		const rl = info?.record_label;
		if (info === undefined || rl === undefined) return null;
		if (rl.stored) return `(${rowExpr}) ->> ${c.p(RECORD_LABEL_COLUMN)}::text`;
		const program = label_expression(rl.expression);
		if ('error' in program) return null;
		const values = new Map<string, string>();
		for (const path of rl.paths) {
			const [field = path, ...tail] = path.split('.');
			const rel = info.one.get(field);
			if (tail.length === 0 || rel === undefined) {
				values.set(path, `(${rowExpr}) #> ARRAY[${path.split('.').map(literal).join(', ')}]`);
				continue;
			}
			const target = rel.targets[0];
			if (rel.targets.length !== 1 || target === undefined) return null;
			const targetJson = rowJsonOf(c, target, `(${rowExpr}) ->> ${literal(field)}`);
			values.set(path, `(${targetJson}) #> ARRAY[${tail.map(literal).join(', ')}]`);
		}
		const columns = [...values.values()].map((value, i) => `${value} AS p${i}`);
		const position = new Map([...values.keys()].map((path, i) => [path, `_lbl.p${i}`]));
		const expression = program.sql((path) => position.get(path) ?? "'null'::jsonb", true);
		const base = `(${label_text_sql(expression, `(SELECT ${columns.join(', ') || '1 AS unused'} OFFSET 0) _lbl`, true)})`;
		const subject = relationSubjectOf(model);
		if (subject === null) return base;
		const prefix = subject(c, rowExpr);
		return `(SELECT CASE WHEN _p IS NOT NULL AND _b IS NOT NULL AND position(_p in _b) = 0 THEN _p || ' · ' || _b ELSE coalesce(_b, _p) END FROM (SELECT ${prefix} AS _p, ${base} AS _b) _l)`;
	};
	/**
	 * The log entry `entry` with the record's label as this statement writes it (`allp`), else as it stands.
	 * For a multi-row request on a relation-labelled model, summarizes the distinct related subjects (e.g. "Ahmad, Siti +3").
	 */
	const labelled = (
		c: Chain,
		entry: LogEntry,
		model: string,
		record: string,
		bulk?: { readonly count: number; readonly deletedIds?: readonly string[] | undefined }
	) => {
		if (bulk !== undefined && bulk.count > 1) {
			const subject = relationSubjectOf(model);
			if (subject === null) return `${c.p(entry)}::jsonb`;
			const sourceSql =
				bulk.deletedIds !== undefined && bulk.deletedIds.length > 0
					? `SELECT ${subject(c, 'to_jsonb(t)')} AS s FROM ${q(table(model))} t WHERE t.id = ANY(ARRAY(SELECT x::${keyType(model)} FROM jsonb_array_elements_text(${c.p(bulk.deletedIds)}::jsonb) x))`
					: `SELECT ${subject(c, 'coalesce(p.n, p.o)')} AS s FROM allp p WHERE p.c = ${c.p(table(model))}::text AND p.cause IN ('direct', 'cascade')`;
			const summary = `(SELECT CASE WHEN array_length(vals, 1) IS NULL THEN NULL WHEN array_length(vals, 1) <= 2 THEN array_to_string(vals, ', ') ELSE array_to_string(vals[1:2], ', ') || ' +' || (array_length(vals, 1) - 2)::text END FROM (SELECT array_agg(DISTINCT s ORDER BY s) AS vals FROM (${sourceSql}) _raw WHERE s IS NOT NULL) _agg)`;
			return `${c.p(entry)}::jsonb || jsonb_strip_nulls(jsonb_build_object('summary', ${summary}))`;
		}
		if (cat.exposures.get(model)?.model.record_label === undefined) return `${c.p(entry)}::jsonb`;
		const rec = c.p(record);
		const rowExpr = rowJsonOf(c, model, `${rec}::text`);
		const labelExpr = singleLabelSql(c, model, rowExpr);
		if (labelExpr === null) return `${c.p(entry)}::jsonb`;
		return `${c.p(entry)}::jsonb || jsonb_strip_nulls(jsonb_build_object('label', ${labelExpr}))`;
	};
	const hasEffect = (a: Pick<Stored, 'model' | 'action'>) => m.exposures[a.model]?.[a.action]?.effect === true;
	const list = approvalList(m, db);
	/** The rows of its model a request holds: more than one names it by its verb and their count. */
	const heldRows = (a: Pick<Stored, 'model' | 'records'>) => a.records.filter((r) => r.model === a.model).length;
	const load = Effect.fn('Approvals.load')(function* (id: string) {
		if (!UUID_PATTERN.test(id)) return null;
		const rows = yield* db.rows(StoredRow, { text: `${STORED} WHERE id = $1::uuid`, params: [id] });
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
	 * turned approval alerts off (`fus_notification_preferences.approvals`) is not.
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
		// a step named by a message key reads as the workspace's catalogue says it
		const step = m.messages?.[params.stepName] ?? params.stepName;
		const verbCap = `${params.verb.charAt(0).toUpperCase()}${params.verb.slice(1)}`;
		const labelKey =
			m.messages?.[`models.${params.model}.label`] !== undefined
				? `models.${params.model}.label`
				: undefined;
		const singularKey =
			m.messages?.[`models.${params.model}.singular`] !== undefined
				? `models.${params.model}.singular`
				: undefined;
		const translateStep = m.messages?.[params.stepName] !== undefined || params.stepName === 'Approval';
		const title = `${c.p('Approval needed · ')}::text || ${display}`;
		const body =
			bulk !== undefined
				? `${c.p(`${step}: ${bulk} awaits your decision.`)}::text`
				: `${c.p(`${step}: ${params.verb} on `)}::text || ${display} || ' awaits your decision.'`;
		const fallbackSingleI18n: NoticeI18n = {
			title: {
				key: 'Approval needed · {item}',
				values: { item: singularKey ?? named },
				...(singularKey === undefined ? {} : { keys: ['item'] })
			},
			body: {
				key: '{step}: {verb} on {item} awaits your decision.',
				values: { step: params.stepName, verb: params.verb, item: singularKey ?? named },
				keys: [
					...(translateStep ? ['step'] : []),
					'verb',
					...(singularKey === undefined ? [] : ['item'])
				]
			},
			label: { key: 'Review approval' }
		};
		const singleBodyKeys = [...(translateStep ? ['step'] : []), 'verb'];
		const i18nSql =
			bulk !== undefined
				? `${c.p({
						title: {
							key: 'Approval needed · {verb} · {count} {model}',
							values: { verb: verbCap, count: params.rows, model: labelKey ?? caption },
							keys: ['verb', ...(labelKey === undefined ? [] : ['model'])]
						},
						body: {
							key: '{step}: {verb} · {count} {model} awaits your decision.',
							values: {
								step: params.stepName,
								verb: verbCap,
								count: params.rows,
								model: labelKey ?? caption
							},
							keys: [
								...(translateStep ? ['step'] : []),
								'verb',
								...(labelKey === undefined ? [] : ['model'])
							]
						},
						label: { key: 'Review approval' }
					} satisfies NoticeI18n)}::jsonb`
				: params.label !== undefined
					? `${c.p({
							title: { key: 'Approval needed · {item}', values: { item: params.label } },
							body: {
								key: '{step}: {verb} on {item} awaits your decision.',
								values: { step: params.stepName, verb: params.verb, item: params.label },
								keys: singleBodyKeys
							},
							label: { key: 'Review approval' }
						} satisfies NoticeI18n)}::jsonb`
					: params.labelSql !== undefined
						? `(CASE WHEN (${params.labelSql}) IS NOT NULL THEN jsonb_build_object(
	'title', jsonb_build_object('key', 'Approval needed · {item}', 'values', jsonb_build_object('item', ${params.labelSql})),
	'body', jsonb_build_object('key', '{step}: {verb} on {item} awaits your decision.', 'values', jsonb_build_object('step', ${c.p(params.stepName)}::text, 'verb', ${c.p(params.verb)}::text, 'item', ${params.labelSql}), 'keys', ${c.p(singleBodyKeys)}::jsonb),
	'label', '{"key":"Review approval"}'::jsonb
) ELSE ${c.p(fallbackSingleI18n)}::jsonb END)`
						: `${c.p(fallbackSingleI18n)}::jsonb`;
		const link =
			bulk !== undefined
				? { path: `/inbox?request=${params.request}`, label: 'Review approval' }
				: { model: params.model, id: params.record, label: 'Review approval' };
		noticePiece(
			c,
			name,
			`INSERT INTO sys_notification (id, recipient, member, title, body, link, once, attachments, at)
SELECT ${c.p(params.oncePrefix)} || ':' || u.id, (${ownRecipient(options.sms)} || jsonb_build_object('i18n', ${i18nSql})),
	u.id, ${title}, ${body}, ${c.p(link)}::jsonb,
	${c.p(params.oncePrefix)} || ':' || u.id, '[]'::jsonb, ${c.shared('now', params.now)}::timestamptz
FROM sys_user u
LEFT JOIN fus_notification_preferences p ON p.member = u.id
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
		route: ApprovalSnapshot,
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
			done: !OPEN.includes(next.status),
			request: a.id,
			records,
			requester: a.user,
			approvers: {
				teams: [...new Set(gates.flatMap((g) => g.teams))],
				users: [...new Set(gates.flatMap((g) => g.users))]
			}
		};
		const { visitor, ...writer } = writerOf(auth);
		const ids = records.map((record) => record.id);
		const run: QueuedRun = {
			automation: effectRun(a.model, a.action),
			input: { ids, changes: [], event },
			due_at: now,
			cause: 'effect',
			...(visitor
				? {
						trigger: {
							kind: 'system',
							cause: 'effect',
							model: a.model,
							verb: a.action,
							records: ids,
							visitor
						}
					}
				: {}),
			...writer
		};
		return [run];
	};
	/** A move whose effect would run past the chain depth is refused whole, as `runs/queue.ts` refuses a write's. */
	const refuseDeep = (c: Chain, runs: readonly QueuedRun[], when: string) => {
		if (runs.some((run) => run.depth > LIMITS.writeDepth)) c.assert('false', 'depth', EFFECT_DEPTH_MESSAGE, when);
	};
	/**
	 * Released rows use this statement's images first, including carried writes. Approval sends what its request changed;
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
						// history keeps only uuid-keyed records (`fus_history.record`): another key has none; each held record is
						// looked up by its key (`OFFSET 0` keeps the lookup), never by a join that may hash the whole table
						history = key === 'uuid' ? 'r.id::uuid' : 'NULL::uuid',
						// the record as the request found it; null where no history holds one (the request created it)
						past = `(SELECT jsonb_object_agg(p.key,p.value)
				 FROM (SELECT DISTINCT ON(e.key) e.key,e.value FROM fus_history h CROSS JOIN LATERAL jsonb_each(h.changes) e
				 WHERE h.collection = ${col} AND h.record = ${history} AND h.revision <= r.before ORDER BY e.key,h.revision DESC) p)`;
					return `SELECT ${col}::text AS c, r.id, coalesce(t.revision,
				(SELECT max(h.revision) FROM fus_history h WHERE h.collection = ${col} AND h.record = ${history}), r.before + 1) AS revision,
				CASE WHEN t.id IS NULL THEN 'delete' WHEN r.before IS NULL THEN 'create' ELSE 'update' END::text AS op,
				'direct'::text AS cause,
				CASE WHEN t.id IS NULL THEN coalesce(${past}, '{}'::jsonb) ELSE ${storedRowSql(cat, model, 't')} || ${past} END AS o,
				CASE WHEN t.id IS NULL THEN NULL::jsonb ELSE ${storedRowSql(cat, model, 't')} END AS n
			FROM jsonb_to_recordset(${c.p(records)}::jsonb) AS r(id text, before int)
			LEFT JOIN LATERAL (SELECT * FROM ${q(table(model))} t WHERE t.id = r.id::${key} OFFSET 0) t ON true
			WHERE (t.id IS NOT NULL OR r.before IS NOT NULL)
			AND r.id NOT IN (SELECT id FROM allp WHERE c = ${col})`;
				})
				.concat(
					`SELECT p.c,p.id,p.revision,p.op,p.cause,p.o,p.n FROM allp p
			WHERE p.cause IN ('direct','cascade')
			`
				)
				.join(' UNION ALL ')
		);
		syncOutboxPiece(m, c, now, new Set(Object.keys(m.models)), actor, source, options);
	};

	const hook: ApprovalHook = {
		route: Effect.fn('Approvals.route')(function* (act) {
			const graph = yield* teamGraph(db);
			const route = resolveRoute(act.flow, graph, m.messages);
			if ('kind' in route) return route;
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
			const requester = actor_ref(auth.actor),
				user = auth.preview?.by ?? actor_id(auth.actor);
			const quorumProblem = unsatisfiableQuorum(route, requester, user);
			if (quorumProblem !== undefined)
				return yield* Effect.fail(FuselageError.make('invalid_spec', 'admission', quorumProblem));
			const entry: LogEntry = {
				move: 'request',
				by: requester,
				at: b.now,
				from: null,
				to: 'Pending',
				step: 0,
				reason: null
			};
			const shown = face(route, { status: 'Pending', step: 0 });
			const runs = approvalEffects(
				{ id: request_id, model: act.model, user, action: act.action },
				route,
				'request',
				{ status: 'Pending', step: 0 },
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
	LEFT JOIN LATERAL (SELECT t.revision FROM ${q(table(act.model))} t WHERE t.id = r.id::${key} OFFSET 0) t ON true WHERE t.revision IS DISTINCT FROM r.before)`,
							'conflict',
							JSON.stringify({ model: act.model, ids: deletes.map((d) => d.id) })
						);
					const records =
						deletes.length > 0
							? `${c.p(deletes)}::jsonb`
							: `(SELECT coalesce(jsonb_agg(e), '[]'::jsonb) FROM (
			SELECT jsonb_build_object('collection', ${col}::text, 'id', ${rec}::text, 'op', 'update', 'before', (SELECT revision FROM ${q(table(act.model))} WHERE id = ${rec}::text::${key}))
				AS e WHERE NOT EXISTS (SELECT 1 FROM allp WHERE c = ${col} AND id = ${rec} AND cause IN ('direct', 'cascade'))
			UNION ALL SELECT ${checkpoint('x')} FROM (SELECT DISTINCT ON (c, id) * FROM allp WHERE cause IN ('direct', 'cascade')) x) s)`;
					capturePiece(c,
						'ap_state',
						'fus_approvals',
						`INSERT INTO fus_approvals (id, state, step, collection, record, action, requestor, requestor_user, route, records, log, at)
	SELECT ${c.p(request_id)}::uuid, 'Pending', 0, ${col}, ${rec}, ${c.p(act.verb)}, ${c.p(requester)}, ${c.p(user)}, ${c.p(route)}::jsonb,
		${records},
		jsonb_build_array(${labelled(c, entry, act.model, act.record, { count: act.records.length, deletedIds: deletes.length > 0 ? deletes.map((d) => d.id) : undefined })}), ${c.p(b.now)}::timestamptz
	WHERE ${GATED}${held === null ? '' : ` AND NOT EXISTS (SELECT 1 FROM ${held})`} ON CONFLICT (id) DO NOTHING`,
						{ returning: 'id,records,log' }
					);
					capturePiece(c,
						'ap_request',
						'approval_request',
						`INSERT INTO approval_request (id, model, record, action, requester, status, step, steps, step_names, approver_teams,
		approver_users, superseder_teams, created_at)
	SELECT id, ${col}, ${rec}, ${c.p(act.action)}, ${c.p(user ?? requester)}, 'Pending', 0, ${c.p(shown.steps)}::int, ${c.p(shown.names)}::jsonb, ${c.p(shown.teams)}::jsonb,
		${c.p(shown.users)}::jsonb, ${c.p(shown.superseders)}::jsonb, ${c.p(b.now)}::timestamptz FROM ap_state`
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
			const routeBase = act.flow === null ? a.route : resolveRoute(act.flow, graph, m.messages);
			if ('kind' in routeBase) return routeBase;
			const unknown = unknownTeam(graph, routeBase);
			if (unknown !== undefined)
				return yield* Effect.fail(
					FuselageError.make(
						'invalid_spec',
						'admission',
						`The approval flow names the team '${unknown}', which this workspace does not have.`
					)
				);
			const quorumProblem = unsatisfiableQuorum(routeBase, a.requester, a.user);
			if (quorumProblem !== undefined)
				return yield* Effect.fail(FuselageError.make('invalid_spec', 'admission', quorumProblem));
			// the same steps resume where changes were requested; changed steps restart at the first
			const next: Step = { status: 'Pending', step: sameFlow(a.route, routeBase) ? a.step : 0 };
			// truncate priorStepSigners to steps strictly below `next.step`, and always clear current-step gate signers
			const keptPrior = (a.route.__fuselagePriorSigners ?? []).filter((p) => p.step < next.step);
			const route: StoredSnapshot = {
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
				to: next.status,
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
						`UPDATE fus_approvals a SET state = ${c.p(next.status)}, step = ${c.p(next.step)}::int, route = ${c.p(route)}::jsonb,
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
						`UPDATE approval_request SET status = ${c.p(next.status)}, step = ${c.p(next.step)}::int, steps = ${c.p(shown.steps)}::int,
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
		if (move === 'withdraw' && a.status === 'Withdrawn' && roles.has('requester'))
			return { kind: 'decided', request_id: a.id, status: a.status, skipped: [] };
		const t = transition(a, a.route.steps.length, move, roles, reason);
		if ('refused' in t)
			return t.refused === 'forbidden'
				? refused('forbidden', t.message)
				: refused('invalid_input', t.message, t.refused === 'reason' ? 'reason' : undefined);
		// Compare only after admission. The ID survives a resubmission and the step can be unchanged.
		if (x.revision !== undefined && x.revision !== a.revision) return conflict(a.id);
		const readGuards =
			move === 'approve' || move === 'supersede' ? a.route.__fuselageReadGuards : undefined;
		// the commit checks that what an automation read to prepare the request still reads the same; a later release may
		// have dropped what it read
		if (
			readGuards !== undefined &&
			readGuards.sourceEpoch !== options.sourceEpoch &&
			!(yield* still_reads(db, readGuards))
		)
			return refused(
				'source_changed',
				'What this request was prepared from no longer exists in this release. Reject it and start a fresh request.'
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
				next = { status: 'Pending', step: a.step };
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
			open = OPEN.includes(next.status),
			stands = next.status === 'Approved' || next.status === 'Superseded',
			stepAdvanced = move === 'approve' && next.status === 'Pending' && next.step !== a.step;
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
		const lost = plan.skipped.find(({ field, reason }) => field === '*' && reason !== 'modelRemoved');
		if (lost !== undefined)
			return refused(
				'invalid_input',
				`An approval checkpoint cannot be restored (${lost.model} ${lost.id}: ${lost.reason}). The request and its records remain held.`
			);
		// a held delete is performed by the decision that approves it, in its one commit (write/act.ts `plan` deferred it)
		const deletes = a.records.filter((r) => r.op === 'delete' && cat.models.has(r.model));
		const skipped = stands
			? a.records.filter((r) => r.op === 'delete' && !cat.models.has(r.model)).map(modelRemoved)
			: plan.skipped;
		// the held records of each dynamic-zone cron's model, whose live zones arm their crons (`armTimers`) once it stands
		const zoned = stands
			? compileTimers(m).dynamicCrons.flatMap((dc) => {
					const ids = a.records.filter((r) => r.model === dc.model && r.op !== 'delete').map((r) => r.id);
					return ids.length === 0 ? [] : [{ dc, ids }];
				})
			: [];
		// no read here waits on another: `on_approved` asks the guest while the rest cross as one round trip
		const own = yield* coalescing(db);
		const reads: ApprovalReads = { tables: new Set(), fingerprints: [] };
		const [approved, live, images, zones] = yield* Effect.all(
			[
				// what the approved write carries `on_approved` commits in this statement, or the decision does not stand
				stands && options.approved !== undefined ? options.approved(a, auth, b, reads) : Effect.succeed([]),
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
			from: a.status,
			to: next.status,
			step: a.step,
			reason: reason === '' ? null : reason,
			...(edge.rollback === true ? { rolled_back: plan.rolled_back } : {}),
			...(edge.rollback === true || skipped.length > 0 ? { skipped } : {})
		};
		// the decision that makes the held change stand calls the verb's effect, and so does a step's approval handing the
		// request to the next step (`done: false`, `approvers` the next step's); partial quorums, changes asked, reject and withdraw do not
		const runs = stands || stepAdvanced ? approvalEffects(a, nextRoute, move, next, images, now, auth) : [];
		const refreshKey = `approval:${a.id}:${a.log.length}`;
		// the requester hears of a decision someone else took on their request: changes asked, approved or rejected.
		// It reaches them by email too: a request sent back waits on them, and nobody else chases it
		const told = DECIDED[next.status];
		const label = a.log.findLast((e) => e.label !== undefined)?.label;
		const notice: NoticeInsert[] =
			told === undefined || a.user === null || by === a.requester
				? []
				: [{
						id: `${refreshKey}:requester`,
						to: [{ user: a.user }],
						via: [],
						email: true,
						title: label === undefined ? told : `${told} · ${label}`,
						body: reason === '' ? null : reason,
						link: { model: a.model, id: a.record },
						i18n: {
							title:
								label === undefined
									? { key: told }
									: { key: `${told} · {item}`, values: { item: label } }
						},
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
					// Even a callback returning no writes may have allowed this decision based on a read.
					fingerprintAsserts(c, reads.fingerprints);
					// every record the rollback read still as it read it (null: still absent), one check per model
					for (const [model, seen] of Map.groupBy(plan.observations, (observation) => observation.model)) {
						const moved = `SELECT o.id FROM jsonb_to_recordset(${c.p(seen.map(({ id, revision }) => ({ id, revision })))}::jsonb) AS o(id text, revision int)
	LEFT JOIN LATERAL (SELECT t.revision FROM ${q(table(model))} t WHERE t.id = o.id::${keyType(model)} OFFSET 0) t ON true WHERE t.revision IS DISTINCT FROM o.revision`;
						c.assertWith(
							`NOT EXISTS (${moved})`,
							'conflict',
							`(SELECT jsonb_build_object('model', ${c.p(model)}::text, 'ids', jsonb_agg(m.id))::text FROM (${moved}) m)`
						);
					}
					// the request as loaded, locked: a concurrent move on it waits, then finds it moved
					c.cte(
						'ap_authorize',
						`SELECT id FROM fus_approvals WHERE id = ${c.p(a.id)}::uuid AND state = ${c.p(a.status)} AND step = ${c.p(a.step)}::int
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
					`UPDATE fus_approvals SET state = ${c.p(next.status)}, step = ${c.p(next.step)}::int, log = log || jsonb_build_array(${c.p(entry)}::jsonb),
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
					`UPDATE approval_request SET status = ${c.p(next.status)}, step = ${c.p(next.step)}::int,
	approver_teams = ${c.p(shown.teams)}::jsonb, approver_users = ${c.p(shown.users)}::jsonb, superseder_teams = ${c.p(shown.superseders)}::jsonb,
	closed_at = ${c.p(open ? null : now)}::timestamptz, closed_by = ${c.p(open ? null : by)}, revision = revision + 1 WHERE id IN (SELECT id FROM up) AND revision = ${c.p(a.revision)}::int`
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
					'(SELECT count(*) FROM pr) = 1',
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
				...reads.tables,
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
				cat,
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
		return { kind: 'decided', request_id: a.id, status: next.status, skipped };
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
 * (`ctx.approving`), in the same bounded chunks as the original act, and their answers planned as acts (carried by that model: straight to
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
	b: Bindings,
	reads: ApprovalReads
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
		const paths = verb === 'delete' ? [] : Object.keys(m.exposures[a.model]?.[verb]?.columns ?? {});
		const select = treeSelect(cat, paths, a.model, a.model);
		for (const table of readTargets(cat, { kind: 'get', model: a.model, id: '', select })) reads.tables.add(table);
		const heldRows = fingerprinting(db);
		// a held delete's rows still stand: the decision deletes them, asking with each as it now is
		const rows = verb === 'delete'
			? (yield* wireRows(heldRows.db, cat, a.model, ids, b)).flatMap((row) => row === null ? [] : [{ before: row, set: {}, after: null }])
			: (yield* storedTrees(heldRows.db, m, cat, a.model, ids, b, paths)).flatMap((row) =>
					row === null ? [] : [{ before: verb === 'create' ? null : row, set: verb === 'create' ? row : {}, after: row }]);
		reads.fingerprints.push(...heldRows.fingerprints());
		// A held write can be much larger than a single callback read. Use the same
		// per-invocation budget as preparation. No carried writes run until every chunk agrees.
		const writes: CarriedWrite[] = [];
		const prefix = `approval:${a.id}:${a.log.length}:${verb}`;
		for (let offset = 0; offset < rows.length; offset += LIMITS.writeChunk) {
			const input = rows.slice(offset, offset + LIMITS.writeChunk);
			const seed = offset === 0 ? prefix : `${prefix}:${offset / LIMITS.writeChunk}`;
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
			for (const table of bridge.tables()) reads.tables.add(table);
			reads.fingerprints.push(...bridge.fingerprints());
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
			if (verb === 'delete') writes.push(...answer.with);
			writes.push(...answer.on_approved);
		}
		return writes;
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
			approved: (request, authority, bindings, reads) =>
				approvedWrites(manifest, db, guest, request, authority, bindings, reads),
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
