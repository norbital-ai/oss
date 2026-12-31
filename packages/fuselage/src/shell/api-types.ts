// The shell routes' client (`shell_api`) as Effects: each member answers its value or fails with `ShellError`,
// the `Answer<T>` refusal (the wire error, its HTTP status, and on a signed-out boot the workspace the access pages
// show). Agent acts answer their `Outcome`: a refusal there is a business answer the panel renders. Shared by
// the implementation in `runtime.ts` and the Svelte components that run it on the ui edge.
import { Schema, type Effect } from 'effect';
import type { FileRef } from '@norbital-ai/store/kind';
import { ConnectionState, ConnectionStatus } from '../decl/runtime/connection.ts';
import { IntegrationScope, type Attachment } from '../decl/runtime/integration.ts';
import { ClassifierConfigSchema } from '../decl/message-import.ts';
import { ListeningScope } from '../engine/integrations/scope.ts';
import { SyncDeadLetter, SyncHealth } from '../engine/sync/health-schema.ts';
import type { Json } from '../decl/values.ts';
import {
	AiCatalogSchema,
	AiModelSchema,
	CustomSkillOrigin,
	HostSurface,
	InstalledSkill,
	SkillScope,
	type SentFeedback,
	type SkillInstall,
	type SkillReview,
	type SkillSource,
	type StudioInspectInput,
	type StudioInspection,
	type StudioOp,
	type StudioView
} from '@norbital-ai/host-api';
import type { ActOutcome } from '../engine/contracts.ts';
import type { InboxRequest } from '../engine/approvals/inbox.ts';
import type { RunView } from '../engine/runs/rows.ts';
import type {
	LogLine,
	NoticeChoice,
	SettingsNow,
	WorkspaceClient
} from '../decl/workspace-client.ts';
import { LogLineAnswer } from '../protocol/workspace-client.ts';
import {
	AccessSettings,
	AgentSettings,
	ConversationFile,
	MemoryList,
	MemoryOwners,
	MemoryUpkeep,
	PolicySummary,
	QueueAutomationsAnswer,
	Retention,
	RetentionPreview,
	RunCause,
	RunState,
	SetAutomationEnabledResult,
	WorkspaceAlerts,
	WorkspaceAlertsState,
	type SaveMemory
} from '../protocol/shell-schemas.ts';
import { RunAttempt, RunError } from '../engine/runs/attempt.ts';
import {
	type ActEdits,
	AgentConversation,
	AgentRow,
	Driver,
	EngineActorSchema,
	InstanceMessage,
	NoticeRow,
	NotificationChannels,
	type NotificationLinkCode,
	RunTriggerViewSchema
} from '../protocol/schema.ts';
import { ApprovalViewSchema } from '../protocol/approval-view.ts';
import {
	AutomationExposureSchema,
	FieldsSchema,
	ModelExposureSchema
} from '../protocol/public-page.ts';
import type { PushBody, WireRead } from '../protocol/wire.ts';
import type { integration_client, integration_offers } from '../page/integrations.ts';
import type { Settings } from './settings/data.ts';
import type { SignInMethods } from './host.ts';
import type { NavNode, ShellBoot, SkillTier } from './nav.ts';
import { ManifestItemSchema } from './finder/manifest.ts';
import { ReadCatalog } from '../protocol/read-answer.ts';
import { OperationOutputs } from '../protocol/output-contract.ts';
import { WorkspaceThemeData } from '../decl/theme.ts';

