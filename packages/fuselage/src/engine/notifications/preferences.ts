// The channels switched on for a staff member's notices beyond their inbox (`fus_notification_preferences`, one row
// each): set from their own Notifications settings, by their Norbius (`settings` op `notifications`), or by an
// administrator in People. Nothing leaves the app for a member with no row.
import { Clock, Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { EngineManifest } from '../manifest.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { conversationOf, definitionOf } from '../integrations/instances.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type {
	NotificationChannel,
	NotificationLinkCode,
	SetNotificationPreferences
} from '../../protocol/schema.ts';
import { isDeliverableEmail } from '../runs/mail.ts';
import { isDeliverablePhone } from '../runs/sms.ts';
import { addressOn } from './notify.ts';

const invalid = (message: string) => FuselageError.make('invalid', 'decode', message);
/** How long a link code holds. */
const LINK_CODE_MS = 10 * 60_000;
/** Who asks: a staff member for themself, or an administrator for any member. */
export type PreferencesActor = { readonly id: string; readonly admin: boolean };

export const MemberChannels = Schema.Struct({
	email: Schema.NullOr(Schema.String),
	phone: Schema.NullOr(Schema.String),
	telegram: Schema.NullOr(Schema.String),
	slack: Schema.NullOr(Schema.String),
	discord: Schema.NullOr(Schema.String),
	switched: Schema.Array(Schema.String),
	connections: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			name: Schema.String,
			integration: Schema.String,
			notifies: Schema.Boolean,
			linked: Schema.NullOr(Schema.String)
		})
	)
});

/** The member whose channels `actor` may read or set: their own, or anyone's for an administrator. */
const memberOf = (actor: PreferencesActor, member: string | undefined) =>
	member === undefined || member === actor.id
		? Effect.succeed(actor.id)
		: actor.admin
			? Effect.succeed(member)
			: Effect.fail(
					FuselageError.make(
						'forbidden',
						'admission',
						"Only an administrator changes another member's notification channels."
					)
				);

/** The read behind a member's channels: one row for an active staff member, none for anyone else. */
export const channelsRead = (member: string) => ({
	text: `SELECT u.email, u.phone, u.telegram, u.slack, u.discord,
	coalesce((SELECT jsonb_agg(p.channel) FROM fus_notification_preferences p WHERE p.member = u.id), '[]'::jsonb) AS switched,
	coalesce((SELECT jsonb_agg(jsonb_build_object('id', i.id, 'name', i.name, 'integration', i.integration, 'notifies', i.notifies, 'linked', l.handle) ORDER BY i.name, i.id)
		FROM sys_integration i LEFT JOIN fus_channel_link l ON l.integration = i.id AND l.member = u.id
		WHERE i.owner IS NULL AND (i.notifies OR EXISTS (SELECT 1 FROM fus_notification_preferences p WHERE p.member = u.id AND p.connection = i.id))), '[]'::jsonb) AS connections
FROM sys_user u WHERE u.id = $1 AND u.active AND u.kind = 'staff'`,
	params: [member]
});

/**
 * Every channel a member's notices may go out on, and whether each is switched on: email, SMS where the host sends
 * texts (`sms`), and each workspace conversation connection that carries notifications. A channel that is still on but
 * no longer offered stays listed, so it can be switched off.
 */
export const channelsOf = (
	m: EngineManifest,
	sms: boolean,
	row: typeof MemberChannels.Type
): NotificationChannel[] => {
	const on = new Set(row.switched);
	const own: NotificationChannel[] = [
		{
			channel: 'email',
			kind: 'email',
			on: on.has('email'),
			address: row.email !== null && isDeliverableEmail(row.email) ? row.email : null,
			linkable: false,
			offered: true
		}
	];
	if (sms || on.has('sms'))
		own.push({
			channel: 'sms',
			kind: 'sms',
			on: on.has('sms'),
			address: row.phone !== null && isDeliverablePhone(row.phone) ? row.phone.trim() : null,
			linkable: false,
			offered: sms
		});
	const connections = row.connections.flatMap((connection): NotificationChannel[] => {
		const definition = definitionOf(m, connection.integration);
		const conv = definition === undefined ? undefined : conversationOf(definition);
		if (conv === undefined && !on.has(connection.id)) return [];
		return [
			{
				channel: connection.id,
				kind: 'connection',
				name: connection.name,
				integration: connection.integration,
				on: on.has(connection.id),
				address:
					conv === undefined ? null : addressOn(conv, { ...row, linked: connection.linked }),
				// a phone number or an email address is a sign-in identity, never linked by code
				linkable: conv !== undefined && conv.handle !== 'phone' && conv.handle !== 'email',
				offered: conv !== undefined && connection.notifies
			}
		];
	});
	return [...own, ...connections];
};

/** An active staff `member`'s channels (`channelsOf`); anyone else has none to read. */
export const notificationChannels = Effect.fn('Fuselage.notificationChannels')(function* (
	m: EngineManifest,
	db: Pick<TenantDbShape, 'one'>,
	sms: boolean,
	member: string
) {
	const row = Option.getOrUndefined(yield* db.one(MemberChannels, channelsRead(member)));
	if (row === undefined)
		return yield* Effect.fail(FuselageError.make('not_found', 'admission', 'Member not found.'));
	return channelsOf(m, sms, row);
});

