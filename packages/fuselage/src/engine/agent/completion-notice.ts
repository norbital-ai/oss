// A completion notice (the bell, `notify_me`): who hears that a conversation finished. It is a notice like any other,
// in the member's inbox and on each channel switched on for them.
import { Effect } from 'effect';
import type { SetNotificationPreferences } from '../../protocol/schema.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { sql } from '../db/sql.ts';
import type { EngineManifest } from '../manifest.ts';
import {
	notificationChannels,
	setNotificationPreferences,
	type PreferencesActor
} from '../notifications/preferences.ts';
import type { makeConversations } from './conversation.ts';

/** A completion notice turned on: the channels beyond their inbox it also reaches the member on, as people name them. */
export type NotifySubscription = { readonly channels: readonly string[] };

export const makeNotices = (
	{ manifest, db, sms }: {
		readonly manifest: EngineManifest;
		readonly db: TenantDbShape;
		readonly sms: boolean;
	},
	convChanged: ReturnType<typeof makeConversations>['convChanged']
) => {
	/** The bell shows on the conversation's live row. */
	const touch = (conversation: string) =>
		convChanged(sql('UPDATE sys_conversation SET updated_at = now() WHERE id = $1', conversation));

	/** Turns on `member`'s completion notice of `conversation`. A notice already on stays. */
	const subscribe = Effect.fn('Agents.subscribe')(function* (conversation: string, member: string) {
		const channels = (yield* notificationChannels(manifest, db, sms, member))
			.filter((channel) => channel.on && channel.offered && channel.address !== null)
			.map((channel) =>
				channel.kind === 'email' ? 'Email' : channel.kind === 'sms' ? 'SMS' : channel.name
			);
		yield* db.write(
			sql(
				`INSERT INTO fus_conversation_notify (conversation, member, created_at) VALUES ($1, $2, now())
				ON CONFLICT (conversation, member) DO UPDATE SET created_at = now()`,
				conversation,
				member
			)
		);
		yield* touch(conversation);
		return { channels } satisfies NotifySubscription;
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
		return { subscribed: true as const, ...(yield* subscribe(conversation, member)) };
	});

	/** Switches a notification channel for `actor` or, asked by an administrator, another member (the `settings` tool's `notifications`). */
	const preferences = Effect.fn('Agents.preferences')(function* (
		actor: PreferencesActor,
		input: typeof SetNotificationPreferences.Type
	) {
		return yield* setNotificationPreferences(manifest, db, sms, actor, input);
	});

	return { subscribe, set_notify, preferences };
};
