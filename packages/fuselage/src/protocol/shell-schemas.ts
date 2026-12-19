// Browser-safe protocol Schemas shared between the shell client (`shell/api-types.ts`) and the server engine.
// Keep this module strictly free of `../engine/*` and `@norbital-ai/store` root imports so server SQL never enters `shell-*.js`.
import { Effect, Schema } from 'effect';

// ── Workspace alerts ─────────────────────────────────────────────────────────────────────────────────────────

/** Which of a workspace's own failures its administrators hear of; a `null` threshold: not its AI spend. */
export const WorkspaceAlerts = Schema.Struct({
	automation_failed: Schema.Boolean,
	integration_failed: Schema.Boolean,
	ai_spend_threshold_pct: Schema.NullOr(
		Schema.Number.check(
			Schema.isInt(),
			Schema.isGreaterThanOrEqualTo(1),
			Schema.isLessThanOrEqualTo(100)
		)
	)
});
export type WorkspaceAlerts = typeof WorkspaceAlerts.Type;

export const DEFAULT_WORKSPACE_ALERTS: WorkspaceAlerts = {
	automation_failed: true,
	integration_failed: true,
	ai_spend_threshold_pct: 80
};

export const WorkspaceAlertsState = Schema.Struct({
	settings: WorkspaceAlerts,
	ai_monthly_cap: Schema.NullOr(Schema.Number),
	ai_monthly_spent: Schema.Number
});
export type WorkspaceAlertsState = typeof WorkspaceAlertsState.Type;

// ── Assistant runtime settings ───────────────────────────────────────────────────────────────────────────────

const Usd = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));
/**
 * Until an administrator says otherwise: automations may start system agents, and their spend stops at 10 USD a month
 * and 1 USD each.
 */
export const SYSTEM_AGENTS = { automations: true, monthly: 10, task: 1 };
const ModelPick = Schema.NullOr(Schema.String).pipe(
	Schema.withDecodingDefaultKey(Effect.succeed(null))
);
/**
 * Monthly caps in USD, allowed models, model class overrides (`system1`, `system2`, `strong`), and system-agent caps.
 */
export const AgentSettings = Schema.Struct({
	monthly: Schema.NullOr(Usd),
	member: Schema.NullOr(Usd),
	policies: Schema.Record(Schema.String, Usd).pipe(
		Schema.withDecodingDefaultKey(Effect.succeed({}))
	),
	models: Schema.Array(Schema.String),
	system1: ModelPick,
	system2: ModelPick,
	strong: Schema.optionalKey(Schema.NullOr(Schema.String)),
	system: Schema.Struct({
		automations: Schema.Boolean,
		monthly: Schema.NullOr(Usd),
		task: Schema.NullOr(Usd)
	}).pipe(Schema.withDecodingDefaultKey(Effect.succeed(SYSTEM_AGENTS)))
});
export type AgentSettings = typeof AgentSettings.Type;

// ── Retention settings ───────────────────────────────────────────────────────────────────────────────────────

const Days = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const days = (n: number) => Days.pipe(Schema.withDecodingDefaultKey(Effect.succeed(n)));
export const Retention = Schema.Struct({
	every_days: days(1),
	hour: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(23)).pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(3))
	),
	notifications_days: days(30),
	runs_days: days(90)
});
export type Retention = typeof Retention.Type;
export const RETENTION_DEFAULTS: Retention = Schema.decodeUnknownSync(Retention)({});

// ── Access settings ──────────────────────────────────────────────────────────────────────────────────────────

const AccessDays = Schema.Int.check(
	Schema.isGreaterThanOrEqualTo(1),
	Schema.isLessThanOrEqualTo(365)
);
const accessDays = (n: number) =>
	AccessDays.pipe(Schema.withDecodingDefaultKey(Effect.succeed(n)));
export const AccessSettings = Schema.Struct({
	invitation_days: accessDays(7),
	session_days: accessDays(7)
});
export type AccessSettings = typeof AccessSettings.Type;
export const ACCESS_DEFAULTS: AccessSettings = Schema.decodeUnknownSync(AccessSettings)({});

// ── Run cause & state ────────────────────────────────────────────────────────────────────────────────────────

export const RunCause = Schema.Literals([
	'cron',
	'effect',
	'write',
	'time',
	'schedule',
	'start',
	'retry',
	'handoff',
	'continue',
	'provider',
	'platform',
	'manual',
	'direct'
]);
export type RunCause = typeof RunCause.Type;

export const RunState = Schema.Literals([
	'queued',
	'running',
	'succeeded',
	'failed',
	'stopped',
	'skipped'
]);
export type RunState = typeof RunState.Type;

// ── Conversation file reference ──────────────────────────────────────────────────────────────────────────────

const Rest = [Schema.Record(Schema.String, Schema.Json)] as const;
export const ConversationFile = Schema.StructWithRest(
	Schema.Struct({
		id: Schema.optionalKey(Schema.String),
		name: Schema.optionalKey(Schema.String),
		mime: Schema.optionalKey(Schema.String),
		bytes: Schema.optionalKey(Schema.Number),
		sha256: Schema.optionalKey(Schema.String),
		caption: Schema.optionalKey(Schema.String),
		text: Schema.optionalKey(Schema.String)
	}),
	Rest
);
export type ConversationFile = typeof ConversationFile.Type;
