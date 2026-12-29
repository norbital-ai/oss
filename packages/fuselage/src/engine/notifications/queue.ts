import { capturePiece } from '../db/captured.ts';
import { enqueue } from '../runs/queue.ts';
import type { Chain } from '../write/sql.ts';

export const NOTICE_DELIVER = 'notifications.deliver';
export const NOTICE_PUSH = 'fuselage.push';
export const NOTICE_MAIL = 'fuselage.mail';
export const NOTICE_SMS = 'fuselage.sms';
/** SQL: member `u` has an address mail reaches (no RFC 2606 placeholder domain). */
export const MAILABLE =
	"u.email IS NOT NULL AND u.email <> '' AND lower(split_part(u.email, '@', 2)) !~ '(^|\\.)(invalid|example|test|localhost|example\\.(com|net|org))$'";
/** SQL: member `u` has a mobile number a text reaches (E.164). */
export const TEXTABLE = "u.phone IS NOT NULL AND u.phone ~ '^\\+[1-9][0-9]{7,14}$'";

/**
 * SQL: the `recipient` of member `u`'s own inbox notice, which also reaches them by email or SMS where `also` holds: the
 * channel they chose (`p`, their `fus_notification_preferences`), else what their account menu shows, email to an
 * address mail reaches, else a text to their mobile where the host sends them (`sms`).
 */
export const ownRecipient = (sms: boolean, also = 'true'): string =>
	`(SELECT jsonb_build_object('channel', 'inbox', 'recipients', jsonb_build_array(jsonb_build_object('user', u.id)),
	'email', (${also}) AND own.channel = 'email', 'sms', (${also}) AND own.channel = 'sms')
FROM (SELECT coalesce(p.channel, CASE WHEN ${MAILABLE} THEN 'email' WHEN ${sms ? TEXTABLE : 'false'} THEN 'sms' ELSE 'email' END) AS channel) own)`;

/** A notice and the delivery jobs for its actual inserted rows share one captured statement. */
export function noticePiece(c: Chain, name: string, statement: string): string {
	const inserted = capturePiece(c, name, 'sys_notification', statement, {
		returning: 'id, member, to_jsonb(sys_notification) AS image'
	});
	for (const [automation, where] of Object.entries({
		[NOTICE_DELIVER]:
			"coalesce(n.image->'recipient'->>'channel', 'inbox') <> 'inbox' AND n.member IS NULL",
		[NOTICE_PUSH]:
			"coalesce(n.image->'recipient'->>'channel', 'inbox') = 'inbox' AND EXISTS (SELECT 1 FROM fus_push_subscriptions)",
		[NOTICE_MAIL]: `coalesce(n.image->'recipient'->>'channel', 'inbox') = 'inbox' AND (n.image->'recipient'->>'email')::boolean IS TRUE AND n.member IS NOT NULL AND EXISTS (SELECT 1 FROM sys_user u WHERE u.id = n.member AND u.active AND ${MAILABLE})`,
		[NOTICE_SMS]: `coalesce(n.image->'recipient'->>'channel', 'inbox') = 'inbox' AND (n.image->'recipient'->>'sms')::boolean IS TRUE AND n.member IS NOT NULL AND EXISTS (SELECT 1 FROM sys_user u WHERE u.id = n.member AND u.active AND ${TEXTABLE})`
	}))
		enqueue(c, {
			select: `SELECT ${c.p(automation)}::text AS automation, jsonb_build_object('ids', jsonb_agg(n.id)) AS input,
			min((n.image->>'at')::timestamptz) AS due_at, 'schedule'::text AS cause, 0 AS depth
			FROM ${inserted} n WHERE ${where} HAVING count(*) > 0`
		});
	return inserted;
}
