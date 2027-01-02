// What a member's page and a script of Norbius's read of the workspace beside its records, and set: its runs, its log, its
// audit trail and its settings. One declaration for both (`PageContext`, `ScriptCtx`), answered by the same server code.
import type { AuditQuery, AuditRecord, AuditSummary, LogMaker } from '@norbital-ai/host-api';
import type { RunView } from '../engine/runs/rows.ts';
import type { PageCall, Query } from '../page/page-fuselage.ts';
import type {
	AccessSettings,
	Retention,
	RunCause,
	RunState,
	WorkspaceAlerts
} from '../protocol/shell-schemas.ts';
import type { WorkspaceThemeDataType, WorkspaceThemeUpdate } from './theme.ts';
import type { Given } from './fields.ts';
import type { AutomationName } from './names.ts';
import type { StartInput } from './runtime/facilities.ts';
import type { Id, Json } from './values.ts';

type Failed = { readonly _tag: 'ShellError'; readonly code: string; readonly message: string };
type Call<A> = PageCall<A, Failed>;

/** One run, as the reader may see it (`detail`): its input, result and attempts are absent where they may not. */
export type Run = RunView;
/** Which runs: equality on a run's `id`, `status`, `cause` or the whole input automation `A` declares, and the instants it was due between. */
export type RunsWhere<A> = {
	readonly id?: { readonly eq: string };
	readonly status?: { readonly eq: RunState };
	readonly cause?: { readonly eq: RunCause };
	readonly due_at?: { readonly gte?: string; readonly lt?: string };
	readonly input?: { readonly eq: Given<StartInput<A>> };
};
/** Which runs, and a page of them: at most `limit` (100, up to 500), going on from the `next` of the page before. */
export type RunsRead = { readonly limit?: number; readonly after?: string | null } & (
	| {
			readonly automation?: AutomationName;
			readonly where?: Omit<RunsWhere<never>, 'input'> & { readonly input?: never };
	  }
	| {
			[A in AutomationName]: { readonly automation: A; readonly where?: RunsWhere<A> };
	  }[AutomationName]
);
/** The run ledger, live, newest first. */
export interface Runs {
	/**
	 * The runs of one `automation`, or without one of every one, that the reader may see and `where` matches. The host filters
	 * before it counts, and an `input` condition matches only a run whose input the reader may read. A run's log is
	 * `ctx.logs.list({ run })`.
	 * @example
	 * const failed = ctx.runs.list({ where: { status: { eq: 'failed' } }, limit: 20 });
	 * const last = ctx.runs.list({ automation: 'close_month', limit: 1 });
	 */
	list(read?: RunsRead): Query<{ readonly rows: readonly Run[]; readonly next: string | null }>;
	/** Stops a queued or running run its reader sees in full, and answers it as it then is. */
	stop(id: string): Call<Run>;
}

/** What the log is asked. */
export type LogsRead = {
	/** Instants: `since` inclusive, `until` exclusive. */
	readonly since?: string;
	readonly until?: string;
	/** This severity or worse. */
	readonly level?: 'info' | 'warn' | 'error';
	/** Exact severities to include. */
	readonly levels?: readonly ('info' | 'warn' | 'error')[];
	/** Words of the line. */
	readonly text?: string;
	/** Who or what made the line (one maker or several). */
	readonly by?: LogMaker | readonly LogMaker[];
	/** Exact event name(s) to include. */
	readonly event?: string | readonly string[];
	/** Exact event names to exclude. */
	readonly exclude_events?: readonly string[];
	/** The person behind it: who acted, whom the assistant served, who started the run, whose own account it is (a `sys_user` id). */
	readonly person?: string;
	readonly automation?: string;
	/** A `sys_envoy` id. */
	readonly envoy?: string;
	/** One connection's lines, by its `sys_integration` id or its name: what it read, sent and failed at, and who changed it. */
	readonly connection?: string;
	readonly run?: string;
	readonly conversation?: string;
	/** Exact invocation id. */
	readonly invocation?: string;
	/** Lines in one answer, 1 to 200 (default 50). */
	readonly limit?: number;
	/** The `next` of the answer before; null asks for the first. */
	readonly after?: string | null;
};
/** One line of the log: who or what made it, and the person, automation, envoy and connection behind it, as they are asked for. */
export type LogLine = {
	readonly id: string;
	readonly at: string;
	readonly level: 'info' | 'warn' | 'error';
	readonly event: string;
	readonly by: LogMaker | null;
	readonly person: string | null;
	readonly automation: string | null;
	readonly envoy: string | null;
	readonly connection: string | null;
	readonly run: string | null;
	readonly conversation: string | null;
	readonly invocation: string | null;
	/** What else the line holds, the names its ids have now among it (`person_name`, `envoy_name`, `connection_name`). */
	readonly attributes: { readonly [key: string]: Json };
};

/** One audited event: `model`, `record` and `revision` are what it was done to. */
export type AuditLine = Omit<AuditSummary, 'subject'> & {
	readonly model: string | null;
	readonly record: string | null;
	readonly revision: number | null;
};
/** What the audit trail is asked, `after` as `ctx.logs.list` takes it. */
export type AuditRead = Omit<AuditQuery, 'after'> & { readonly after?: string | null };
/** One audited event with what it was given. */
export type AuditDetail = AuditLine & Pick<AuditRecord, 'payload'>;

