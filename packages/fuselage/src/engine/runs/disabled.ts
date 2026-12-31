// Runtime on/off state for declared `mode: 'job'` automations, kept in `sys_config` under
// `automations.disabled` (`string[]`). Leaf module so every run subsystem (`timers`, `schedules`,
// `queue`, `executor`, `store`, `invoke`, `rows`, `index`) shares one predicate without cycles.
import { Effect, Option, Schema } from 'effect';
import type { EngineManifest } from '../manifest.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';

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

/** Whether `name` is a declared `mode: 'job'` automation (never a `mode: 'call'` RPC, effect, or platform job). */
export const isJobAutomation = (m: EngineManifest, name: string): boolean => {
	const spec = Object.hasOwn(m.automations, name) ? m.automations[name] : undefined;
	return spec !== undefined && spec.mode !== 'call';
};

/** The currently disabled job automation names from `sys_config 'automations.disabled'`. */
export const disabledAutomations = (db: Pick<TenantDbShape, 'one'>) =>
	db
		.one(Schema.Struct({ value: Schema.fromJsonString(DisabledAutomationsSchema) }), {
			text: `SELECT coalesce((SELECT value FROM sys_config WHERE key = '${AUTOMATIONS_DISABLED_KEY}'), '[]') AS value`,
			params: []
		})
		.pipe(
			Effect.map(
				Option.match({
					onNone: (): readonly string[] => [],
					onSome: ({ value }) => value
				})
			)
		);
