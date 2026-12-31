// The workspace Bulletin's statements (`bulletin.ts`), each built whole from its inputs and described against the schema by
// `bulletin.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../decl/values.ts';
import { sql } from './db/sql.ts';

/** Every ticket, the latest changed first. */
export const ticketsSql = (): Sql =>
	sql('SELECT * FROM fus_bulletin ORDER BY updated_at DESC, id DESC');
/** One ticket. */
export const ticketSql = (id: string): Sql => sql('SELECT * FROM fus_bulletin WHERE id = $1', id);
/** The active staff, by name. */
export const staffSql = (): Sql =>
	sql(
		"SELECT id, name, email FROM sys_user WHERE active AND kind = 'staff' ORDER BY name, email, id"
	);
/** What the end of an agent's run leaves its ticket. */
export const taskEndedSql = (
	run: string,
	status: string,
	conversation: string,
	at: string,
	events: Json
): Sql =>
	sql(
		`UPDATE fus_bulletin SET status = $2, conversation = $3, updated_at = $4, events = events || $5::jsonb
		 WHERE run = $1 AND status IN ('working','blocked') RETURNING *`,
		run,
		status,
		conversation,
		at,
		events
	);
/** A matching report grouped into the ticket it repeats. */
export const groupedSql = (
	id: string,
	status: string,
	body: string,
	participants: Json,
	events: Json,
	at: string
): Sql =>
	sql(
		`UPDATE fus_bulletin SET status = $2, body = $3, participants = $4::jsonb, events = events || $5::jsonb, updated_at = $6
			WHERE id = $1 RETURNING *`,
		id,
		status,
		body,
		participants,
		events,
		at
	);
/** A new ticket under the next number, unless its member sent ten today. */
export const createdSql = (ticket: {
	readonly id: string;
	readonly member: string;
	readonly reporter: string;
	readonly kind: string;
	readonly title: string;
	readonly body: string;
	readonly route: string | null;
	readonly files: Json;
	readonly at: string;
	readonly participants: Json;
	readonly events: Json;
	readonly links: Json;
}): Sql =>
	sql(
		`INSERT INTO fus_bulletin (id, number, member, reporter, kind, title, body, route, files, status, events, participants, links, created_at, updated_at)
			SELECT $1, COALESCE((SELECT max(number) FROM fus_bulletin), 0) + 1, $2,$3,$4,$5,$6,$7,$8::jsonb,'open',$12::jsonb,$11::jsonb,$13::jsonb,$9,$9
			WHERE (SELECT count(*) FROM fus_bulletin WHERE member = $2 AND created_at >= $10) < 10 RETURNING *`,
		ticket.id,
		ticket.member,
		ticket.reporter,
		ticket.kind,
		ticket.title,
		ticket.body,
		ticket.route,
		ticket.files,
		ticket.at,
		ticket.at.slice(0, 10),
		ticket.participants,
		ticket.events,
		ticket.links
	);
/** Events added to a ticket that otherwise stays as it is. */
export const eventsSql = (id: string, events: Json): Sql =>
	sql('UPDATE fus_bulletin SET events = events || $2::jsonb WHERE id = $1', id, events);
/** A ticket's participants. */
export const participantsSql = (id: string, participants: Json): Sql =>
	sql(
		'UPDATE fus_bulletin SET participants = $2::jsonb WHERE id = $1 RETURNING *',
		id,
		participants
	);
/** A ticket linked to another. */
export const linkedSql = (id: string, status: string, links: Json, events: Json, at: string): Sql =>
	sql(
		'UPDATE fus_bulletin SET status = $2, links = $3::jsonb, events = events || $4::jsonb, updated_at = $5 WHERE id = $1 RETURNING *',
		id,
		status,
		links,
		events,
		at
	);
/** The ticket another was linked to. */
export const linkTargetSql = (id: string, participants: Json, events: Json, at: string): Sql =>
	sql(
		'UPDATE fus_bulletin SET participants = $2::jsonb, events = events || $3::jsonb, updated_at = $4 WHERE id = $1',
		id,
		participants,
		events,
		at
	);
/** A write a conversation still waits for approval of. */
export const pendingApprovalSql = (conversation: string): Sql =>
	sql(
		"SELECT id FROM sys_message WHERE conversation = $1 AND role = 'tool' AND state IN ('confirm','approved') LIMIT 1",
		conversation
	);
/** A ticket's next state, while the ticket is as it was read (`was`). */
export const transitionSql = (
	id: string,
	next: {
		readonly status: string;
		readonly title: string;
		readonly run: string | null;
		readonly at: string;
		readonly conversation: string | null;
		readonly events: Json;
		readonly participants: Json;
		readonly links: Json;
	},
	was: { readonly status: string; readonly updated_at: string; readonly events: number }
): Sql =>
	sql(
		`UPDATE fus_bulletin SET status = $2, title = $3, run = $4, updated_at = $5,
			conversation = $9, events = events || $6::jsonb, participants = $11::jsonb, links = $12::jsonb
			WHERE id = $1 AND status = $7 AND updated_at = $8 AND jsonb_array_length(events) = $10 RETURNING *`,
		id,
		next.status,
		next.title,
		next.run,
		next.at,
		next.events,
		was.status,
		was.updated_at,
		next.conversation,
		was.events,
		next.participants,
		next.links
	);
/** A ticket back as it was before run `run` was to work on it, its event `entry` at `index` gone. */
export const undoneSql = (
	id: string,
	was: {
		readonly status: string;
		readonly run: string | null;
		readonly conversation: string | null;
	},
	index: number,
	run: string | null,
	entry: string
): Sql =>
	sql(
		`UPDATE fus_bulletin SET status = $2, run = $3, conversation = $4, events = events - $5::int
			 WHERE id = $1 AND run = $6 AND status = 'working' AND events -> $5::int ->> 'id' = $7`,
		id,
		was.status,
		was.run,
		was.conversation,
		index,
		run,
		entry
	);
/** The conversation that works on a run's ticket. */
export const conversationSql = (run: string, conversation: string): Sql =>
	sql('UPDATE fus_bulletin SET conversation=$2 WHERE run=$1', run, conversation);
