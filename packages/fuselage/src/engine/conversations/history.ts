// Shared newest-first raw conversation message & delivery timeline read for an integration instance.
import { Effect, Schema } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import { InstanceMessage } from '../../protocol/schema.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { instanceExistsSql, instanceMessagesSql } from './history.sql.ts';

const decodeInstanceMessages = Schema.decodeUnknownEffect(Schema.Array(InstanceMessage));

/**
 * Every inbound and outbound `sys_message` on an integration instance, newest first, a page of 100 before `seq`.
 * Callers enforce instance authorization (admin or personal owner) before invoking.
 */
export const readInstanceMessages = Effect.fn('Conversations.readInstanceMessages')(function* (
	db: TenantDbShape,
	instance: string,
	before?: string
) {
	const [known, rows] = yield* db.read([
		instanceExistsSql(instance),
		instanceMessagesSql(instance, before !== undefined && /^\d{1,18}$/.test(before) ? before : null)
	]);
	if ((known?.rows.length ?? 0) === 0)
		return yield* Effect.fail(
			FuselageError.make('not_found', 'decode', `No integration instance '${instance}'.`)
		);
	return yield* decodeInstanceMessages(rows?.rows ?? []).pipe(
		Effect.mapError((e) => FuselageError.make('internal', 'decode', String(e)))
	);
});
