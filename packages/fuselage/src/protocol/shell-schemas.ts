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
/** What translating records may cost a month (USD), inside the workspace's own cap, until an administrator says otherwise. */
export const TRANSLATION_USD = 5;
const ModelPick = Schema.NullOr(Schema.String).pipe(
	Schema.withDecodingDefaultKey(Effect.succeed(null))
);
/**
 * Monthly caps in USD (`translation`: of keeping records in each language), allowed models, model class overrides
 * (`system1`, `system2`, `strong`), and system-agent caps.
 */
export const AgentSettings = Schema.Struct({
	monthly: Schema.NullOr(Usd),
	member: Schema.NullOr(Usd),
	translation: Schema.NullOr(Usd).pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(TRANSLATION_USD))
	),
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

// ── Norbius's memory (`engine/agent/memory.ts`) ──────────────────────────────────────────────────────────────

/** Whose note it is: a member's, or the whole workspace's. */
export const MemoryScope = Schema.Literals(['personal', 'workspace']);
export type MemoryScope = typeof MemoryScope.Type;
/** `current`: Norbius uses it; `superseded`: a newer note replaces it; `obsolete`: no longer relevant. */
export const MemoryStatus = Schema.Literals(['current', 'superseded', 'obsolete']);
export type MemoryStatus = typeof MemoryStatus.Type;
/** A title and a text as they may be saved, whitespace around them dropped. */
export const MemoryText = {
	title: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
	text: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(2000))
};
export const MemoryNote = Schema.Struct({
	id: Schema.String,
	scope: MemoryScope,
	title: Schema.String,
	text: Schema.String,
	saved_by: Schema.NullOr(Schema.String),
	/** When its text last changed, and when it was first saved. */
	at: Schema.String,
	created: Schema.String,
	revision: Schema.Number,
	concepts: Schema.Array(Schema.String),
	status: MemoryStatus,
	/** The note that replaced it, while it is still there. */
	superseded_by: Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String }))
});
export type MemoryNote = typeof MemoryNote.Type;
export const MemoryList = Schema.Struct({ notes: Schema.Array(MemoryNote) });
/** Whose notes an administrator may open: the workspace's (`id` null) or a member's, with how many are kept and current. */
export const MemoryOwner = Schema.Struct({
	id: Schema.NullOr(Schema.String),
	name: Schema.NullOr(Schema.String),
	notes: Schema.Number,
	current: Schema.Number
});
export type MemoryOwner = typeof MemoryOwner.Type;
export const MemoryOwners = Schema.Struct({ owners: Schema.Array(MemoryOwner) });
/** A new note, or an edit of the one its `id` and reviewed `revision` name; an edit keeps its scope and status. */
export const SaveMemory = Schema.Union([
	Schema.Struct({ scope: MemoryScope, ...MemoryText }),
	Schema.Struct({ id: Schema.String, revision: Schema.Number, ...MemoryText })
]);
export type SaveMemory = typeof SaveMemory.Type;
/** The note its `id` and reviewed `revision` name. */
export const MemoryRef = Schema.Struct({ id: Schema.String, revision: Schema.Number });
/** The upkeep pass: whether it runs, and what its last pass did. */
export const MemoryUpkeep = Schema.Struct({
	on: Schema.Boolean,
	last: Schema.NullOr(
		Schema.Struct({
			at: Schema.String,
			reviewed: Schema.Number,
			merged: Schema.Number,
			superseded: Schema.Number,
			obsolete: Schema.Number
		})
	)
});
export type MemoryUpkeep = typeof MemoryUpkeep.Type;
/** Until an administrator turns it off, the upkeep pass runs after notes change. */
export const MEMORY_UPKEEP: MemoryUpkeep = { on: true, last: null };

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
