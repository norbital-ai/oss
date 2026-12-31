import { capturePiece } from '../db/captured.ts';
import { enqueue } from '../runs/queue.ts';
import type { Chain } from '../write/sql.ts';

export const NOTICE_DELIVER = 'notifications.deliver';
export const NOTICE_PUSH = 'fuselage.push';
export const NOTICE_MAIL = 'fuselage.mail';
export const NOTICE_SMS = 'fuselage.sms';
/** SQL: the `recipient` of member `u`'s own inbox notice. */
export const OWN_RECIPIENT =
	"jsonb_build_object('channel', 'inbox', 'recipients', jsonb_build_array(jsonb_build_object('user', u.id)))";
/** SQL: inserted notice `n` also goes out on a channel its member has switched on (`fus_notification_preferences`). */
const switchedOn = (channel: string): string =>
	`EXISTS (SELECT 1 FROM fus_notification_preferences p WHERE p.member = n.member AND ${channel})`;

/**
 * A notice and the delivery jobs for its actual inserted rows share one captured statement. Every row is a member's
 * inbox notice: it is pushed to their devices, and sent on each channel switched on for them and on no other.
 */
export function noticePiece(c: Chain, name: string, statement: string): string {
	const inserted = capturePiece(c, name, 'sys_notification', statement, {
		returning: 'id, member, to_jsonb(sys_notification) AS image'
	});
	for (const [automation, where] of Object.entries({
		[NOTICE_DELIVER]: switchedOn('p.connection IS NOT NULL'),
		[NOTICE_PUSH]: 'EXISTS (SELECT 1 FROM fus_push_subscriptions)',
		[NOTICE_MAIL]: switchedOn("p.channel = 'email'"),
		[NOTICE_SMS]: switchedOn("p.channel = 'sms'")
	}))
		enqueue(c, {
			select: `SELECT ${c.p(automation)}::text AS automation, jsonb_build_object('ids', jsonb_agg(n.id)) AS input,
			min((n.image->>'at')::timestamptz) AS due_at, 'schedule'::text AS cause, 0 AS depth
			FROM ${inserted} n WHERE ${where} HAVING count(*) > 0`
		});
	return inserted;
}