/** Reads `member`'s channels for `actor` (`sys_notification.preferences`). */
export const readNotificationPreferences = Effect.fn('Fuselage.readNotificationPreferences')(
	function* (
		m: EngineManifest,
		db: TenantDbShape,
		sms: boolean,
		actor: PreferencesActor,
		member: string | undefined
	) {
		return { channels: yield* notificationChannels(m, db, sms, yield* memberOf(actor, member)) };
	}
);

const NO_ADDRESS = {
	email: 'Add a deliverable email address to the account before using email notifications.',
	sms: 'Add a mobile number to the account before using SMS notifications.',
	connection: 'This member has no address on that connection yet.'
} as const;

/**
 * Switches one channel on or off for a member's notices. Switching on needs the channel to be offered and the member to
 * have an address on it. Answers the member's channels as they now stand.
 */
export const setNotificationPreferences = Effect.fn('Fuselage.setNotificationPreferences')(
	function* (
		m: EngineManifest,
		db: TenantDbShape,
		sms: boolean,
		actor: PreferencesActor,
		input: typeof SetNotificationPreferences.Type
	) {
		const member = yield* memberOf(actor, input.member);
		if (input.on) {
			const channel = (yield* notificationChannels(m, db, sms, member)).find(
				(candidate) => candidate.channel === input.channel
			);
			if (channel === undefined || !channel.offered)
				return yield* Effect.fail(
					invalid(
						input.channel === 'sms'
							? 'SMS notifications are not enabled on this host.'
							: 'That channel is not used for notifications in this workspace.'
					)
				);
			if (channel.address === null) return yield* Effect.fail(invalid(NO_ADDRESS[channel.kind]));
			yield* db.write({
				text: `INSERT INTO fus_notification_preferences (member, channel) VALUES ($1, $2)
ON CONFLICT (member, channel) DO NOTHING`,
				params: [member, input.channel]
			});
		} else
			yield* db.write({
				text: 'DELETE FROM fus_notification_preferences WHERE member = $1 AND channel = $2',
				params: [member, input.channel]
			});
		return { channels: yield* notificationChannels(m, db, sms, member) };
	}
);

/** Letters and digits a person does not misread, for a code nobody guesses: whoever sends it becomes the member there. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const linkCode = Effect.gen(function* () {
	const bytes = yield* (yield* SecureRandom.SecureRandom).randomBytes(12);
	return Array.from(bytes, (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join('');
});
/** Whether `text` has the shape of a link code, so only such a message costs a lookup. */
export const isLinkCode = (text: string): boolean => /^[A-HJ-NP-Z2-9]{12}$/.test(text);

/**
 * A code `member` sends to a notifying connection's account from their own chat app, to give that connection their
 * address there (`consumeLinkCode`). It holds ten minutes; asking again replaces it.
 */
export const issueLinkCode = Effect.fn('Fuselage.issueLinkCode')(function* (
	m: EngineManifest,
	db: TenantDbShape,
	sms: boolean,
	member: string,
	connection: string
) {
	const channel = (yield* notificationChannels(m, db, sms, member)).find(
		(candidate) => candidate.channel === connection
	);
	if (channel === undefined || !channel.offered || !channel.linkable)
		return yield* Effect.fail(invalid('That connection does not link accounts by code.'));
	const code = yield* linkCode,
		expires_at = new Date((yield* Clock.currentTimeMillis) + LINK_CODE_MS).toISOString();
	yield* db.write({
		text: `INSERT INTO fus_channel_link_code (code, member, integration, expires_at) VALUES ($1, $2, $3, $4::timestamptz)
ON CONFLICT (member, integration) DO UPDATE SET code = excluded.code, expires_at = excluded.expires_at`,
		params: [code, member, connection, expires_at]
	});
	return { code, expires_at } satisfies NotificationLinkCode;
});

/**
 * A message that is a live code, sent to connection `integration` from account `handle`: that account is now its
 * member's address there, taken from whoever held it before. Answers the member's language, or `null` when the text is
 * no live code of this connection, so it is a message like any other.
 */
export const consumeLinkCode = Effect.fn('Fuselage.consumeLinkCode')(function* (
	db: TenantDbShape,
	integration: string,
	handle: string,
	code: string,
	now: string
) {
	const [used] = yield* db.returning(
		Schema.Struct({ member: Schema.String, locale: Schema.NullOr(Schema.String) }),
		{
			text: `WITH used AS (DELETE FROM fus_channel_link_code WHERE code = $1 AND integration = $2 AND expires_at > $3::timestamptz RETURNING member)
SELECT used.member, u.preferences->>'locale' AS locale FROM used JOIN sys_user u ON u.id = used.member`,
			params: [code, integration, now]
		}
	);
	if (used === undefined) return null;
	// one account names one member on a connection: whoever held it before no longer does
	yield* db.write({
		text: 'DELETE FROM fus_channel_link WHERE integration = $1 AND handle = $2 AND member <> $3',
		params: [integration, handle, used.member]
	});
	yield* db.write({
		text: `INSERT INTO fus_channel_link (member, integration, handle, linked_at) VALUES ($1, $2, $3, $4::timestamptz)
ON CONFLICT (member, integration) DO UPDATE SET handle = excluded.handle, linked_at = excluded.linked_at`,
		params: [used.member, integration, handle, now]
	});
	return { locale: used.locale };
});