const Optional = Schema.optionalKey(Schema.String);
/** How a held call's card is approved: `session` allows similar calls too, `edits` are the rows the person changed. */
export type CardApproval = { readonly session: boolean; readonly edits: ActEdits | undefined };
/** The `sys_message.confirm` input of a card's answer. */
export const card_answer = (message: string, approve: boolean, approval?: CardApproval) => ({
	message,
	approve,
	...(approval?.session === true ? { session: true } : {}),
	...(approval?.edits === undefined ? {} : { edits: approval.edits })
});
export const RestartChat = Schema.Struct({
	conversation: Schema.String,
	message: AgentRow,
	mode: Schema.NullOr(Schema.Literals(['agent', 'plan', 'compact']))
});
/** A workspace as the access pages show it (`ShellBoot['workspace']`): name, locale, zone, logo, environment, handle. */
export const ShellWorkspace = Schema.Struct({
	name: Schema.String,
	locale: Schema.String,
	languages: Schema.optionalKey(Schema.Array(Schema.String)),
	tz: Schema.String,
	logo: Optional,
	theme: Schema.optionalKey(WorkspaceThemeData),
	environment: Optional,
	handle: Optional,
	apex: Optional,
	sso: Optional,
	live: Optional,
	recovery: Optional,
	billing: Optional,
	organization: Schema.optionalKey(Schema.Literal(true)),
	organization_rename_url: Optional,
	skills: Schema.optionalKey(Schema.Literal(true)),
	feedback: Schema.optionalKey(Schema.Literal(true)),
	usage: Schema.optionalKey(Schema.Literal(true))
});
/** One read-only platform or authoring skill (`system` tier). */
export const SystemSkill = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	category: Schema.Literals(['platform', 'authoring']),
	files: Schema.Array(Schema.String)
});
export type SystemSkill = typeof SystemSkill.Type;
/** One workspace-source (`src/agent/skill/*`) or personal custom skill (`custom` tier). */
export const CustomSkillEntry = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal('workspace'),
		name: Schema.String,
		description: Schema.String,
		files: Schema.Array(Schema.String),
		path: Schema.String
	}),
	Schema.Struct({
		kind: Schema.Literal('personal'),
		name: Schema.String,
		description: Schema.String,
		files: Schema.Array(Schema.String),
		origin: CustomSkillOrigin,
		active: Schema.Boolean,
		updated_at: Schema.String
	})
]);
export type CustomSkillEntry = typeof CustomSkillEntry.Type;
/** Three-tier dual-scope skills response (`GET /__fuselage/shell/skills?scope=...`). */
export const ScopedSkillsAnswer = Schema.Struct({
	scope: SkillScope,
	system: Schema.Array(SystemSkill),
	external: Schema.Array(InstalledSkill),
	custom: Schema.Array(CustomSkillEntry)
});
export type ScopedSkillsAnswer = typeof ScopedSkillsAnswer.Type;
/** Bounded UTF-8 text of one skill file (`GET /__fuselage/shell/skills/file?...`). */
export const SkillFileAnswer = Schema.Struct({
	path: Schema.String,
	content: Schema.String,
	editable: Schema.Boolean
});
export type SkillFileAnswer = typeof SkillFileAnswer.Type;
/** A shell route refused the call: its code and message, the HTTP status (`0`: unreachable), and the workspace when signed out. */
export class ShellError extends Schema.TaggedError<ShellError>()('ShellError', {
	code: Schema.String,
	message: Schema.String,
	status: Schema.Number,
	workspace: Schema.optionalKey(ShellWorkspace)
}) {}

type Call<A> = Effect.Effect<A, ShellError>;
/** Declared file outputs on a run whose result the caller may read in full. */
export type RunDetail = RunView & {
	readonly files?: readonly FileRef[];
	/** The run's latest log lines, oldest first, or why the store could not answer; only for a reader of its input. */
	readonly logs?: string | readonly LogLine[];
	readonly log_access?: string;
};
/** One agent act: its outcome (a refusal included), or the route's refusal. */
type AgentAct = Call<ActOutcome>;
/** An invitation as its link shows it. */
export const Invitation = Schema.Struct({
	email: Schema.NullOr(Schema.String),
	phone: Schema.NullOr(Schema.String),
	team: Schema.NullOr(Schema.String),
	external: Schema.Boolean,
	status: Schema.Literals(['open', 'accepted', 'revoked', 'expired'])
});
export type Invitation = typeof Invitation.Type;
/** A pending email change as its verification link shows it. */
export const EmailChange = Schema.Struct({
	email: Schema.String,
	name: Schema.NullOr(Schema.String),
	status: Schema.Literals(['open', 'expired'])
});
export type EmailChange = typeof EmailChange.Type;
export const EmailChangeConfirmed = Schema.Struct({ email: Schema.String });
export type EmailChangeConfirmed = typeof EmailChangeConfirmed.Type;
/** Availability check result from the host's workspace rename endpoint (`GET ${renameUrl}/check?handle=...`). */
export const WorkspaceRenameCheck = Schema.Union([
	Schema.Struct({
		available: Schema.Literal(true),
		current: Schema.String,
		handle: Schema.String,
		url: Schema.String
	}),
	Schema.Struct({
		available: Schema.Literal(false),
		reason: Schema.Literals(['invalid', 'unchanged', 'taken']),
		current: Schema.String,
		handle: Schema.optionalKey(Schema.String)
	})
]);
export type WorkspaceRenameCheck = typeof WorkspaceRenameCheck.Type;
/** Result from the host's workspace rename endpoint (`POST ${renameUrl}`). */
export const WorkspaceRenameResult = Schema.Struct({
	handle: Schema.String,
	url: Schema.String,
	redirect: Schema.String
});
export type WorkspaceRenameResult = typeof WorkspaceRenameResult.Type;
export { WorkspaceAlerts, WorkspaceAlertsState };
export { InstanceMessage };
/** Durable sync progress and outbox counts for one integration instance. */
export const InstanceSyncHealth = SyncHealth;
export type InstanceSyncHealth = typeof InstanceSyncHealth.Type;
export const SyncReplayAnswer = Schema.Struct({ replayed: Schema.Number });
export { SyncDeadLetter };
export const SyncRetireAnswer = Schema.Struct({ retired: Schema.Number });

