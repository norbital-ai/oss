// A staff member's own notice preferences (`fus_notification_preferences`): set from the account page
// (`sys_notification.set_preferences`) or by their Norbius (`settings` op `notifications`), on their own row alone.
import { Effect, Option, Schema } from 'effect';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type { SetNotificationPreferences } from '../../protocol/schema.ts';
import { isDeliverableEmail } from '../runs/mail.ts';
import { isDeliverablePhone } from '../runs/sms.ts';

const invalid = (message: string) => FuselageError.make('invalid', 'decode', message);

/**
 * Sets `member`'s channel and whether approval requests and workspace alerts reach them there, each key left out
 * unchanged. Both are on until the member turns them off. A channel chosen or turned on needs a deliverable address of
 * its kind on their account, SMS one the host sends (`sms`). Answers what is now set.
 */
export const setNotificationPreferences = Effect.fn('Fuselage.setNotificationPreferences')(
	function* (
		db: TenantDbShape,
		sms: boolean,
		member: string,
		input: typeof SetNotificationPreferences.Type,
		now: string
	) {
		const found = yield* db.one(
			Schema.Struct({
				email: Schema.NullOr(Schema.String),
				phone: Schema.NullOr(Schema.String),
				channel: Schema.NullOr(Schema.Literals(['email', 'sms'])),
				approvals: Schema.NullOr(Schema.Boolean),
				alerts: Schema.NullOr(Schema.Boolean),
				bulletin: Schema.NullOr(Schema.Boolean)
			}),
			{
				text: `SELECT u.email, u.phone, p.channel, p.approvals, p.alerts, p.bulletin
FROM sys_user u
LEFT JOIN fus_notification_preferences p ON p.member = u.id
WHERE u.id = $1`,
				params: [member]
			}
		);
		const row = Option.getOrUndefined(found);
		if (row === undefined)
			return yield* Effect.fail(FuselageError.make('not_found', 'admission', 'Member not found.'));
		const hasEmail = row.email !== null && isDeliverableEmail(row.email);
		const hasPhone = row.phone !== null && isDeliverablePhone(row.phone);
		const channel =
			input.channel ?? row.channel ?? (hasEmail ? 'email' : sms && hasPhone ? 'sms' : 'email');
		const approvals = input.approvals ?? row.approvals ?? true,
			alerts = input.alerts ?? row.alerts ?? true,
			bulletin = input.bulletin ?? row.bulletin ?? true;
		if (
			input.channel !== undefined ||
			input.approvals === true ||
			input.alerts === true ||
			input.bulletin === true
		) {
			if (channel === 'sms' && !sms)
				return yield* Effect.fail(invalid('SMS notifications are not enabled on this host.'));
			if (channel === 'sms' && !hasPhone)
				return yield* Effect.fail(
					invalid('Add a mobile number to your account before using SMS notifications.')
				);
			if (channel === 'email' && !hasEmail)
				return yield* Effect.fail(
					invalid(
						'Add a deliverable email address to your account before using email notifications.'
					)
				);
		}
		yield* db.write({
			text: `INSERT INTO fus_notification_preferences (member, channel, approvals, alerts, bulletin, updated_at)
VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
ON CONFLICT (member) DO UPDATE SET channel = excluded.channel, approvals = excluded.approvals, alerts = excluded.alerts, bulletin = excluded.bulletin, updated_at = excluded.updated_at`,
			params: [member, channel, approvals, alerts, bulletin, now]
		});
		return { channel, approvals, alerts, bulletin };
	}
);
