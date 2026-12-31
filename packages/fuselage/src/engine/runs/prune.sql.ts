// The retention pass's statements (`prune.ts`), each built whole from its inputs and described against the schema by
// `prune.verify.sql.ts`.
import { q } from '@norbital-ai/store';
import { LIMITS } from '../contracts.ts';
import { msg } from '../conversations/store.ts';
import { capturePiece, type Commit } from '../db/captured.ts';
import { layered, relations, type EngineManifest } from '../manifest.ts';
import { retainedBackfills } from '../sync/backfill.ts';
import { Chain } from '../write/sql.ts';
import { HINT_BATCH, PRUNE } from './prune.ts';
import { enqueue } from './queue.ts';
import { RETENTION_PASS_KEY, type Retention } from './retention.ts';
import { runPiece } from './rows.ts';
import { queueTranslations } from './translation.ts';

const MAX_IDS = 10_000;

/** One pass of `retention`, for the workspace-zone day `day`: a capped batch of aged rows per table. */
export const pruneCommit = (
	m: EngineManifest,
	now: string,
	retention: Retention,
	day: string
): Commit => {
	const references = relations(layered(m)).all;
	const unreferenced = (model: string, except: readonly string[] = []) =>
		references
			.filter((r) => !except.includes(r.from) && r.targets.includes(model))
			.map(
				(r) =>
					` AND NOT EXISTS (SELECT 1 FROM ${q(r.from)} r WHERE r.${q(r.targets.length > 1 ? `${r.fk}__${model}` : r.fk)} = ${q(model)}.id)`
			)
			.join('');
	const cleanup = new Chain();
	cleanup.params.push(now);
	const kept = cleanup.cte('retained_backfills', retainedBackfills(m, cleanup));
	const runs = `$1::timestamptz - make_interval(days => ${cleanup.p(retention.runs_days)}::int)`,
		read = `$1::timestamptz - make_interval(days => ${cleanup.p(retention.notifications_days)}::int)`;
	cleanup.cte(
		'retention_pass',
		`INSERT INTO sys_config (key, value) VALUES ('${RETENTION_PASS_KEY}', ${cleanup.p(day)})
			ON CONFLICT (key) DO UPDATE SET value = excluded.value RETURNING key`
	);
	const aged = {
		sys_run: `state IN ('succeeded', 'failed', 'stopped', 'skipped') AND finished_at < ${runs}
			AND NOT EXISTS (SELECT 1 FROM ${kept} retained WHERE retained.id = sys_run.id)`,
		// a run's idempotency receipt ages out with that run
		fus_idem: `((run IS NOT NULL AND (run IN (SELECT id FROM sel_sys_run) OR NOT EXISTS (SELECT 1 FROM sys_run r WHERE r.id = fus_idem.run)))
			OR (run IS NULL AND issued_at < $1::timestamptz - interval '24 hours'))
			AND NOT EXISTS (SELECT 1 FROM fus_audit_receipt a WHERE a.outcome_key=fus_idem.key AND a.acknowledged_at IS NULL AND a.expired_at IS NULL)`,
		fus_rate: `window_start < $1::timestamptz - interval '1 day'`,
		// a consumed delivery only dedupes a redelivery, and providers stop retrying within days
		sys_inbox: `consumed_at < $1::timestamptz - interval '30 days'`,
		// Only completed outcomes age out; dead letters retain replay evidence until replay or a newer ack retires them.
		sys_outbox: `status IN ('acked', 'failed', 'skipped') AND greatest(at, acked_at, claimed_at) < ${runs}
			AND NOT EXISTS (SELECT 1 FROM sys_message s WHERE s.direction = 'outbound' AND s.status IN ('queued', 'sending') AND s.meta->>'sync_write' = sys_outbox.key)`,
		sys_challenge: `expires_at <= $1::timestamptz`,
		sys_invitation: `greatest(expires_at, accepted_at, revoked_at) < $1::timestamptz - interval '90 days'${unreferenced('sys_invitation')}`,
		// a notice once read past its retention, never unread
		sys_notification: `read_at < ${read}`,
		// an anonymous user whose session lapsed (30 days unused) or was retired by a sign-in, unless a record references it
		sys_user: `kind = 'anonymous' AND NOT EXISTS (SELECT 1 FROM sys_session s WHERE s."user" = sys_user.id AND s.expires_at > $1::timestamptz)${unreferenced('sys_user', ['sys_session'])}`,
		sys_session: `expires_at <= $1::timestamptz AND NOT EXISTS (SELECT 1 FROM sel_sys_user u WHERE u.id = sys_session."user")`
	};
	const tables = Object.keys(aged);
	for (const [table, where] of Object.entries(aged)) {
		cleanup.cte(
			`sel_${table}`,
			`SELECT ctid${table === 'sys_run' || table === 'sys_user' ? ', id' : ''} FROM ${table} WHERE ${where} LIMIT ${MAX_IDS}`
		);
		const statement = `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM sel_${table})`;
		if (table === 'sys_run')
			runPiece(cleanup, `del_${table}`, statement, { returning: '1 AS changed' });
		// a table keyed by its own field (sys_challenge) has no `id` to capture
		else if (
			table === 'sys_outbox' ||
			(Object.hasOwn(layered(m).models, table) &&
				typeof layered(m).models[table]?.table?.primary !== 'object')
		)
			capturePiece(cleanup, `del_${table}`, table, statement, { returning: '1 AS changed' });
		else cleanup.cte(`del_${table}`, `${statement} RETURNING 1 AS changed`);
	}
	// Only remove the derived hint. The reply, other metadata and receipts remain part of the conversation.
	// Message publication carries both images, so expire a small indexed batch on each pass.
	cleanup.cte(
		'expired_hints',
		`SELECT id FROM sys_message
			WHERE role = 'assistant' AND meta @> '{"tag":"reply","learned":{}}'::jsonb
				AND created_at <= $1::timestamptz - interval '${LIMITS.workHintDays} days'
			ORDER BY created_at LIMIT ${HINT_BATCH} FOR UPDATE SKIP LOCKED`
	);
	const cleared = msg(
		cleanup,
		`UPDATE sys_message m SET meta = m.meta - 'learned'
			FROM expired_hints h WHERE m.id = h.id`,
		'1 AS changed'
	);
	queueTranslations(m, cleanup, now);
	return {
		chain: cleanup,
		select: `(SELECT count(*)::int FROM ${cleared}) AS expired,
			${tables.map((t) => `(SELECT count(*)::int FROM sel_${t})`).join(' + ')} AS selected,
			${tables.map((t) => `(SELECT count(*)::int FROM del_${t})`).join(' + ')} AS deleted,
			${tables.map((t) => `(SELECT count(*) FROM sel_${t}) >= ${MAX_IDS}`).join(' OR ')} AS more`
	};
};

/** The next pass, queued unless one waits already. */
export const continuePruneCommit = (now: string): Commit => {
	const c = new Chain();
	enqueue(c, [{ automation: PRUNE, input: {}, due_at: now, cause: 'continue', depth: 0 }], {
		when: `NOT EXISTS (SELECT 1 FROM sys_run WHERE automation = ${c.p(PRUNE)} AND state = 'queued')`
	});
	return { chain: c, select: '' };
};