/** The workspace's settings as they stand. */
export type SettingsNow = {
	/** The models Norbius uses and members may choose, triaging/MCP flags, and whether automations may start agents of their own. */
	readonly agent: AgentChoice;
	readonly retention: Retention;
	readonly access: AccessSettings;
	/** Runtime workspace visual theme (`null` = Fuselage default Warm Paper). */
	readonly theme: WorkspaceThemeDataType | null;
	/** Which alerts administrators get; a null `ai_spend_threshold_pct` is no alert of the month's AI spend. */
	readonly alerts: WorkspaceAlerts;
	/** Self sign-up: the means the workspace declares and whether it is open; `null` when it declares none. */
	readonly signup: { readonly via: readonly ('email' | 'phone')[]; readonly open: boolean } | null;
	/** Job automations currently turned off by an administrator. */
	readonly disabled_automations: readonly string[];
};
/** What of the assistant's settings is set here; its spending limits are the Settings page's alone. */
export type AgentChoice = {
	readonly system1: string | null;
	readonly system2: string | null;
	readonly models: readonly string[];
	readonly triage: boolean;
	readonly personal_mcp: boolean;
	readonly system: { readonly automations: boolean };
};
/** Someone to invite: by email, mobile number or both. */
export type Invitee = {
	readonly email?: string;
	readonly phone?: string;
	readonly team?: Given<Id<'sys_team'>> | null;
	readonly external?: boolean;
	/** The record of the workspace that is this person, by its model and id: what their `actor.party` names once they accept. */
	readonly party?: { readonly model: string; readonly id: string };
};
/**
 * One channel a staff member's notices may go out on beyond their inbox: `'email'`, `'sms'`, or a workspace
 * conversation connection that carries notifications (`channel` is its id, and it says its name and integration).
 * `address` is where it reaches them, null when they have none there, so it cannot be switched on; `linkable` says they
 * give it themself by sending a code.
 */
export type NoticeChannel = (
	| { readonly kind: 'email' }
	| { readonly kind: 'sms' }
	| { readonly kind: 'connection'; readonly name: string; readonly integration: string }
) & {
	readonly channel: string;
	readonly on: boolean;
	readonly address: string | null;
	readonly linkable: boolean;
	readonly offered: boolean;
};
/** Where a member's notices go away from the workspace: every notice is in their inbox, and on each channel that is on. */
export type NoticeChoice = { readonly channels: readonly NoticeChannel[] };
/**
 * The workspace's settings, an administrator's, but `notifications`, each member's own. A `set_*` takes the keys it changes
 * and answers the whole as it now stands. Members, teams, invitations and connections are records: `ctx.query.sys_user`.
 */
export interface Settings {
	get(): Call<SettingsNow>;
	set_agent(
		change: Partial<Omit<AgentChoice, 'system'>> & {
			readonly system?: Partial<AgentChoice['system']>;
		}
	): Call<AgentChoice>;
	set_retention(change: Partial<Retention>): Call<Retention>;
	set_access(change: Partial<AccessSettings>): Call<AccessSettings>;
	/** Updates or resets (`{ reset: true }`) the workspace's runtime visual theme. */
	set_theme(change: WorkspaceThemeUpdate): Call<WorkspaceThemeDataType | null>;
	set_alerts(change: Partial<WorkspaceAlerts>): Call<WorkspaceAlerts>;
	setSignup(change: { readonly open: boolean }): Call<{ readonly open: boolean }>;
	/** Turns a declared `mode: 'job'` automation on or off; turning it off stops waiting queued runs and deletes armed timers. */
	set_automation_enabled(input: {
		readonly automation: string;
		readonly enabled: boolean;
	}): Call<{ readonly automation: string; readonly enabled: boolean; readonly stopped: number }>;
	/** Sends 1 to 1,000 invitations together; `failed` holds those whose message could not be sent, for `resendInvitation`. */
	inviteMany(input: { readonly invitations: readonly Invitee[] }): Call<{
		readonly ids: readonly Id<'sys_invitation'>[];
		readonly failed: readonly Id<'sys_invitation'>[];
	}>;
	revokeInvitation(input: {
		readonly id: Given<Id<'sys_invitation'>>;
	}): Call<{ readonly id: Id<'sys_invitation'> }>;
	resendInvitation(input: {
		readonly id: Given<Id<'sys_invitation'>>;
	}): Call<{ readonly id: Id<'sys_invitation'> }>;
	/** Switches one channel on or off for the reader's notices, or for `member`'s when an administrator asks. */
	notifications(change: {
		readonly member?: string;
		readonly channel: string;
		readonly on: boolean;
	}): Call<NoticeChoice>;
}

/** The workspace's own ledgers and settings, for a member. The log, the audit trail and the settings are an administrator's. */
export interface WorkspaceClient {
	readonly runs: Runs;
	/**
	 * The workspace's log, newest first: what its people, automations, connections and assistant did and what went wrong. An
	 * administrator reads all of it, a member that of their own connection (`connection`) or of a run they see in full (`run`).
	 * @example
	 * const { rows } = yield* ctx.logs.list({ level: 'error', since: '2026-12-01T00:00:00Z' });
	 */
	readonly logs: {
		list(
			read?: LogsRead
		): Call<{ readonly rows: readonly LogLine[]; readonly next: string | null }>;
	};
	/** Who did what, newest first, for 30 days: an administrator's. `get` adds what the event was given. */
	readonly audit: {
		list(
			query?: AuditRead
		): Call<{ readonly rows: readonly AuditLine[]; readonly next: string | null }>;
		get(id: string): Call<AuditDetail | null>;
	};
	readonly settings: Settings;
}
