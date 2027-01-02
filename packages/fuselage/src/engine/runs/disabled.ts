// Runtime on/off state for declared `mode: 'job'` automations, kept in `sys_config` under
// `automations.disabled` (`string[]`). Leaf module so every run subsystem (`timers`, `schedules`,
// `queue`, `executor`, `store`, `invoke`, `rows`, `index`) shares one predicate without cycles.
import { Effect, Option, Schema } from 'effect';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { disabledSql } from './disabled.sql.ts';

export const AUTOMATIONS_DISABLED_KEY = 'automations.disabled';
export const DisabledAutomationsSchema = Schema.Array(Schema.String);
export const DISABLED_ERROR = {
	code: 'disabled',
	message: 'Automation turned off by administrator.'
} as const;
/** SQL: the error of a run its turned-off automation stopped. */
export const DISABLED_ERROR_SQL = `'${JSON.stringify(DISABLED_ERROR)}'::jsonb`;

/** SQL boolean expression: true when `automationExpr` (SQL text expression) is currently disabled. */
export const isDisabledSql = (automationExpr: string): string =>
	`(coalesce((SELECT value::jsonb FROM sys_config WHERE key = '${AUTOMATIONS_DISABLED_KEY}'), '[]'::jsonb) ? (${automationExpr}))`;

/** The currently disabled job automation names from `sys_config 'automations.disabled'`. */
export const disabledAutomations = (db: Pick<TenantDbShape, 'one'>) =>
	db
		.one(Schema.Struct({ value: Schema.fromJsonString(DisabledAutomationsSchema) }), disabledSql())
		.pipe(
			Effect.map(
				Option.match({
					onNone: (): readonly string[] => [],
					onSome: ({ value }) => value
				})
			)
		);
