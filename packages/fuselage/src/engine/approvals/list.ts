// The approval requests a caller may see, as their views (`approvals.list`, and the live `approvals` read).
import { Clock, Effect, Schema } from 'effect';
import { DEFAULT_QUERY, literal, q, SYSTEM_COLUMN_SET } from '@norbital-ai/store';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
import type { Json } from '../../decl/values.ts';
import {
	ApprovalLogFields,
	ApprovalStatus,
	ApprovalVerbSchema,
	type ApprovalView
} from '../../protocol/approval-view.ts';
import { actor_ref } from '../access/actor.ts';
import { catalog_of } from '../access/pred.ts';
import type { Authority } from '../contracts.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { teamGraph } from '../identity/graph.ts';
import { memberTeams } from '../identity/teams.ts';
import type { EngineManifest } from '../manifest.ts';
import type { ApprovalFilter } from '../../protocol/reads.ts';
import type { Readable } from '../services.ts';
import { k } from '../write/shared.ts';
import { decisionsFor } from './machine.kernel.ts';
import { isExactRequester, participant, rolesOf } from './route.ts';
import { Checkpoint, stepGates, StoredSnapshot } from './snapshot.ts';
import { gates_sql, open_sql, record_op_sql, step_sql } from './sql.ts';

export const LogEntry = Schema.Struct({
	...ApprovalLogFields,
	by: Schema.String
});
export type LogEntry = typeof LogEntry.Type;
export const StoredRow = Schema.Struct({
	revision: Schema.Int,
	id: Schema.String,
	status: ApprovalStatus,
	step: Schema.Number,
	requester: Schema.String,
	user: Schema.NullOr(Schema.String),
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
export type Stored = Omit<typeof StoredRow.Type, 'at_text'> & { at: typeof StoredRow.Type.at_text };
/** A stored request as the engine holds it. */
export const toStored = ({ at_text, ...stored }: typeof StoredRow.Type): Stored => ({
	...stored,
	at: new Date(at_text).toISOString()
});
/**
 * Selects stored requests (`StoredRow`). `fus_approvals` is a ledger no migration may write, so its columns keep the
 * names they were created with (`state`, `collection`, `requestor`); every read of it gives them the engine's.
 */
export const STORED = `SELECT id::text AS id,
		(SELECT revision FROM approval_request WHERE id = fus_approvals.id) AS revision, state AS status, step, requestor AS requester, requestor_user AS "user", route, collection AS model, record,
		${record_op_sql('fus_approvals')} AS action, action AS verb, records, log, to_json(at)#>>'{}' AS at_text FROM fus_approvals`;

/** Each request of `filter` the caller may see: their own, one they decide or decided, or one whose record they read. */
export function approvalList(m: EngineManifest, db: TenantDbShape) {
	const cat = catalog_of(m);
	const table = (model: string) => cat.exposures.get(model)?.model.name ?? model;
	const keyType = (model: string) => cat.models.get(model)?.fields.get('id')?.pg ?? 'text';
	/** The fields of `model` the viewer reads: their granted queries' own layer, and the default query a participant reads. */
	const readFields = (
		auth: Authority,
		model: string,
		participating: boolean
	): 'all' | ReadonlySet<string> => {
		if (auth.admin) return 'all';
		const fields = new Set<string>();
		const queries = new Set([
			...Object.keys(auth.models[model]?.read ?? {}),
			...(participating ? [DEFAULT_QUERY] : [])
		]);
		for (const query of queries) {
			const layer = m.exposures[model]?.queries[query]?.[model]?.fields;
			if (layer === 'all') return 'all';
			for (const field of layer ?? []) fields.add(field);
		}
		return fields;
	};
	const Changed = Schema.Struct({
		request: Schema.String,
		op: Schema.Literals(['update', 'delete']),
		model: Schema.String,
		id: Schema.String,
		column: Schema.String,
		before: Schema.Json,
		after: Schema.Json
	});
	/**
	 * What each held update changed and what each row taken out with one held, keyed by request and row: every field whose
	 * checkpoint value (what rejection restores) differs from the row as it stands, of the fields the viewer reads. What
	 * the model computes is left out of an update, since the fields behind it say it. One read for every request.
	 */
	const heldChanges = Effect.fn('Approvals.heldChanges')(function* (
		requests: readonly Stored[],
		auth: Authority
	) {
		const out = new Map<string, { field: string; before: Json; after: Json }[]>();
		const held = (a: Stored) =>
			a.records.filter((r) => r.op !== 'create' && cat.models.has(r.model));
		const changing = requests.filter((a) => held(a).length > 0);
		const own = new Map(
			[...new Set(changing.flatMap((a) => held(a).map((r) => r.model)))].map(
				(model) =>
					[
						model,
						[...(cat.models.get(model)?.fields.values() ?? [])].filter(
							(f) => !SYSTEM_COLUMN_SET.has(f.name)
						)
					] as const
			)
		);
		if (own.size === 0) return out;
		const params: string[] = [JSON.stringify(changing.map((a) => a.id))];
		const arms = [...own].map(([model, fields]) => {
			params.push(
				JSON.stringify(fields.map((f) => f.column)),
				JSON.stringify(fields.filter((f) => f.pg === 'numeric').map((f) => f.column))
			);
			const columns = `$${params.length - 1}::jsonb`,
				texts = `$${params.length}::jsonb`;
			// a decimal crosses as text, as a read gives it
			return `SELECT a.id::text AS request, r ->> 'op' AS op, ${literal(model)}::text AS model, r ->> 'id' AS id, e.key AS column,
		CASE WHEN ${texts} ? e.key THEN to_jsonb(e.value #>> '{}') ELSE e.value END AS before,
		CASE WHEN ${texts} ? e.key THEN to_jsonb(now.value #>> '{}') ELSE now.value END AS after
	FROM fus_approvals a CROSS JOIN LATERAL jsonb_array_elements(a.records) r
	LEFT JOIN ${q(table(model))} t ON t.id = (r ->> 'id')::${keyType(model)} AND r ->> 'op' = 'update'
	CROSS JOIN LATERAL jsonb_each(r -> 'o') e
	CROSS JOIN LATERAL (SELECT coalesce(to_jsonb(t) -> e.key, 'null') AS value) now
	WHERE a.id = ANY(ARRAY(SELECT x::uuid FROM jsonb_array_elements_text($1::jsonb) x))
		AND r ->> 'collection' = ${literal(model)} AND (r ->> 'op' = 'delete' OR t.id IS NOT NULL) AND jsonb_typeof(r -> 'o') = 'object'
		AND ${columns} ? e.key AND e.value IS DISTINCT FROM now.value`;
		});
		const rows = yield* db.rows(Changed, { text: arms.join('\nUNION ALL\n'), params });
		const byId = new Map(changing.map((a) => [a.id, a]));
		const reads = new Map<string, 'all' | ReadonlySet<string>>();
		for (const row of rows) {
			const a = byId.get(row.request);
			const info = own.get(row.model)?.find((f) => f.column === row.column);
			if (a === undefined || info === undefined) continue;
			if (row.op === 'update' && (info.computed === true || info.derived === true)) continue;
			const field = info.name;
			const scope = k(a.id, row.model);
			const readable = reads.get(scope) ?? readFields(auth, row.model, participant(a, auth));
			reads.set(scope, readable);
			if (readable !== 'all' && !readable.has(field)) continue;
			const at = k(a.id, k(row.model, row.id));
			out.set(at, [...(out.get(at) ?? []), { field, before: row.before, after: row.after }]);
		}
		return out;
	});

	return Effect.fn('Approvals.list')(function* (
		filter: ApprovalFilter,
		auth: Authority,
		readable: Readable
	) {
		const validIds =
			filter.ids === undefined ? undefined : filter.ids.filter((id) => UUID_PATTERN.test(id));
		if (validIds !== undefined && validIds.length === 0) return [];
		const me = actor_ref(auth.actor);
		const pageSize = filter.limit ?? 200;
		const seen: Stored[] = [];
		let before: string | null = null;
		// A page counts visible requests. Resume at the exact database timestamp and sequence of
		// the last candidate, including when a whole page was private to someone else.
		while (seen.length < pageSize) {
			const rows: readonly (typeof StoredRow.Type)[] = yield* db.rows(StoredRow, {
				text: `${STORED}
				WHERE ($1::jsonb IS NULL OR id = ANY(ARRAY(SELECT x::uuid FROM jsonb_array_elements_text($1::jsonb) x)))
					AND (($2::text IS NULL OR collection = $2) AND ($3::jsonb IS NULL OR record IN (SELECT jsonb_array_elements_text($3::jsonb)))
						OR EXISTS (SELECT 1 FROM jsonb_array_elements(records) r WHERE ($2::text IS NULL OR r->>'collection' = $2)
							AND ($3::jsonb IS NULL OR r->>'id' IN (SELECT jsonb_array_elements_text($3::jsonb)))))
					AND ($4 OR ${open_sql('state')})
					AND ($5::uuid IS NULL OR (at, seq) < (SELECT at, seq FROM fus_approvals WHERE id = $5))
				ORDER BY at DESC, seq DESC LIMIT ${pageSize}`,
				params: [
					validIds === undefined ? null : JSON.stringify(validIds),
					filter.model ?? null,
					filter.records === undefined ? null : JSON.stringify(filter.records),
					filter.all === true,
					before
				]
			});
			const candidates = rows.map(toStored);
			const asked = candidates.filter(
				(a) =>
					!participant(a, auth) && a.requester !== me && !a.log.some((entry) => entry.by === me)
			);
			const read =
				asked.length === 0 ? [] : yield* readable(asked.map((a) => [a.model, a.record] as const));
			const hidden = new Set(asked.filter((_, index) => read[index] !== true));
			for (const candidate of candidates) {
				if (!hidden.has(candidate)) seen.push(candidate);
				if (seen.length === pageSize) break;
			}
			const last = candidates.at(-1);
			if (candidates.length < pageSize || !last) break;
			before = last.id;
		}
		// a pending step no active member but the requester may decide: shown, never refused after the fact
		const pending = seen
			.filter((a) => a.status === 'Pending' && UUID_PATTERN.test(a.id))
			.map((a) => a.id);
		const stalled = new Set(
			pending.length === 0
				? []
				: (yield* db.rows(Schema.Struct({ id: Schema.String }), {
						text: `SELECT a.id::text AS id FROM fus_approvals a
							WHERE a.id = ANY(ARRAY(SELECT x::uuid FROM jsonb_array_elements_text($1::jsonb) x)) AND NOT EXISTS (
								SELECT 1 FROM sys_user u WHERE u.active AND u.kind <> 'anonymous'
								AND 'member:' || u.id <> a.requestor AND u.id::text IS DISTINCT FROM a.requestor_user
								AND EXISTS (SELECT 1 FROM jsonb_array_elements(${gates_sql(step_sql('a'))}) AS gate(g)
									WHERE g -> 'users' ? u.id::text OR g -> 'teams' ?| ${memberTeams(m.workspace, '$2')}))`,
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
					...[a.requester, ...a.log.map((d) => d.by)]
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
		const who = (ref: string): ApprovalView['requester'] => ({
			ref,
			name: ref.startsWith(member) ? (name.get(ref.slice(member.length)) ?? null) : null
		});
		const changes = yield* heldChanges(seen, auth);
		const graph = yield* teamGraph(db);
		return seen.map((a): ApprovalView => ({
			id: a.id,
			revision: a.revision,
			model: a.model,
			record: a.record,
			action: a.verb,
			label: a.log.findLast((entry) => entry.label !== undefined)?.label ?? null,
			...(a.log.some((entry) => entry.summary !== undefined)
				? { summary: a.log.findLast((entry) => entry.summary !== undefined)?.summary ?? null }
				: {}),
			at: a.at,
			status: a.status,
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
				].map((id) => [
					id,
					(Object.hasOwn(graph.teams, id) ? graph.teams[id]?.name : undefined) ?? id
				])
			),
			user_names: Object.fromEntries(
				[...new Set(a.route.steps.flatMap((s) => stepGates(s).flatMap((g) => g.users)))].map(
					(id) => [id, name.get(id) ?? id]
				)
			),
			requester: who(a.requester),
			log: a.log.map(({ by, ...entry }) => ({ ...entry, by: who(by) })),
			records: a.records.map(({ model, id, op, rebased }) => {
				const changed = changes.get(k(a.id, k(model, id))) ?? (op === 'update' ? [] : undefined);
				return {
					model,
					id,
					op,
					...(rebased === true ? { rebased: true as const } : {}),
					...(changed === undefined ? {} : { changes: changed })
				};
			}),
			moves: decisionsFor(a.status, rolesOf(a, auth)),
			mine: isExactRequester(a, auth),
			participant: participant(a, auth),
			stalled: stalled.has(a.id)
		}));
	});
}
