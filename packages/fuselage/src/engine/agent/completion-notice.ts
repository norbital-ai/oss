// A completion notice (the bell, `notify_me`): who hears that a conversation finished, and by which of their contacts.
import { Effect, Option, Schema } from 'effect';
import type { SetNotificationPreferences } from '../../protocol/schema.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { sql } from '../db/sql.ts';
import { setNotificationPreferences } from '../notifications/preferences.ts';
import { isDeliverableEmail } from '../runs/mail.ts';
import { isDeliverablePhone } from '../runs/sms.ts';
import type { makeConversations } from './conversation.ts';
import { AgentRefusal } from './schema.ts';

/** A completion notice's channel (`fus_conversation_notify`). */
export type NotifyChannel = 'email' | 'sms';

/** A completion notice turned on: each channel it reaches with the member's own contact, and why any asked for cannot. */
export type NotifySubscription = {
	readonly reached: readonly { readonly channel: NotifyChannel; readonly destination: string }[];
	readonly missing: readonly string[];
};

const NotifyMemberRow = Schema.Struct({
	email: Schema.NullOr(Schema.String),
	phone: Schema.NullOr(Schema.String),
	channel: Schema.NullOr(Schema.Literals(['email', 'sms']))
});

export const makeNotices = (
	deps: {
		readonly db: TenantDbShape;
		readonly now: Effect.Effect<string>;
		readonly sms: boolean;
	},
	convChanged: ReturnType<typeof makeConversations>['convChanged']
) => {
	const { db, sms } = deps;
	/** The bell shows on the conversation's live row. */
	const touch = (conversation: string) =>
		convChanged(sql('UPDATE sys_conversation SET updated_at = now() WHERE id = $1', conversation));

	const unreachable = (channel: NotifyChannel) =>
		channel === 'email'
			? 'email: they have no email address on file that can receive mail'
			: sms
				? 'sms: they have no mobile number on file that can receive text messages; an administrator adds it under People'
				: 'sms: this workspace sends no text messages';

	/**
	 * Turns on `member`'s completion notice of `conversation`, to their own email address and mobile number on file
	 * alone: `via` (none: their preferred channel, else the other) when they have a deliverable contact for it. A notice
	 * already on is replaced; with no channel reached nothing changes.
	 */
	const subscribe = Effect.fn('Agents.subscribe')(function* (
		conversation: string,
		member: string,
		via: NotifyChannel | undefined
	) {
		const row = Option.getOrUndefined(
			yield* db.one(
				NotifyMemberRow,
				sql(
					`SELECT u.email, u.phone, p.channel FROM sys_user u
					LEFT JOIN fus_notification_preferences p ON p.member = u.id WHERE u.id = $1 AND u.active`,
					member
				)
			)
		);
		if (row === undefined)
			return yield* new AgentRefusal({ message: 'No active member found for notification.' });
		const contacts: { readonly [channel in NotifyChannel]: string | null } = {
			email: row.email !== null && isDeliverableEmail(row.email) ? row.email : null,
			sms: sms && row.phone !== null && isDeliverablePhone(row.phone) ? row.phone.trim() : null
		};
		const preferred = row.channel ?? 'email',
			other = preferred === 'email' ? 'sms' : 'email';
		const channel = via ?? (contacts[preferred] !== null ? preferred : other);
		const destination = contacts[channel];
		if (destination === null)
			return { reached: [], missing: [unreachable(channel)] } satisfies NotifySubscription;
		yield* db.write(
			sql(
				`INSERT INTO fus_conversation_notify (conversation, member, channel, created_at) VALUES ($1, $2, $3, now())
				ON CONFLICT (conversation, member) DO UPDATE SET channel = excluded.channel, created_at = now()`,
				conversation,
				member,
				channel
			)
		);
		yield* touch(conversation);
		return { reached: [{ channel, destination }], missing: [] } satisfies NotifySubscription;
	});

	/** The panel's bell, on or off, for the member who pressed it. */
	const set_notify = Effect.fn('Agents.set_notify')(function* (
		conversation: string,
		member: string,
		notify: boolean
	) {
		if (!notify) {
			yield* db.write(
				sql(
					'DELETE FROM fus_conversation_notify WHERE conversation = $1 AND member = $2',
					conversation,
					member
				)
			);
			yield* touch(conversation);
			return { subscribed: false as const };
		}
		const [reached] = (yield* subscribe(conversation, member, undefined)).reached;
		if (reached === undefined)
			return yield* new AgentRefusal({
				message: `Add a deliverable email address ${sms ? 'or mobile number ' : ''}to receive completion notifications.`
			});
		return { subscribed: true as const, ...reached };
	});

	/** Sets `member`'s own notice preferences (the `settings` tool's `notifications`), as their account page does. */
	const preferences = Effect.fn('Agents.preferences')(function* (
		member: string,
		input: typeof SetNotificationPreferences.Type
	) {
		return yield* setNotificationPreferences(db, sms, member, input, yield* deps.now);
	});

	return { subscribe, set_notify, preferences };
};
