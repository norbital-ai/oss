// The integration instances' statements (`instances.ts`), each built whole from its inputs and described against the
// schema by `instances.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { ConnectionStatus } from '../../decl/runtime/connection.ts';
import { sendPiece } from '../conversations/outbound.ts';
import { capturePiece, type Commit } from '../db/captured.ts';
import { enqueue, next_due, queue_writes, type WriteTrigger } from '../runs/queue.ts';
import { Chain } from '../write/sql.ts';

/** An instance as an operator observes it: never its account, pairing or credential values. */
const ADMIN = `active, coalesce((SELECT array_agg(ec.envoy::text ORDER BY ec.envoy) FROM sys_envoy_channel ec WHERE ec.integration = sys_integration.id AND ec.active), ARRAY[]::text[]) AS envoys, status ->> 'state' AS state, EXISTS (SELECT 1 FROM fus_credential c WHERE c.instance = sys_integration.id) AS stored, revision`;

/** The instances of these ids, or of one definition. */
export const instancesSql = (
	where: { readonly ids: readonly string[] } | { readonly integration: string }
): Sql => ({
	text: `SELECT id, name, integration, owner, active, configuration, status, state FROM sys_integration WHERE ${'ids' in where ? 'id IN (SELECT jsonb_array_elements_text($1::jsonb))' : 'integration = $1'} ORDER BY id`,
	params: ['ids' in where ? JSON.stringify(where.ids) : where.integration]
});

/** One instance as an operator observes it. */
export const adminSql = (instance: string): Sql => ({
	text: `SELECT ${ADMIN} FROM sys_integration WHERE id = $1`,
	params: [instance]
});

/** An instance paused or resumed, while it is still at the revision its operator read. */
export const configureCommit = (
	instance: string,
	change: { readonly active: boolean; readonly revision: number }
): Commit => {
	const c = new Chain();
	const moved = capturePiece(
		c,
		'moved',
		'sys_integration',
		`UPDATE sys_integration SET active = ${c.p(change.active)}, revision = revision + 1
			WHERE id = ${c.p(instance)} AND revision = ${c.p(change.revision)}`,
		{ returning: ADMIN }
	);
	return {
		chain: c,
		select: `(SELECT to_jsonb(x) - '__fuselage_capture' FROM ${moved} x) AS admin`
	};
};

/** An instance's revision. */
export const revisionSql = (instance: string): Sql => ({
	text: 'SELECT revision FROM sys_integration WHERE id = $1',
	params: [instance]
});

/** An instance paused before its restore. */
export const pauseCommit = (instance: string): Commit => {
	const pause = new Chain();
	const paused = capturePiece(
		pause,
		'paused',
		'sys_integration',
		`UPDATE sys_integration SET active = false, revision = revision + 1 WHERE id = ${pause.p(instance)}`
	);
	return { chain: pause, select: `(SELECT count(*) FROM ${paused})::int AS n` };
};

/** A restored instance: `active` as asked, and unpaired until its own link opens. */
export const restoredCommit = (instance: string, active: boolean): Commit => {
	const done = new Chain();
	capturePiece(
		done,
		'restored',
		'sys_integration',
		`UPDATE sys_integration SET active = ${done.p(active)}, status = '{"state":"unpaired","account":null}'::jsonb, revision = revision + 1 WHERE id = ${done.p(instance)}`
	);
	return { chain: done, select: '' };
};

/** An instance's status with `patch` merged into it, the runs of whoever listens to it, and its waiting sync writes. */
export const statusCommit = (
	instance: string,
	patch: ConnectionStatus,
	at: string,
	listening: readonly WriteTrigger[]
): Commit => {
	const c = new Chain(),
		p = c.p(patch),
		base = `coalesce(i.status, '{}'::jsonb) || ${p}::jsonb`;
	// Concurrent feeds own separate entries: merged under the row lock.
	const merged =
		patch.observed !== undefined && Object.keys(patch.observed).length > 0
			? `${base} || jsonb_build_object('observed', coalesce(i.status -> 'observed', '{}'::jsonb) || (${p}::jsonb -> 'observed'))`
			: base;
	const since = `CASE WHEN ${p}::jsonb -> 'state' IS NOT NULL AND i.status -> 'state' IS DISTINCT FROM ${p}::jsonb -> 'state' THEN jsonb_build_object('since', ${c.p(at)}::text) ELSE '{}'::jsonb END`;
	capturePiece(
		c,
		'status',
		'sys_integration',
		`UPDATE sys_integration i SET status = ${merged} || ${since}, revision = i.revision + 1 WHERE i.id = ${c.p(instance)} AND ${merged} IS DISTINCT FROM coalesce(i.status, '{}'::jsonb)`,
		{
			returning: (before, after) =>
				`coalesce(${after}.id, ${before}.id) AS id, to_jsonb(${before}) AS o, to_jsonb(${after}) AS n`
		}
	);
	// a status that changed is a `sys_integration` update to its listeners, so a notice needs no sweep
	if (listening.length > 0)
		queue_writes(
			c,
			listening,
			`${c.p(at)}::timestamptz`,
			`(SELECT 'sys_integration'::text AS c, id, 'update'::text AS op, o, n FROM status)`,
			0
		);
	if (patch.state === 'connected')
		enqueue(
			c,
			[{ automation: 'sync.deliver', input: {}, due_at: at, cause: 'schedule', depth: 0 }],
			{
				when: `EXISTS (SELECT 1 FROM status x JOIN sys_outbox o ON o.instance = x.id WHERE o.status IN ('queued', 'sending'))`
			}
		);
	return { chain: c, select: `(${next_due(c)})::text AS next_due` };
};

/** A message a sync write sent, queued in its conversation. */
export const sendCommit = (message: Parameters<typeof sendPiece>[1], now: string): Commit => {
	const c = new Chain();
	sendPiece(c, message, now);
	return { chain: c, select: '' };
};