// ── the routes' answers, decoded once by `shell_api` ──
const Strings = Schema.Array(Schema.String);
const True = Schema.optionalKey(Schema.Literal(true));
const NullableString = Schema.NullOr(Schema.String);
// ── the settings rows (`settings/data.ts` reads them; client-safe here) ──
export const PendingEmail = Schema.Struct({
	email: Schema.String,
	expires_at: Schema.String
});
export const Member = Schema.Struct({
	id: Schema.String,
	revision: Schema.Int,
	email: NullableString,
	pending_email: Schema.optionalKey(Schema.NullOr(PendingEmail)),
	phone: NullableString,
	telegram: NullableString,
	slack: NullableString,
	discord: NullableString,
	name: NullableString,
	kind: Schema.Literals(['staff', 'external']),
	active: Schema.Boolean,
	admin: Schema.Boolean,
	team: NullableString,
	last_seen: NullableString
});
export type Member = typeof Member.Type;
export const InvitationRow = Schema.Struct({
	id: Schema.String,
	email: NullableString,
	phone: NullableString,
	team: NullableString,
	external: Schema.Boolean,
	status: Schema.Literals(['accepted', 'revoked', 'expired', 'open']),
	expires_at: Schema.String
});
export type InvitationRow = typeof InvitationRow.Type;
export const KeyRow = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	prefix: Schema.String,
	team: NullableString,
	created_by: NullableString,
	created_at: Schema.String,
	revoked_at: NullableString,
	last_used_at: NullableString
});
export type KeyRow = typeof KeyRow.Type;
import { PageLandmarks } from '../decl/runtime/app.ts';
const NavPageAnswer = Schema.Struct({
	name: Schema.String,
	title: Schema.String,
	icon: Optional,
	section: Optional,
	landmarks: Schema.optionalKey(PageLandmarks),
	portal: True,
	href: Schema.String
});
const NavNodeAnswer: Schema.Decoder<NavNode> = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal('app'),
		name: Schema.String,
		title: Schema.String,
		description: Schema.String,
		icon: Schema.String,
		banner: Optional,
		href: Schema.String,
		pages: Schema.mutable(Schema.Array(NavPageAnswer))
	}),
	Schema.Struct({
		kind: Schema.Literal('group'),
		name: Schema.String,
		title: Schema.String,
		description: Optional,
		icon: Schema.String,
		href: Schema.String,
		children: Schema.mutable(Schema.Array(Schema.suspend(() => NavNodeAnswer)))
	})
]);
export const ShellNoticeSchema = Schema.Struct({
	rename: Schema.optionalKey(
		Schema.Struct({
			from: Schema.String,
			to: Schema.String,
			url: Schema.String,
			expiresAt: Schema.Number
		})
	),
	text: Schema.String,
	tone: Schema.optionalKey(Schema.Literals(['info', 'warning'])),
	link: Schema.optionalKey(
		Schema.Struct({
			href: Schema.String,
			action: Optional
		})
	)
});
export const ShellMetaAnswer = Schema.Struct({
	client: Schema.optionalKey(Schema.String),
	notice: Schema.optionalKey(ShellNoticeSchema),
	host_surfaces: Schema.optionalKey(Schema.Array(HostSurface)),
	theme: Schema.optionalKey(Schema.NullOr(WorkspaceThemeData))
});
export type ShellMeta = typeof ShellMetaAnswer.Type;
export const ShellBootAnswer: Schema.Decoder<ShellBoot> = Schema.Struct({
	workspace: ShellWorkspace,
	actor: Schema.NullOr(EngineActorSchema),
	policies: Schema.Array(Schema.String),
	name: NullableString,
	admin: Schema.Boolean,
	preview: Schema.NullOr(
		Schema.Union([
			Schema.Struct({
				user: Schema.String,
				by: Schema.String,
				impersonate: Schema.optionalKey(Schema.Literal(true))
			}),
			Schema.Struct({ team: Schema.String, name: Schema.String, by: Schema.String }),
			Schema.Struct({ policy: Schema.String, by: Schema.String })
		])
	),
	client: Schema.optionalKey(Schema.String),
	studio_bundle: Schema.optionalKey(Schema.String),
	host_surfaces: Schema.optionalKey(Schema.Array(HostSurface)),
	notice: Schema.optionalKey(ShellNoticeSchema),
	nav: Schema.mutable(Schema.Array(NavNodeAnswer)),
	surfaces: Schema.Struct({
		inbox: Schema.Boolean,
		runs: Schema.Boolean,
		settings: Schema.Boolean,
		agent: Schema.Boolean,
		studio: Schema.Boolean
	}),
	kiosks: Schema.mutable(
		Schema.Array(
			Schema.Struct({
				name: Schema.String,
				title: Schema.String,
				icon: Optional,
				href: Schema.String
			})
		)
	),
	startable: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			description: Schema.String,
			needs_input: Schema.optionalKey(Schema.Boolean)
		})
	),
	envoys: Schema.Record(Schema.String, Schema.String),
	personal_connections: Schema.optionalKey(Strings),
	browser_sign_ins: Optional,
	push: NullableString,
	/** A staff member's notification channels (`NotificationChannels`); nobody else has any. */
	notifications: Schema.optionalKey(NotificationChannels),
	visitor: Schema.NullOr(Schema.Struct({ app: Schema.String, site_key: Optional })),
	catalog: Schema.Record(Schema.String, ModelExposureSchema),
	read_catalog: ReadCatalog,
	automations: Schema.Record(Schema.String, AutomationExposureSchema),
	operation_outputs: OperationOutputs,
	search: Schema.Array(ManifestItemSchema),
	ai_unconfigured: True,
	contract: Schema.String
});
export const SettingsAnswer: Schema.Decoder<Settings> = Schema.Struct({
	members: Schema.Array(Member),
	teams: Schema.mutable(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				name: Schema.String,
				parent: Schema.NullOr(Schema.String),
				policies: Strings
			})
		)
	),
	invitations: Schema.Array(InvitationRow),
	keys: Schema.Array(KeyRow),
	policies: Schema.mutable(Strings),
	policy_catalogue: Schema.mutable(Schema.Array(PolicySummary)),
	has_system1: Schema.Boolean,
	secrets: Schema.mutable(
		Schema.Array(
			Schema.Struct({
				name: Schema.String,
				label: Schema.String,
				set: Schema.NullOr(Schema.Boolean)
			})
		)
	),
	envoys: Schema.mutable(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				name: Schema.String,
				audience: Schema.Literals(['public', 'private']),
				task: Schema.String,
				policies: Strings,
				group_messages: Schema.Literals(['disabled', 'mention_or_reply', 'all']),
				delegation: Schema.Literals(['enabled', 'disabled']),
				triage: Schema.Boolean,
				dm: Schema.Literals(['union', 'envoy']),
				active: Schema.Boolean
			})
		)
	),
	envoy_channels: Schema.mutable(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				envoy: Schema.String,
				integration: Schema.String,
				scope: Schema.NullOr(ListeningScope),
				group_messages: Schema.NullOr(Schema.Literals(['disabled', 'mention_or_reply', 'all'])),
				active: Schema.Boolean,
				revision: Schema.Number
			})
		)
	),
	instances: Schema.mutable(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				name: Schema.String,
				integration: Schema.String,
				owner: NullableString,
				active: Schema.Boolean,
				state: ConnectionState,
				listen: Schema.NullOr(ListeningScope),
				classifier: Schema.NullOr(ClassifierConfigSchema),
				status: Schema.NullOr(ConnectionStatus),
				configuration: Schema.Json,
				revision: Schema.Number,
				delivery: Schema.Struct({
					sent: Schema.Number,
					pending: Schema.Number,
					retrying: Schema.Number,
					failed: Schema.Number,
					skipped: Schema.Number,
					nextRetry: NullableString,
					lastError: NullableString
				})
			})
		)
	),
	integrations: Schema.mutable(
		Schema.Array(
			Schema.Struct({
				name: Schema.String,
				driver: Driver,
				title: Schema.optionalKey(Schema.String),
				description: Schema.String,
				scope: Schema.optionalKey(IntegrationScope),
				custom: Schema.optionalKey(Schema.Boolean),
				declared: Schema.Boolean,
				conversation: Schema.Boolean,
				personal: Schema.Boolean,
				sends: Schema.Boolean,
				syncs: Schema.Boolean,
				configuration: FieldsSchema
			})
		)
	),
	signup: Schema.NullOr(
		Schema.Struct({ via: Schema.Array(Schema.Literals(['email', 'phone'])), open: Schema.Boolean })
	),
	retention: Retention,
	access: AccessSettings,
	theme: Schema.NullOr(WorkspaceThemeData)
});
export const AgentChoiceAnswer: Schema.Decoder<SettingsNow['agent']> = Schema.Struct({
	system1: Schema.NullOr(Schema.String),
	system2: Schema.NullOr(Schema.String),
	models: Schema.Array(Schema.String),
	triage: Schema.Boolean,
	personal_mcp: Schema.Boolean,
	system: Schema.Struct({ automations: Schema.Boolean })
});
export const SettingsNowAnswer: Schema.Decoder<SettingsNow> = Schema.Struct({
	agent: AgentChoiceAnswer,
	retention: Retention,
	access: AccessSettings,
	theme: Schema.NullOr(WorkspaceThemeData),
	signup: Schema.NullOr(
		Schema.Struct({ via: Schema.Array(Schema.Literals(['email', 'phone'])), open: Schema.Boolean })
	),
	disabled_automations: Schema.Array(Schema.String)
});
export const NoticeChoiceAnswer: Schema.Decoder<NoticeChoice> = NotificationChannels;
export const SignInMethodsAnswer: Schema.Decoder<SignInMethods> = Schema.Struct({
	email: Schema.Boolean,
	phone: Schema.Boolean,
	whatsapp: Schema.Boolean,
	signup: Schema.Array(Schema.Literals(['email', 'phone'])),
	locale: Schema.String
});
export const VerifiedAnswer = Schema.Struct({ user: Schema.String });
const RunViewBaseFields = {
	id: Schema.String,
	automation: Schema.String,
	cause: RunCause,
	trigger: Schema.NullOr(RunTriggerViewSchema),
	status: RunState,
	due_at: Schema.String,
	alive_at: Schema.NullOr(Schema.String),
	finished_at: Schema.NullOr(Schema.String),
	progress: Schema.Json,
	attempt_count: Schema.Number
};
const RunViewFullFields = {
	...RunViewBaseFields,
	detail: Schema.Literal('full'),
	error: Schema.NullOr(RunError),
	result: Schema.optionalKey(Schema.Json),
	input: Schema.Json,
	attempts: Schema.Array(RunAttempt)
};
const RunViewBriefFields = {
	...RunViewBaseFields,
	detail: Schema.Literal('brief'),
	error: Schema.NullOr(RunError)
};
const RunViewSummaryFields = {
	...RunViewBaseFields,
	detail: Schema.Literal('summary'),
	error: Schema.NullOr(Schema.Struct({ code: Schema.String }))
};
export const RunViewAnswer: Schema.Decoder<RunView> = Schema.Union([
	Schema.Struct(RunViewFullFields),
	Schema.Struct(RunViewBriefFields),
	Schema.Struct(RunViewSummaryFields)
]);
export const RunLogAnswer = Schema.Union([Schema.String, Schema.Array(LogLineAnswer)]);
const RunDetailExtras = {
	logs: Schema.optionalKey(RunLogAnswer),
	log_access: Schema.optionalKey(Schema.String),
	files: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				name: Schema.String,
				mime: Schema.String,
				size: Schema.optionalKey(Schema.Number)
			})
		)
	)
};
export const RunDetailAnswer: Schema.Decoder<RunDetail> = Schema.Union([
	Schema.Struct({ ...RunViewFullFields, ...RunDetailExtras }),
	Schema.Struct({ ...RunViewBriefFields, ...RunDetailExtras }),
	Schema.Struct({ ...RunViewSummaryFields, ...RunDetailExtras })
]);
/** The models the member may pick and the one a new conversation runs; the connected MCP servers they may use. */
export const AgentModels = Schema.Struct({
	models: Schema.Array(AiModelSchema),
	default: Schema.String,
	mcp: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String })),
	/**
	 * An administrator's: every model the System 2 provider lists, System 1's (`deciders`), the runtime settings, this
	 * month's spend (USD), what of it translating records cost (`null` where no field is translated) and the policy names.
	 */
	admin: Schema.optionalKey(
		Schema.Struct({
			catalog: Schema.Array(AiModelSchema),
			deciders: AiCatalogSchema,
			settings: AgentSettings,
			spent: Schema.Number,
			translation_spent: Schema.NullOr(Schema.Number),
			policies: Schema.Array(Schema.String)
		})
	)
});
export const Transcript = Schema.Struct({
	status: Schema.Literals(['idle', 'running', 'stopped']),
	rows: Schema.Array(AgentRow)
});
export const OlderPage = Schema.Struct({
	rows: Schema.Array(AgentRow),
	more: Schema.Boolean,
	first: Schema.Number
});

