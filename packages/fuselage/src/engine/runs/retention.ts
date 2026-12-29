// The retention pass's runtime settings, kept in `sys_config` under `retention` so an administrator changes them
// without a source release (Settings, Organization); the last pass's workspace-zone day sits under `retention.pass`.
import { Effect, Option, Schema } from 'effect';
import type { TenantDbShape } from '../db/tenant-db.ts';

import { Retention, RETENTION_DEFAULTS, StoredRetention } from '../../protocol/shell-schemas.ts';
export { Retention, RETENTION_DEFAULTS, StoredRetention };
export const RETENTION_KEY = 'retention';
export const RETENTION_PASS_KEY = 'retention.pass';
/** Fixed workspace-zone quiet boundary (03:00) for the daily opportunistic retention pass. */
export const RETENTION_HOUR = 3;

/** The settings and the last pass's day (`null` before the first), in one read. */
export const retentionState = (db: Pick<TenantDbShape, 'one'>) =>
	db
		.one(
			Schema.Struct({
				settings: Schema.fromJsonString(StoredRetention),
				pass: Schema.NullOr(Schema.String)
			}),
			{
				text: `SELECT coalesce((SELECT value FROM sys_config WHERE key = '${RETENTION_KEY}'), '{}') AS settings,
				(SELECT value FROM sys_config WHERE key = '${RETENTION_PASS_KEY}') AS pass`,
				params: []
			}
		)
		.pipe(Effect.map(Option.getOrElse(() => ({ settings: RETENTION_DEFAULTS, pass: null }))));

export const saveRetention = (db: TenantDbShape, s: Retention) =>
	db.write({
		text: `INSERT INTO sys_config (key, value) VALUES ('${RETENTION_KEY}', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
		params: [JSON.stringify(s)]
	});
