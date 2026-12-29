import { actor_ref } from '../access/actor.ts';
import { Effect, Result, Schema } from 'effect';
import { ApprovalStatus, ApprovalVerbSchema } from '../../protocol/approval-view.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type { Sql } from '@norbital-ai/host-api';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { Authority, RowData } from '../contracts.ts';

import { canApprove, canSupersede, isExactRequester, rolesOf } from './route.ts';
import { StoredSnapshot } from './snapshot.ts';
import { decisionsFor } from './machine.kernel.ts';
import { open_sql } from './sql.ts';

/**
 * A request in the caller's inbox: what it holds (its act's verb and how many rows of its model) and its label snapshot,
 * its status at `step` of its named `steps`, who asked, and the decisions the caller may take now (machine.ts). Open
 * requests the caller may decide or made, and the decided requests the caller made or decided. Saving the record in
 * ChangesRequested resubmits it.
 */
export type InboxRequest = Omit<typeof Open.Type, 'user' | 'route' | 'decided'> & {
	steps: typeof Open.Type.route.steps;
	mine: boolean;
	canDecide: boolean;
	canSupersede: boolean;
	moves: Readonly<ReturnType<typeof decisionsFor>>;
};

const PAGE = 200;
// Keep the first page in the caller's batch. Resume only if eligibility left room.
export const inboxSql = (auth: Authority, before: string | null = null): Sql => ({
	text: `SELECT a.id::text AS id, p.revision, a.state AS status, a.collection AS model, a.record, a.action,
	(SELECT count(*) FROM jsonb_array_elements(a.records) r WHERE r ->> 'collection' = a.collection)::int AS rows,
	a.requestor AS requester, a.requestor_user AS "user", a.step, a.route, a.at::text AS at,
	coalesce(u.name, u.email, a.requestor) AS by,
	(SELECT e ->> 'label' FROM jsonb_array_elements(a.log) WITH ORDINALITY x(e, n) WHERE e ? 'label' ORDER BY n DESC LIMIT 1) AS label,
	(SELECT e ->> 'summary' FROM jsonb_array_elements(a.log) WITH ORDINALITY x(e, n) WHERE e ? 'summary' ORDER BY n DESC LIMIT 1) AS summary,
	a.log @> jsonb_build_array(jsonb_build_object('by', $1::text)) AS decided
	FROM fus_approvals a JOIN approval_request p ON p.id = a.id LEFT JOIN sys_user u ON u.id = a.requestor_user
	WHERE (${open_sql('a.state')} OR a.requestor = $1 OR a.log @> jsonb_build_array(jsonb_build_object('by', $1::text)))
	AND ($2::uuid IS NULL OR (a.at, a.seq) < (SELECT at, seq FROM fus_approvals WHERE id = $2))
	ORDER BY a.at DESC, a.seq DESC LIMIT ${PAGE}`,
	params: [actor_ref(auth.actor), before]
});
const Open = Schema.Struct({
	revision: Schema.Int,
	id: Schema.String,
	status: ApprovalStatus,
	model: Schema.String,
	record: Schema.String,
	action: ApprovalVerbSchema,
	rows: Schema.Int,
	requester: Schema.String,
	user: Schema.NullOr(Schema.String),
	step: Schema.Number,
	route: StoredSnapshot,
	at: Schema.String,
	by: Schema.String,
	label: Schema.NullOr(Schema.String),
	summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
	decided: Schema.Boolean
});
const decodeOpen = Schema.decodeUnknownResult(Open);
export function inboxRequests(rows: readonly RowData[], auth: Authority): InboxRequest[] {
	const actor = auth.actor;
	if (actor.kind !== 'member' || actor.external) return [];
	const requests: InboxRequest[] = [];
	for (const raw of rows) {
		const decoded = decodeOpen(raw);
		if (Result.isFailure(decoded))
			throw FuselageError.make(
				'corrupt',
				'decode',
				`The stored approval inbox row failed to decode: ${decoded.failure.message}`,
				decoded.failure
			);
		const row = decoded.success;
		const moves = decisionsFor(row.status, rolesOf(row, auth));
		const mine = isExactRequester(row, auth);
		if (moves.length === 0 && !mine && !row.decided) continue;
		requests.push({
			id: row.id,
			revision: row.revision,
			model: row.model,
			record: row.record,
			action: row.action,
			rows: row.rows,
			label: row.label,
			...(row.summary != null ? { summary: row.summary } : {}),
			status: row.status,
			step: row.step,
			steps: row.route.steps,
			at: row.at,
			requester: row.requester,
			by: row.by,
			mine,
			canDecide: row.status === 'Pending' && canApprove(row, auth),
			canSupersede: row.status === 'Pending' && canSupersede(row, auth),
			moves
		});
		if (requests.length === PAGE) break;
	}
	return requests;
}

export const visibleRequests = Effect.fn('Approvals.inbox')(function* (
	db: Pick<TenantDbShape, 'read'>,
	auth: Authority,
	first: readonly RowData[]
) {
	if (auth.actor.kind !== 'member' || auth.actor.external) return [];
	const requests = inboxRequests(first, auth);
	let rows = first;
	while (rows.length === PAGE && requests.length < PAGE) {
		const before = rows.at(-1)?.['id'];
		if (typeof before !== 'string')
			return yield* FuselageError.make('corrupt', 'decode', 'Missing approval cursor.');
		const [next] = yield* db.read([inboxSql(auth, before)]);
		if (!next) return yield* FuselageError.make('corrupt', 'decode', 'Missing approval page.');
		rows = next.rows;
		requests.push(...inboxRequests(rows, auth).slice(0, PAGE - requests.length));
	}
	return requests;
});
