// The approval requests a caller may see, as their views (`approvals.list`, and the live `approvals` read).
import { Clock, Effect, Schema } from 'effect';
import { DEFAULT_QUERY, SYSTEM_COLUMN_SET } from '@norbital-ai/store';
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
import type { EngineManifest } from '../manifest.ts';
import type { ApprovalFilter } from '../../protocol/reads.ts';
import type { Readable } from '../services.ts';
import { k } from '../write/shared.ts';
import {
	heldChangesSql,
	namesSql,
	recordedChangesSql,
	requestsSql,
	stalledSql
} from './list.sql.ts';
import { decisionsFor, OPEN } from './machine.kernel.ts';
import { answerable, isExactRequester, participant, rolesOf, seesHeld, tookPart } from './route.ts';
import { Checkpoint, stepGates, StoredSnapshot } from './snapshot.ts';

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
	requester_active: Schema.Boolean,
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

/** When what `me` last acted on was asked for: the request or resubmission their last entry in its log follows, or is. */
const actedOn = ({ log, at }: Stored, me: string): string =>
	log
		.slice(0, log.findLastIndex((entry) => entry.by === me) + 1)
		.findLast(({ move }) => move === 'request' || move === 'resubmit')?.at ?? at;

/** Each request of `filter` the caller may see: their own, one they decide or decided, or one whose record they read. */
export function approvalList(m: EngineManifest, db: TenantDbShape) {
	const cat = catalog_of(m);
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
	 * the model computes is left out of an update, since the fields behind it say it. Who took part in a request that has
	 * closed is told the changes they acted on, from its checkpoint and its own writes in the history: its rows may be
	 * gone since, changed, or theirs to read no more. One read for the requests of either kind.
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
		const me = actor_ref(auth.actor);
		const { recorded = [], live = [] } = Object.groupBy(changing, (a) =>
			!OPEN.includes(a.status) && tookPart(a, auth) ? 'recorded' : 'live'
		);
		const rows = [
			...(live.length === 0
				? []
				: yield* db.rows(
						Changed,
						heldChangesSql(
							cat,
							live.map((a) => a.id),
							own
						)
					)),
			...(recorded.length === 0
				? []
				: yield* db.rows(
						Changed,
						recordedChangesSql(
							recorded.map((a) => ({ id: a.id, until: actedOn(a, me) })),
							own
						)
					))
		];
		const byId = new Map(changing.map((a) => [a.id, a]));
		const allowedRecords = new Map(
			changing.map((a) => [a.id, new Set(a.records.map((r) => k(r.model, r.id)))])
		);
		const reads = new Map<string, 'all' | ReadonlySet<string>>();
		for (const row of rows) {
			const a = byId.get(row.request);
			const info = own.get(row.model)?.find((f) => f.column === row.column);
			if (a === undefined || info === undefined) continue;
			if (!allowedRecords.get(a.id)?.has(k(row.model, row.id))) continue;
			if (row.op === 'update' && (info.computed === true || info.derived === true)) continue;
			const field = info.name;
			const scope = k(a.id, row.model);
			const readable = reads.get(scope) ?? readFields(auth, row.model, seesHeld(a, auth));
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
		const pageSize = filter.limit ?? 200;
		const seen: Stored[] = [];
		const knownReadable = new Map<string, boolean>();
		let before: string | null = null;
		// A page counts visible requests. Resume at the exact database timestamp and sequence of
		// the last candidate, including when a whole page was private to someone else.
		while (seen.length < pageSize) {
			const rows: readonly (typeof StoredRow.Type)[] = yield* db.rows(
				StoredRow,
				requestsSql({ ...filter, ids: validIds }, before, pageSize)
			);
			const candidates = rows.map(toStored);
			const asked = candidates.filter((a) => !participant(a, auth) && !tookPart(a, auth));
			const read =
				asked.length === 0 ? [] : yield* readable(asked.map((a) => [a.model, a.record] as const));
			asked.forEach((a, index) => {
				knownReadable.set(k(a.model, a.record), read[index] === true);
			});
			const hidden = new Set(asked.filter((_, index) => read[index] !== true));
			for (const candidate of candidates) {
				if (!hidden.has(candidate)) seen.push(candidate);
				if (seen.length === pageSize) break;
			}
			const last = candidates.at(-1);
			if (candidates.length < pageSize || !last) break;
			before = last.id;
		}
		// Anyone but an administrator and who sees all a request holds (`seesHeld`) is shown the rows of it they may read.
		const extraRefs: (readonly [string, string])[] = [];
		const queuedRefs = new Set<string>();
		if (!auth.admin) {
			for (const a of seen) {
				if (seesHeld(a, auth)) continue;
				for (const r of a.records) {
					const refKey = k(r.model, r.id);
					if (knownReadable.has(refKey) || queuedRefs.has(refKey)) continue;
					queuedRefs.add(refKey);
					extraRefs.push([r.model, r.id]);
				}
			}
		}
		if (extraRefs.length > 0) {
			const extraRead = yield* readable(extraRefs);
			extraRefs.forEach(([model, id], index) => {
				knownReadable.set(k(model, id), extraRead[index] === true);
			});
		}
		const visible = seen.map((a) =>
			auth.admin || seesHeld(a, auth)
				? a
				: { ...a, records: a.records.filter((r) => knownReadable.get(k(r.model, r.id)) === true) }
		);
		// a pending step no active member but the requester may decide: shown, never refused after the fact
		const pending = seen
			.filter((a) => a.status === 'Pending' && UUID_PATTERN.test(a.id))
			.map((a) => a.id);
		const stalled = new Set(
			pending.length === 0
				? []
				: (yield* db.rows(
						Schema.Struct({ id: Schema.String }),
						stalledSql(
							m.workspace,
							pending,
							m.workspace.memberships === undefined
								? null
								: new Date(yield* Clock.currentTimeMillis).toISOString()
						)
					)).map((row) => row.id)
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
				: yield* db.rows(
						Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) }),
						namesSql(ids)
					);
		const name = new Map(names.map((n) => [n.id, n.name]));
		const who = (ref: string): ApprovalView['requester'] => ({
			ref,
			name: ref.startsWith(member) ? (name.get(ref.slice(member.length)) ?? null) : null
		});
		const changes = yield* heldChanges(visible, auth);
		const graph = yield* teamGraph(db);
		return visible.map((a): ApprovalView => ({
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
			moves: decisionsFor(a.status, rolesOf(a, auth), answerable(a)),
			mine: isExactRequester(a, auth),
			participant: participant(a, auth),
			stalled: stalled.has(a.id)
		}));
	});
}
