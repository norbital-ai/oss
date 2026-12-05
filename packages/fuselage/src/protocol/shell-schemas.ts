// Browser-safe protocol Schemas shared between the shell client (`shell/api-types.ts`) and the server engine.
// Keep this module strictly free of `../engine/*` and `@norbital-ai/store` root imports so server SQL never enters `shell-*.js`.
import { Effect, Schema } from 'effect';

// ── Workspace operational alerts ─────────────────────────────────────────────────────────────────────────────

export const WorkspaceAlerts = Schema.Struct({
	enabled: Schema.Boolean,
	emails: Schema.Array(Schema.String).check(Schema.isMaxLength(20)),
	notify_admins: Schema.Boolean,
	cooldown_minutes: Schema.Number.check(
		Schema.isInt(),
		Schema.isGreaterThanOrEqualTo(1),
		Schema.isLessThanOrEqualTo(1440)
	),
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
	enabled: false,
	emails: [],
	notify_admins: true,
	cooldown_minutes: 60,
	automation_failed: true,
	integration_failed: true,
	ai_spend_threshold_pct: 80
};

export const WorkspaceAlertKind = Schema.Literals([
	'automation',
	'integration',
	'ai_spend',
	'test'
]);
export type WorkspaceAlertKind = typeof WorkspaceAlertKind.Type;

export const WorkspaceAlertEvent = Schema.Struct({
	id: Schema.String,
	at: Schema.String,
	kind: WorkspaceAlertKind,
	key: Schema.String,
	title: Schema.String,
	detail: Schema.String,
	emailed: Schema.Array(Schema.String),
	inbox: Schema.Number
});
export type WorkspaceAlertEvent = typeof WorkspaceAlertEvent.Type;

export const WorkspaceAlertsState = Schema.Struct({
	settings: WorkspaceAlerts,
	history: Schema.Array(WorkspaceAlertEvent),
	ai_monthly_cap: Schema.NullOr(Schema.Number),
	ai_monthly_spent: Schema.Number,
	admin_emails: Schema.Array(Schema.String)
});
export type WorkspaceAlertsState = typeof WorkspaceAlertsState.Type;

export const WorkspaceAlertTestResult = Schema.Struct({
	sent: Schema.Boolean,
	emailed: Schema.Array(Schema.String),
	inbox: Schema.Number,
	reason: Schema.optionalKey(Schema.String)
});
export type WorkspaceAlertTestResult = typeof WorkspaceAlertTestResult.Type;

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

// ── Run cause & state ────────────────────────────────────────────────────────────────────────────────────────

export const RunCause = Schema.Literals([
	'cron',
	'effect',
	'event',
	'schedule',
	'wake',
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
	'waiting',
	'succeeded',
	'failed',
	'stopped',
	'skipped'
]);
export type RunState = typeof RunState.Type;

// ── Approval flow snapshot ───────────────────────────────────────────────────────────────────────────────────

const Gate = Schema.Struct({
	name: Schema.optionalKey(Schema.String),
	teams: Schema.Array(Schema.String),
	users: Schema.Array(Schema.String),
	required: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
}).check(
	Schema.makeFilter(
		(g) =>
			g.teams.length > 0 ||
			g.required <= new Set(g.users).size ||
			`required (${g.required}) exceeds unique users (${new Set(g.users).size}) when teams is empty.`
	)
);
export type GateSnapshot = typeof Gate.Type;

const SingleGateStep = Schema.Struct({
	name: Schema.String,
	teams: Schema.Array(Schema.String),
	users: Schema.Array(Schema.String),
	required: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
	all: Schema.optionalKey(Schema.Never)
}).check(
	Schema.makeFilter((s) => {
		const req = s.required ?? 1;
		return (
			s.teams.length > 0 ||
			req <= new Set(s.users).size ||
			`required (${req}) exceeds unique users (${new Set(s.users).size}) when teams is empty.`
		);
	})
);
const ParallelGateStep = Schema.Struct({
	name: Schema.String,
	teams: Schema.Array(Schema.String),
	users: Schema.Array(Schema.String),
	required: Schema.optionalKey(Schema.Never),
	all: Schema.Array(Gate).check(Schema.isMinLength(1))
}).check(
	Schema.makeFilter((s) => {
		const gateTeams = new Set(s.all.flatMap((g) => g.teams));
		const gateUsers = new Set(s.all.flatMap((g) => g.users));
		return (
			(s.teams.every((t) => gateTeams.has(t)) && s.users.every((u) => gateUsers.has(u))) ||
			'parallel step outer teams/users must be a subset of its sub-gates.'
		);
	})
);
const Step = Schema.Union([ParallelGateStep, SingleGateStep]);
export type StepSnapshot = typeof Step.Type;

export const ApprovalSnapshot = Schema.Struct({
	kind: Schema.Literal('steps'),
	steps: Schema.Array(Step).check(Schema.isMinLength(1)),
	superseded_by: Schema.Array(Schema.String),
	distinct_approvers: Schema.optionalKey(Schema.Boolean)
});
export type ApprovalSnapshot = typeof ApprovalSnapshot.Type;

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
