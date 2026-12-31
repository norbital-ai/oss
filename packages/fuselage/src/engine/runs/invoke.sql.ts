// The statements an automation's body sends (`invoke.ts`), each built whole from its inputs and described against the
// schema by `invoke.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { sendPiece } from '../conversations/outbound.ts';
import type { Commit } from '../db/captured.ts';
import type { TeamPolicies } from '../identity/graph.ts';
import type { EngineManifest } from '../manifest.ts';
import type { NoticeInsert } from '../notifications/notify.ts';
import type { ScheduleIntent } from '../services.ts';
import { Chain, noticeInsert } from '../write/sql.ts';
import { next_due } from './queue.ts';
import { runPiece } from './rows.ts';
import { scheduleChanges } from './schedules.ts';
import { timerCurrent, type TimerGuard } from './timers.ts';

/** The field each of `ids` is stored for. */
export const fileFieldsSql = (ids: readonly string[]): Sql => ({
	text: `SELECT id, coalesce(field, '') AS field FROM sys_file WHERE id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))`,
	params: [JSON.stringify(ids)]
});

/** The stored files a task is given. */
export const taskFilesSql = (ids: readonly string[]): Sql => ({
	text: 'SELECT id, name, mime, size, field FROM sys_file WHERE id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))',
	params: [JSON.stringify(ids)]
});

/** An inference's conversation, running. */
export const inferenceSql = (session: string, title: string, run: string, model: string): Sql => ({
	text: "INSERT INTO sys_conversation (id, title, run, status, model) VALUES ($1, $2, $3, 'running', $4) ON CONFLICT (id) DO UPDATE SET status = 'running', updated_at = now()",
	params: [session, title, run, model]
});

/** One message of an inference's transcript; `content` is its JSON. */
export const transcriptSql = (message: {
	readonly id: string;
	readonly session: string;
	readonly role: string;
	readonly content: string;
	readonly text: string;
	readonly preview: string;
	readonly author: string | null;
}): Sql => ({
	text: "INSERT INTO sys_message (id, conversation, role, content, text, preview, mode, author) VALUES ($1, $2, $3, $4::jsonb, $5, $6, 'agent', $7) ON CONFLICT (id) DO NOTHING",
	params: [
		message.id,
		message.session,
		message.role,
		message.content,
		message.text,
		message.preview,
		message.author
	]
});

/** An inference's conversation, idle once it ended. */
export const inferredSql = (session: string): Sql => ({
	text: "UPDATE sys_conversation SET status = 'idle', updated_at = now() WHERE id = $1",
	params: [session]
});

/** What running runs report of their progress. */
export const progressCommit = (
	ids: readonly string[],
	progress: { readonly ratio: number | null; readonly text: string | null }
): Commit => {
	const c = new Chain();
	runPiece(
		c,
		'progressed',
		`UPDATE sys_run SET progress = CASE WHEN state = 'running' THEN coalesce(progress, '{}'::jsonb) || ${c.p(progress)}::jsonb ELSE progress END WHERE id = ANY(ARRAY(SELECT jsonb_array_elements_text(${c.p(ids)}::jsonb)))`
	);
	return { chain: c, select: '' };
};

/** Where running runs' scan goes on from. */
export const checkpointCommit = (ids: readonly string[], checkpoint: Json): Commit => {
	const c = new Chain();
	runPiece(
		c,
		'scan_checkpoint',
		`UPDATE sys_run SET progress = CASE WHEN state = 'running' THEN coalesce(progress, '{}'::jsonb) || jsonb_build_object('$scan', ${c.p(checkpoint)}::jsonb) ELSE progress END WHERE id = ANY(ARRAY(SELECT jsonb_array_elements_text(${c.p(ids)}::jsonb)))`
	);
	return { chain: c, select: '' };
};

/** The instant of a day's time in a zone. */
export const zonedInstantSql = (day: string, time: string, zone: string): Sql => ({
	text: `SELECT (($1::date + $2::time) AT TIME ZONE $3::text)::text`,
	params: [day, time, zone]
});

/** The version of the run waiting under a schedule's key, if one does. */
export const scheduleVersionSql = (key: string): Sql => ({
	text: `SELECT (SELECT id || ':' || xmin::text FROM sys_run
										WHERE key=$1 AND state='queued' AND attempts=0)`,
	params: [key]
});

/** The start of a run's own effect (notify, send), ungated; a timed run's asserts that its records are still its own (`timerCurrent`). */
const effectChain = (timer: TimerGuard | undefined): Chain => {
	const c = new Chain();
	c.cte('idem', 'SELECT 1 AS active');
	if (timer) c.assert(timerCurrent(c, timer), 'fingerprint');
	return c;
};

/** A run's notices, one statement per chunk of them, and what each answers. */
export const noticesCommit = (
	chunks: readonly (readonly NoticeInsert[])[],
	now: string,
	teams: TeamPolicies,
	workspace: EngineManifest['workspace'],
	timer: TimerGuard | undefined
): { readonly chains: readonly Chain[]; readonly select: (c: Chain) => string } => ({
	chains: chunks.map((chunk) => {
		const c = effectChain(timer);
		noticeInsert(c, 'n', chunk, now, undefined, teams, workspace);
		return c;
	}),
	select: (
		c
	) => `(SELECT coalesce(jsonb_agg(title), '[]'::jsonb) FROM n_to WHERE member IS NULL) AS unaddressed,
									(${next_due(c)})::text AS next_due`
});

/** A message a run sends. */
export const sendCommit = (
	message: Parameters<typeof sendPiece>[1],
	now: string,
	timer: TimerGuard | undefined
): Commit => {
	const c = effectChain(timer);
	sendPiece(c, message, now, true);
	return {
		chain: c,
		select: `to_jsonb(${c.p(message.id)}::text) AS outcome, (${next_due(c)})::text AS next_due`
	};
};

/** The schedules a call staged, written once it answered. */
export const scheduledCommit = (schedules: readonly ScheduleIntent[], now: number): Commit => {
	const c = new Chain();
	const next = scheduleChanges(c, schedules, now, 'true');
	return { chain: c, select: `${next}::text AS next_due` };
};
