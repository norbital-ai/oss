// Outbound delivery's statements (`outbound.ts`), each built whole from its inputs and described against the schema by
// `outbound.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import type { DeliveryEntry } from '../conversations/status.ts';
import { msg } from '../conversations/store.ts';
import type { Commit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import type { EngineManifest } from '../manifest.ts';
import {
	claim_matches,
	claimedBy,
	claimSql,
	leaseExpiry,
	renewClaims,
	type ClaimToken
} from '../queue.ts';
import { enqueueDrain } from '../runs/queue.ts';
import { Chain } from '../write/sql.ts';
import {
	AFTER,
	DELIVER,
	deliverRun,
	delivery_piece,
	entry,
	EPOCH,
	EPOCH_KEY,
	RANKS,
	report_delivery,
	TERMINALS
} from './outbound.ts';

/** A sync's queued sends wait until its id map and acknowledgement commit, so their reports have a destination. */
const RELEASED = (row: string) =>
	`(${row}.meta ->> 'sync_write' IS NULL OR EXISTS (SELECT 1 FROM sys_outbox o WHERE o.key = ${row}.meta ->> 'sync_write' AND o.status = 'acked'))`;

/** `statement` over the messages as a commit that answers the rows it changed, with `report`'s event told to their syncs. */
const messageCommit = (
	statement: Sql,
	returning: string | ((before: string) => string) = '1 AS changed',
	report?: { readonly m: EngineManifest; readonly event: DeliveryEntry }
): Commit => {
	const c = new Chain();
	c.params.push(...statement.params);
	const changed = msg(c, statement.text, returning);
	if (report !== undefined) report_delivery(report.m, c, changed, report.event);
	return {
		chain: c,
		select: `coalesce((SELECT jsonb_agg(to_jsonb(r) - '__fuselage_capture') FROM ${changed} r), '[]'::jsonb) AS messages`
	};
};
/** `statement` only while the attempt `token` names still holds its row; `settled` also after a report moved its status. */
const owned = (statement: Sql, token: ClaimToken, settled = false): Sql => {
	const c = new Chain();
	c.params.push(...statement.params);
	return {
		text: `${statement.text} AND ${settled ? claim_matches(c, token) : claimedBy(c, token)}`,
		params: c.params
	};
};

/** The stored files `ids`, as a message's attachments and an ingest's view name them. */
export const attachmentsSql = (ids: readonly string[]): Sql => ({
	text: `SELECT id, name, mime, size, key FROM sys_file WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
	params: [JSON.stringify(ids)]
});

/** The provider ids of a conversation's latest messages, but for message `id`. */
export const referencesSql = (conversation: Json, id: Json): Sql =>
	sql(
		`SELECT provider_id FROM sys_message WHERE conversation = $1 AND provider_id IS NOT NULL AND id <> $2
				AND (direction = 'inbound' OR status IN ('sent', 'deferred', 'delivered', 'read', 'opened', 'replied'))
				AND deleted_at IS NULL ORDER BY seq DESC LIMIT 50`,
		conversation,
		id
	);

/** A message's claim renewed before its send. */
export const renewSql = (token: ClaimToken, now: string): Sql => {
	const c = new Chain();
	return { text: renewClaims('outbound', c, [token], now), params: c.params };
};

/** A message the provider took. */
export const sentCommit = (
	m: EngineManifest,
	token: ClaimToken,
	id: Json,
	provider_id: string,
	now: string,
	presume: string | null
): Commit =>
	messageCommit(
		owned(
			sql(
				`UPDATE sys_message SET status = ${AFTER('status', "'sent'", '$6', '$7')}, provider_id = $2, sent_at = $3::timestamptz,
				error = CASE WHEN status IN ('sending', 'sent') THEN NULL ELSE error END,
				presume_at = CASE WHEN status IN ('sending', 'sent', 'deferred') THEN coalesce(presume_at, $4::timestamptz) END,
				delivery = coalesce(delivery, '[]'::jsonb) || jsonb_build_array($5::jsonb)
				WHERE id = $1 AND (provider_id IS NULL OR provider_id = $2)`,
				id,
				provider_id,
				now,
				presume,
				entry({ kind: 'sent', at: now, provider: 'fuselage' }),
				TERMINALS,
				RANKS
			),
			token,
			true
		),
		'id, integration, NULL::text AS before, status',
		{ m, event: { kind: 'sent', at: now, provider: 'fuselage' } }
	);

/**
 * A message whose link is down, queued again until `next`, or at once where the link came back after the attempt asked
 * (`resumeCommit`); the attempt does not count.
 */
export const parkedCommit = (token: ClaimToken, id: Json, next: string, reason: string): Commit =>
	messageCommit(
		owned(
			sql(
				`UPDATE sys_message SET status = 'queued', attempts = attempts - 1, claimed_at = NULL,
					error = coalesce(error, $3),
					next_attempt_at = CASE WHEN next_attempt_at >= claimed_at THEN next_attempt_at ELSE $2::timestamptz END WHERE id = $1`,
				id,
				next,
				reason
			),
			token
		),
		'id, integration, NULL::text AS before, status'
	);

/** A message whose send failed: its status, error and next attempt, `noted` on its timeline and `reported` to its syncs. */
export const failedCommit = (
	m: EngineManifest,
	token: ClaimToken,
	id: Json,
	failure: {
		readonly status: string;
		readonly error: string;
		readonly next: string;
		readonly noted: DeliveryEntry | null;
		readonly reported: DeliveryEntry | undefined;
	}
): Commit =>
	messageCommit(
		owned(
			sql(
				`UPDATE sys_message SET status = $2, error = $3, next_attempt_at = $4::timestamptz, delivery = delivery || coalesce($5::jsonb, '[]'::jsonb) WHERE id = $1`,
				id,
				failure.status,
				failure.error,
				failure.next,
				failure.noted === null ? null : `[${entry(failure.noted)}]`
			),
			token
		),
		'id, integration, NULL::text AS before, status',
		failure.reported === undefined ? undefined : { m, event: failure.reported }
	);

/** The queued messages that will never leave: another epoch's, a personal account's, and a refused sync write's. */
export const cleanupCommit = (epoch: string): Commit => {
	const cleanup = new Chain();
	msg(
		cleanup,
		`UPDATE sys_message SET status = 'skipped', error = 'queued in another environment epoch'
            WHERE direction = 'outbound' AND status IN ('queued', 'sending') AND coalesce(epoch, '') <> ${cleanup.p(epoch)}`,
		'1 AS changed'
	);
	msg(
		cleanup,
		`UPDATE sys_message SET status = 'failed', error = 'a personal account never sends'
            WHERE direction = 'outbound' AND status IN ('queued', 'sending') AND integration IN (SELECT id FROM sys_integration WHERE owner IS NOT NULL)`,
		'1 AS changed'
	);
	msg(
		cleanup,
		`UPDATE sys_message s SET status = 'skipped', error = 'the sync write was refused'
			WHERE s.direction = 'outbound' AND s.status = 'queued' AND EXISTS
			(SELECT 1 FROM sys_outbox o WHERE o.key = s.meta ->> 'sync_write' AND o.status IN ('failed', 'skipped'))`,
		'1 AS changed'
	);
	return { chain: cleanup, select: '' };
};

/** The due messages one round takes, the first of each conversation, with what their sends need. */
export const claimCommit = (now: string): Commit =>
	// Unpaired rows keep their queued state and budget; prior sends still need uncertainty recovery.
	messageCommit(
		{
			text: claimSql('outbound', {
				at: '$1',
				where: `q.direction = 'outbound' AND q.integration IS NOT NULL AND q.message IS NOT NULL AND q.conversation IS NOT NULL
							AND EXISTS (SELECT 1 FROM sys_integration i WHERE i.id = q.integration AND i.active
								AND (q.status = 'sending' OR i.state = 'connected'))
							AND ${RELEASED('q')}
							AND NOT EXISTS (SELECT 1 FROM sys_message p WHERE p.integration = q.integration AND p.direction = 'outbound' AND p.status IN ('queued', 'sending') AND p.seq < q.seq AND p.conversation = q.conversation)`,
				order: 'q.seq',
				limit: 1000
			}),
			params: [now]
		},
		(
			before
		) => `q.id, q.integration, q.conversation, q.message, q.attempts, q.claimed_at::text AS claimed_at, ${before}.status AS was,
					(SELECT thread FROM sys_conversation c WHERE c.id = q.conversation) AS conv_thread,
					(SELECT jsonb_build_object('name', i.name, 'integration', i.integration, 'configuration', i.configuration, 'idempotent', i.status -> 'idempotent_sends') FROM sys_integration i WHERE i.id = q.integration) AS inst`
	);

/** The sent messages whose quiet window passed with no report. */
export const quietSql = (now: string): Sql =>
	sql(
		`SELECT id FROM sys_message WHERE direction = 'outbound' AND presume_at <= $1::timestamptz
			AND status IN ('sent', 'deferred') ORDER BY presume_at LIMIT 1000`,
		now
	);

/**
 * When delivery next has work after `now`: a retry, a claim's lease running out, or a quiet window's end. One already past
 * is work this pass could not do (an old attempt of a paused connection), and hides none of the others.
 */
export const nextSql = (now: string): Sql =>
	sql(
		`SELECT least(min(next_attempt_at) FILTER (WHERE status = 'queued' AND next_attempt_at > $1::timestamptz),
				min(${leaseExpiry('outbound', '')}) FILTER (WHERE status = 'sending' AND ${leaseExpiry('outbound', '')} > $1::timestamptz),
				min(presume_at) FILTER (WHERE status IN ('sent', 'deferred') AND presume_at > $1::timestamptz))::text AS due
			FROM sys_message s WHERE direction = 'outbound' AND (status IN ('queued', 'sending') OR presume_at IS NOT NULL) AND ${RELEASED('s')}`,
		now
	);

/** The next delivery run, at `at`. */
export const drainCommit = (at: string): Commit => {
	const c = new Chain();
	enqueueDrain(c, DELIVER, c.p(at));
	return { chain: c, select: '' };
};

/** The messages a delivery entry is recorded on: each of `ids`, or the newest an instance sent under a provider's id. */
export type Recorded =
	{ readonly ids: readonly string[] } | { readonly instance: string; readonly provider_id: string };
/** A delivery entry recorded on the messages `on` names. */
export const recordCommit = (m: EngineManifest, on: Recorded, e: DeliveryEntry): Commit => {
	const c = new Chain();
	c.params.push(...('ids' in on ? [JSON.stringify(on.ids)] : [on.instance, on.provider_id]));
	const changed = delivery_piece(
		m,
		c,
		'ids' in on
			? 'id IN (SELECT jsonb_array_elements_text($1::jsonb))'
			: 'integration = $1 AND provider_id = $2',
		e,
		{},
		'ids' in on ? 'each' : 'newest'
	);
	return { chain: c, select: `(SELECT count(*) FROM ${changed})::int AS n` };
};

/** The provider's id of a message still being sent. */
export const referenceCommit = (instance: string, message: string, provider_id: string): Commit =>
	messageCommit(
		sql(
			`UPDATE sys_message SET provider_id = $3 WHERE id = $2 AND integration = $1
				AND direction = 'outbound' AND status = 'sending' AND deleted_at IS NULL
				AND coalesce(epoch, '') = ${EPOCH}
				AND (provider_id IS NULL OR provider_id = $3)
				AND EXISTS (SELECT 1 FROM sys_integration i WHERE i.id = $1 AND i.owner IS NULL AND i.active)`,
			instance,
			message,
			provider_id
		)
	);

/**
 * An instance's waiting messages, due now, and their delivery run. Those being sent too: an attempt that asked before the
 * link was back parks its message behind this (`parkedCommit`), and one that died left its message to be settled.
 */
export const resumeCommit = (instance: string, now: string): Commit => {
	const c = new Chain();
	const due = msg(
		c,
		`UPDATE sys_message SET next_attempt_at = ${c.p(now)}::timestamptz WHERE integration = ${c.p(instance)}
				AND direction = 'outbound' AND status IN ('queued', 'sending')`,
		'id'
	);
	deliverRun(c, due, now);
	return { chain: c, select: `(SELECT count(*) FROM ${due})::int AS n` };
};

/** The epoch new outbound rows carry now. */
export const epochSql = (): Sql => sql(`SELECT ${EPOCH} AS epoch`);

/** The environment's epoch. */
export const activateSql = (epoch: string): Sql =>
	sql(
		`INSERT INTO sys_config (key, value) VALUES ('${EPOCH_KEY}', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
		epoch
	);
