// Access runtime settings (invitation expiry and session duration), kept in `sys_config` under `access` so an
// administrator changes them without a source release (Settings, Organization).
import { Effect, Option, Schema } from 'effect';
import type { TenantDbShape } from '../db/tenant-db.ts';

import {
	AccessSettings,
	ACCESS_DEFAULTS,
	StoredAccessSettings
} from '../../protocol/shell-schemas.ts';
export { AccessSettings, ACCESS_DEFAULTS, StoredAccessSettings };
export const ACCESS_KEY = 'access';
export const ACCESS_CONFIG = {
	text: `SELECT coalesce((SELECT value FROM sys_config WHERE key = '${ACCESS_KEY}'), '{}') AS value`,
	params: [] as const
};

export const accessSettings = (db: Pick<TenantDbShape, 'one'>) =>
	db
		.one(Schema.Struct({ value: Schema.fromJsonString(StoredAccessSettings) }), ACCESS_CONFIG)
		.pipe(
			Effect.map(Option.match({ onNone: () => ACCESS_DEFAULTS, onSome: ({ value }) => value }))
		);

export const saveAccessSettings = (db: TenantDbShape, s: AccessSettings) =>
	db.write({
		text: `INSERT INTO sys_config (key, value) VALUES ('${ACCESS_KEY}', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
		params: [JSON.stringify(s)]
	});
