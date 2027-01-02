import { actor_ref } from '../access/actor.ts';
import { Effect, Result, Schema } from 'effect';
import { ApprovalStatus, ApprovalVerbSchema } from '../../protocol/approval-view.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type { Sql } from '@norbital-ai/host-api';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { Authority, RowData } from '../contracts.ts';

import { answerable, canApprove, canSupersede, isExactRequester, rolesOf } from './route.ts';
import { StoredSnapshot } from './snapshot.ts';
import { decisionsFor } from './machine.kernel.ts';
import { inboxPageSql } from './inbox.sql.ts';

/**
 * A request in the caller's inbox: what it holds (its act's verb and how many rows of its model) and its label snapshot,
 * its status at `step` of its named `steps`, who asked, and the decisions the caller may take now (machine.kernel.ts). Open
 * requests the caller may decide or made, and the decided requests the caller made or decided. Saving the record in
 * ChangesRequested resubmits it.
 */
export type InboxRequest = Omit<
	typeof Open.Type,
	'user' | 'requester_active' | 'route' | 'decided'
> & {
	steps: typeof Open.Type.route.steps;
	mine: boolean;
	canDecide: boolean;
	canSupersede: boolean;
	moves: Readonly<ReturnType<typeof decisionsFor>>;
};

const PAGE = 200;
// Keep the first page in the caller's batch. Resume only if eligibility left room.
export const inboxSql = (auth: Authority, before: string | null = null): Sql =>
	inboxPageSql(actor_ref(auth.actor), before, PAGE);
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
	requester_active: Schema.Boolean,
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
		const moves = decisionsFor(row.status, rolesOf(row, auth), answerable(row));
		const mine = isExactRequester(row, auth),
			approves = moves.some(({ decision }) => decision === 'approve');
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
			canDecide: approves && canApprove(row, auth),
			canSupersede: approves && canSupersede(row, auth),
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