/** Complete native live-read envelopes; the stream validates every initial and patched image. */
export const ConversationsReadAnswer = Schema.Struct({ rows: Schema.Array(AgentConversation) });
export const TranscriptAccess = Schema.Literals(['writable', 'thread', 'automation', 'inspecting']);
export type TranscriptAccess = typeof TranscriptAccess.Type;
export const TranscriptReadAnswer = Schema.Struct({
	rows: Schema.Array(AgentRow),
	status: Schema.optionalKey(Transcript.fields.status),
	notify: Schema.optionalKey(Schema.Boolean),
	from: Schema.optionalKey(Schema.Number),
	access: TranscriptAccess,
	inputs: Schema.optionalKey(Schema.Array(ConversationFile)),
	outputs: Schema.optionalKey(Schema.Array(ConversationFile))
});
export const RunsReadAnswer = Schema.Struct({
	rows: Schema.Array(RunViewAnswer),
	next: Schema.NullOr(Schema.String)
});
export const InboxRequestAnswer: Schema.Decoder<InboxRequest> = Schema.Struct({
	revision: Schema.Int,
	id: Schema.String,
	model: Schema.String,
	record: Schema.String,
	action: ApprovalViewSchema.fields.action,
	rows: Schema.Int,
	requester: Schema.String,
	step: Schema.Number,
	at: Schema.String,
	by: Schema.String,
	label: Schema.NullOr(Schema.String),
	summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
	status: ApprovalViewSchema.fields.status,
	steps: ApprovalViewSchema.fields.steps,
	mine: Schema.Boolean,
	canDecide: Schema.Boolean,
	canSupersede: Schema.Boolean,
	moves: ApprovalViewSchema.fields.moves
});
export const InboxReadAnswer = Schema.Struct({
	rows: Schema.Array(NoticeRow),
	unread: Schema.Number,
	requests: Schema.Array(InboxRequestAnswer)
});
/** The member's inbox as the whole shell reads it: the bell, the device's notices, the Approvals count and the inbox page share this one live view. */
export const INBOX_READ: WireRead = { m: 'inbox', a: [{ requests: true }] };

