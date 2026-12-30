// Browser-safe protocol Schemas shared between the shell client (`shell/api-types.ts`) and the server engine.
// Keep this module strictly free of `../engine/*` and `@norbital-ai/store` root imports so server SQL never enters `shell-*.js`.
import { Effect, Schema, SchemaTransformation } from 'effect';

// ── Workspace alerts ─────────────────────────────────────────────────────────────────────────────────────────

const defaultOn = Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true)));

/** Which system notifications a workspace sends; a `null` threshold disables AI budget alerts. */
export const WorkspaceAlerts = Schema.Struct({
	automation_failed: defaultOn,
	integration_failed: defaultOn,
	ai_spend_threshold_pct: Schema.NullOr(
		Schema.Number.check(
			Schema.isInt(),
			Schema.isGreaterThanOrEqualTo(1),
			Schema.isLessThanOrEqualTo(100)
		)
	),
	storage_nearly_full: defaultOn,
	maintenance: defaultOn,
	deployments: defaultOn,
	bulletin_admin: defaultOn,
	bulletin_email: defaultOn
});
export type WorkspaceAlerts = typeof WorkspaceAlerts.Type;

export const DEFAULT_WORKSPACE_ALERTS: WorkspaceAlerts = {
	automation_failed: true,
	integration_failed: true,
	ai_spend_threshold_pct: 80,
	storage_nearly_full: true,
	maintenance: true,
	deployments: true,
	bulletin_admin: true,
	bulletin_email: true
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
	translation: Schema.NullOr(Usd),
	policies: Schema.Record(Schema.String, Usd),
	models: Schema.Array(Schema.String),
	system1: ModelPick,
	system2: ModelPick,
	strong: Schema.optionalKey(Schema.NullOr(Schema.String)),
	triage: Schema.optionalKey(Schema.Boolean),
	/** Whether internal staff members may connect their own personal MCP servers (`personal_mcp`). Defaults to `false`. */
	personal_mcp: Schema.optionalKey(Schema.Boolean),
	system: Schema.Struct({
		automations: Schema.Boolean,
		monthly: Schema.NullOr(Usd),
		task: Schema.NullOr(Usd)
	})
});
export type AgentSettings = typeof AgentSettings.Type;

// ── Retention settings ───────────────────────────────────────────────────────────────────────────────────────

const clampInt = (n: number, min: number, max: number): number =>
	Math.min(max, Math.max(min, Math.trunc(n)));

const RetentionDays = Schema.Int.check(
	Schema.isGreaterThanOrEqualTo(7),
	Schema.isLessThanOrEqualTo(365)
);
const retentionDays = (n: number) =>
	RetentionDays.pipe(Schema.withDecodingDefaultKey(Effect.succeed(n)));
export const Retention = Schema.Struct({
	notifications_days: retentionDays(30),
	runs_days: retentionDays(90)
});
export type Retention = typeof Retention.Type;
export const RETENTION_DEFAULTS: Retention = Schema.decodeUnknownSync(Retention)({});

const StoredRetentionRaw = Schema.StructWithRest(
	Schema.Struct({
		notifications_days: Schema.optionalKey(Schema.Int),
		runs_days: Schema.optionalKey(Schema.Int)
	}),
	[Schema.Record(Schema.String, Schema.Unknown)]
);
const StoredRetentionTarget = Schema.Struct({
	notifications_days: RetentionDays,
	runs_days: RetentionDays
});
/** Lenient read decoder for persisted `sys_config 'retention'` rows: strips removed keys and clamps legacy `<7` or `>365` values into `[7, 365]`. */
export const StoredRetention = StoredRetentionRaw.pipe(
	Schema.decodeTo(
		StoredRetentionTarget,
		SchemaTransformation.transform({
			decode: (raw) => ({
				notifications_days:
					raw.notifications_days === undefined ? 30 : clampInt(raw.notifications_days, 7, 365),
				runs_days: raw.runs_days === undefined ? 90 : clampInt(raw.runs_days, 7, 365)
			}),
			encode: (value) => value
		})
	)
);

export const RetentionPreview = Schema.Struct({
	last_pass_day: Schema.NullOr(Schema.String),
	runs: Schema.Struct({
		total_finished: Schema.Int,
		older_than: Schema.Record(Schema.String, Schema.Int),
		outbox_older_than: Schema.Record(Schema.String, Schema.Int),
		channel_notices_older_than: Schema.Record(Schema.String, Schema.Int)
	}),
	notifications: Schema.Struct({
		total_read: Schema.Int,
		total_unread: Schema.Int,
		older_than: Schema.Record(Schema.String, Schema.Int)
	})
});
export type RetentionPreview = typeof RetentionPreview.Type;

// ── Access settings ──────────────────────────────────────────────────────────────────────────────────────────

const InvitationDays = Schema.Int.check(
	Schema.isGreaterThanOrEqualTo(1),
	Schema.isLessThanOrEqualTo(90)
);
const SessionDays = Schema.Int.check(
	Schema.isGreaterThanOrEqualTo(1),
	Schema.isLessThanOrEqualTo(365)
);
export const AccessSettings = Schema.Struct({
	invitation_days: InvitationDays.pipe(Schema.withDecodingDefaultKey(Effect.succeed(7))),
	session_days: SessionDays.pipe(Schema.withDecodingDefaultKey(Effect.succeed(7)))
});
export type AccessSettings = typeof AccessSettings.Type;
export const ACCESS_DEFAULTS: AccessSettings = Schema.decodeUnknownSync(AccessSettings)({});