/** The shell routes over one `fetch`, as Effects. */
import { TourPlan, TourMove, TourPosition, type TourPlanStep } from './tour.ts';
export type ShellApi = {
	tourPlan(
		input: {
			goal: string;
			page: string;
			locale: string;
			tab: string;
		},
		onStep?: (step: TourPlanStep) => void
	): Call<typeof TourPlan.Type>;
	tourMove(input: typeof TourMove.Type): Call<typeof TourPosition.Type>;
	/** The page's boot (`app` for a visitor page, `kiosk` for a kiosk); its `contract` is what later acts name. */
	boot(app?: string, kiosk?: string): Call<ShellBoot>;
	/**
	 * Lightweight release/notice check (`GET /__fuselage/shell/meta`) without re-sending static schema catalogs; with
	 * `surfaces`, the host's surfaces and their counts too.
	 */
	meta(surfaces?: boolean): Call<ShellMeta>;
	methods(): Call<SignInMethods>;
	send_code(address: string, via?: 'sms' | 'whatsapp'): Call<void>;
	verify(address: string, code: string): Call<typeof VerifiedAnswer.Type>;
	sign_out(): Call<void>;
	invitation(id: string): Call<Invitation>;
	accept(id: string): Call<void>;
	email_change(token: string): Call<EmailChange>;
	confirm_email_change(token: string): Call<EmailChangeConfirmed>;
	mark_notices_read(ids: readonly string[]): Call<ActOutcome>;
	mark_all_notices_read(): Call<ActOutcome>;
	runs(o?: { automation?: string; limit?: number }): Call<readonly RunView[]>;
	run(id: string): Call<RunDetail>;
	run_log(id: string, access: string, after?: string): Call<typeof RunLogAnswer.Type>;
	stop_run(id: string): Call<RunView>;
	queue_automations(): Call<QueueAutomationsAnswer>;
	set_automation_enabled(automation: string, enabled: boolean): Call<SetAutomationEnabledResult>;
	settings(): Call<Settings>;
	retention_preview(): Call<RetentionPreview>;
	settings_op(op: string, input: Json): Call<Json>;
	/** Which failures administrators hear of, and the month's AI spend (admin only). */
	alerts(): Call<WorkspaceAlertsState>;
	save_alerts(settings: WorkspaceAlerts): Call<WorkspaceAlerts>;
	/** A staff member's notification channels: the caller's own, or `member`'s for an administrator (People). */
	notification_channels(member?: string): Call<NoticeChoice>;
	/** The code the caller sends to notifying connection `channel` from their own chat app, to link their account there. */
	link_channel(channel: string): Call<NotificationLinkCode>;
	/** An integration instance's host verbs (`/__fuselage/integrations/<instance>/…`). */
	integration(instance: string): ReturnType<typeof integration_client>;
	/** Every definition with the providers this host offers for it: the envoys' channels. */
	integration_offers(): ReturnType<typeof integration_offers>;
	/** The workspace's logo (`null`, an `https:` URL or a `data:image/…` URL), an administrator's. */
	organization(logo: string | null): Call<{ readonly logo: string | null }>;
	/** Live handle availability check against the host's workspace rename endpoint. */
	rename_workspace_check(url: string, handle: string): Call<WorkspaceRenameCheck>;
	/** Executes the host-layer workspace handle rename and returns the SSO redirect URL on the new origin. */
	rename_workspace(url: string, handle: string, expected?: string): Call<WorkspaceRenameResult>;
	/** Three-tier skills (`system | external | custom`) for `workspace` or `personal` scope (`ShellPorts.skills`). */
	skills(scope?: SkillScope): Call<ScopedSkillsAnswer>;
	/** Bounded UTF-8 content of a single file inside any skill tier. */
	skill_file(params: {
		readonly scope: SkillScope;
		readonly tier: SkillTier;
		readonly name: string;
		readonly path: string;
	}): Call<SkillFileAnswer>;
	review_skills(source: SkillSource, scope?: SkillScope): Call<SkillReview>;
	check_skill(name: string, scope?: SkillScope): Call<SkillReview>;
	install_skills(install: SkillInstall, scope?: SkillScope): Call<void>;
	set_skill_active(name: string, active: boolean, scope?: SkillScope): Call<void>;
	remove_skill(name: string, scope?: SkillScope): Call<void>;
	/** Personal custom `SKILL.md` create/update, toggle, and removal (`scope: 'personal'`). */
	save_personal_skill(name: string, text: string): Call<void>;
	set_personal_skill_active(name: string, active: boolean): Call<void>;
	remove_personal_skill(name: string): Call<void>;
	/** The Feedback dialog's words and images (panel uploads) for the host (`ShellPorts.feedback`), from `route`'s page. */
	feedback(
		text: string,
		attachments: readonly { readonly id: string }[],
		route: string
	): Call<void>;
	/** What this person sent before and what became of each, newest first (`ShellPorts.feedback.sent`). */
	feedback_sent(): Call<readonly SentFeedback[]>;
	/** An instance's raw messages, both directions, newest first (an administrator's). */
	instance_messages(instance: string, before?: string): Call<readonly InstanceMessage[]>;
	/** Sync health and dead-letter replay require update permission on this instance. */
	instance_sync_health(instance: string): Call<InstanceSyncHealth>;
	replay_instance_sync(
		instance: string,
		ids?: readonly string[]
	): Call<typeof SyncReplayAnswer.Type>;
	instance_sync_dead_letters(instance: string): Call<readonly SyncDeadLetter[]>;
	retire_instance_sync(
		instance: string,
		id: string | readonly string[]
	): Call<typeof SyncRetireAnswer.Type>;
	/** The log, the audit trail and the settings as a page's `ctx` has them. */
	logs: WorkspaceClient['logs'];
	audit: WorkspaceClient['audit'];
	workspace_settings: WorkspaceClient['settings'];
	studio(): Call<StudioView>;
	studio_run(op: StudioOp): Call<StudioView>;
	/** Host-provided workspace metrics, telemetry and activity (`GET /__fuselage/shell/studio/inspect`). */
	studio_inspect(input: StudioInspectInput): Call<StudioInspection>;
	/** A member id, `{ team }`, `{ policy }`, or `null` to end the preview. */
	preview(
		target:
			string | { team: string } | { policy: string } | { user: string; impersonate: true } | null
	): Call<void>;
	/** `access.explain`: the caller's own Authority, or (administrators) a member's, team's, or policy's. */
	explain(target?: { user: string } | { team: string } | { policy: string }): Call<Json>;
	push(body: PushBody): Call<void>;
	agent: {
		start(title?: string, model?: string): AgentAct;
		models(): Call<typeof AgentModels.Type>;
		/** `mode`: the composer's `/plan` or `/compact`. */
		post(
			conversation: string,
			text: string,
			now?: boolean,
			attachments?: readonly { readonly id: string }[],
			mode?: 'plan' | 'compact',
			/** Hold it: an ISO instant, or `finish` for when the running turn finishes. */
			schedule?: string,
			/** The structured question this input answers; scheduling an answer is refused. */
			question?: string
		): AgentAct;
		/** One panel attachment stored to `/__fuselage/files/sys_conversation.inputs`. */
		upload(file: File): Call<Required<Attachment>>;
		respond_now(conversation: string): AgentAct;
		/** Answers a held call's card. */
		confirm(message: string, approve: boolean, approval?: CardApproval): AgentAct;
		stop(conversation: string): AgentAct;
		set_notify(conversation: string, notify: boolean): AgentAct;
		set_model(conversation: string, model: string): AgentAct;
		revise(message: string, text: string, attachments?: readonly Json[]): AgentAct;
		restart(message: string): AgentAct;
		dequeue(message: string): AgentAct;
		reorder(conversation: string, messages: readonly string[]): AgentAct;
		execute_plan(conversation: string): AgentAct;
		discard_plan(conversation: string): AgentAct;
		archive(conversation: string): AgentAct;
		unarchive(conversation: string): AgentAct;
		delete(conversation: string): AgentAct;
		resume(conversation: string): AgentAct;
		/** Norbius's memory: the member's own notes and the workspace's, current first, newest first. */
		memory(): Call<typeof MemoryList.Type>;
		save_memory(input: SaveMemory): AgentAct;
		/** Brings a retired note back into use, at the revision it showed. */
		restore_memory(id: string, revision: number): AgentAct;
		forget_memory(id: string): AgentAct;
		/** An administrator's: whose notes there are, the workspace's first. */
		memory_owners(): Call<typeof MemoryOwners.Type>;
		/** An administrator's: every note of one member, or of the workspace (`null`). */
		memory_of(owner: string | null): Call<typeof MemoryList.Type>;
		/** An administrator's: whether the upkeep pass runs, and what its last pass did. */
		memory_upkeep(): Call<MemoryUpkeep>;
		set_memory_upkeep(on: boolean): Call<MemoryUpkeep>;
		transcript(conversation: string): Call<typeof Transcript.Type>;
		/** The `limit` messages just before `seq` `before` (the panel's older page); `more`: another may lie before `first`. */
		older(conversation: string, before: number, limit: number): Call<typeof OlderPage.Type>;
	};
};