const StoredAccessRaw = Schema.StructWithRest(
	Schema.Struct({
		invitation_days: Schema.optionalKey(Schema.Int),
		session_days: Schema.optionalKey(Schema.Int)
	}),
	[Schema.Record(Schema.String, Schema.Unknown)]
);
const StoredAccessTarget = Schema.Struct({
	invitation_days: InvitationDays,
	session_days: SessionDays
});
/** Lenient read decoder for persisted `sys_config 'access'` rows: strips excess keys and clamps legacy `invitation_days > 90` to `90`. */
export const StoredAccessSettings = StoredAccessRaw.pipe(
	Schema.decodeTo(
		StoredAccessTarget,
		SchemaTransformation.transform({
			decode: (raw) => ({
				invitation_days:
					raw.invitation_days === undefined ? 7 : clampInt(raw.invitation_days, 1, 90),
				session_days: raw.session_days === undefined ? 7 : clampInt(raw.session_days, 1, 365)
			}),
			encode: (value) => value
		})
	)
);

// ── Policy inspector catalogue ───────────────────────────────────────────────────────────────────────────────

export const PolicyLimitView = Schema.Struct({
	key: Schema.String,
	rate: Schema.String,
	per: Schema.Literals(['actor', 'ip', 'sender', 'subject', 'envoy']),
	source: Schema.Literals(['workspace', 'default', 'platform'])
});
export type PolicyLimitView = typeof PolicyLimitView.Type;

export const PolicyGrantView = Schema.Struct({
	model: Schema.String,
	queries: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			scoped: Schema.Boolean,
			scopes: Schema.Record(Schema.String, Schema.JsonObject),
			history: Schema.Boolean
		})
	),
	create: Schema.NullOr(
		Schema.Struct({
			restricted_fields: Schema.Boolean,
			conditional: Schema.Boolean,
			verdict: Schema.Boolean
		})
	),
	update: Schema.NullOr(
		Schema.Struct({
			restricted_fields: Schema.Boolean,
			conditional: Schema.Boolean,
			verdict: Schema.Boolean,
			moves: Schema.NullOr(
				Schema.Record(
					Schema.String,
					Schema.Union([Schema.Literal('all'), Schema.Array(Schema.String)])
				)
			)
		})
	),
	delete: Schema.NullOr(
		Schema.Struct({
			conditional: Schema.Boolean,
			verdict: Schema.Boolean
		})
	),
	erase: Schema.Boolean
});
export type PolicyGrantView = typeof PolicyGrantView.Type;

export const PolicySummary = Schema.Struct({
	name: Schema.String,
	audience: Schema.Literals(['member', 'external', 'visitor', 'kiosk', 'system']),
	extends: Schema.Array(Schema.String),
	description: Schema.String,
	grants: Schema.Array(PolicyGrantView),
	capabilities: Schema.Struct({
		apps: Schema.Array(Schema.String),
		automations: Schema.Array(Schema.String),
		syncs: Schema.Array(Schema.String),
		tools: Schema.Array(Schema.String),
		personal_connections: Schema.Array(Schema.String)
	}),
	limits: Schema.Array(PolicyLimitView),
	has_custom_limits: Schema.Boolean,
	used_by: Schema.Struct({
		teams: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
		envoys: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
		automations: Schema.Array(Schema.String),
		public_apps: Schema.Array(Schema.String),
		public_kiosks: Schema.Array(Schema.String),
		member_kiosks: Schema.Array(Schema.String),
		mcp_servers: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
		signup: Schema.Boolean
	})
});
export type PolicySummary = typeof PolicySummary.Type;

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

// ── Queue job automations ────────────────────────────────────────────────────────────────────────────────────

export const QueueAutomationTrigger = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal('cron'),
		cron: Schema.String,
		zone: Schema.Union([
			Schema.String,
			Schema.Struct({ model: Schema.String, field: Schema.String })
		]),
		rest: Schema.optionalKey(Schema.String)
	}),
	Schema.Struct({
		kind: Schema.Literal('time'),
		model: Schema.String,
		at: Schema.String,
		offset: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
		every: Schema.optionalKey(Schema.String),
		time: Schema.optionalKey(Schema.String),
		zone: Schema.optionalKey(Schema.String)
	}),
	Schema.Struct({
		kind: Schema.Literal('write'),
		model: Schema.String,
		verbs: Schema.Array(Schema.String),
		changed: Schema.optionalKey(Schema.Array(Schema.String)),
		enters: Schema.optionalKey(Schema.Boolean)
	})
]);
export type QueueAutomationTrigger = typeof QueueAutomationTrigger.Type;

export const QueueAutomationLastRun = Schema.Struct({
	id: Schema.String,
	status: RunState,
	cause: RunCause,
	due_at: Schema.String,
	finished_at: Schema.NullOr(Schema.String),
	error_code: Schema.NullOr(Schema.String)
});
export type QueueAutomationLastRun = typeof QueueAutomationLastRun.Type;

export const QueueAutomationItem = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	policies: Schema.Array(Schema.String),
	enabled: Schema.Boolean,
	can_toggle: Schema.Boolean,
	can_run: Schema.Boolean,
	needs_input: Schema.Boolean,
	triggers: Schema.Array(QueueAutomationTrigger),
	waiting_count: Schema.Int,
	running_count: Schema.Int,
	last_run: Schema.NullOr(QueueAutomationLastRun)
});
export type QueueAutomationItem = typeof QueueAutomationItem.Type;

export const QueueAutomationsAnswer = Schema.Struct({
	automations: Schema.Array(QueueAutomationItem),
	disabled_count: Schema.Int
});
export type QueueAutomationsAnswer = typeof QueueAutomationsAnswer.Type;

export const SetAutomationEnabledResult = Schema.Struct({
	automation: Schema.String,
	enabled: Schema.Boolean,
	stopped: Schema.Int
});
export type SetAutomationEnabledResult = typeof SetAutomationEnabledResult.Type;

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
