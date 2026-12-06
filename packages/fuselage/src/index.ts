// @norbital-ai/fuselage: author declarations, small composition helpers and their types. Native services use separate entries.
// Terms: server code (transforms, verdicts, effects, automations, syncs, integrations) receives a `ctx` from these
// declarations; the page SDK is `@norbital-ai/fuselage/page`; Device is what the shell running a page provides
// (`ctx.device`); a shell is the container a workspace runs in (the web shell, or a native app); a host runs a bundle
// and supplies its `Facilities` (`@norbital-ai/host-api`, the host contract); secrets are encrypted tenant values declared with
// `secrets`; an environment (local, staging, production, and a tenant inside one) is an operator concern, never a
// workspace setting.
export { custom_field } from './decl/custom-field.ts';
export { policy } from './decl/access/policy.ts';
export { mcp } from './decl/runtime/agent.ts';
export type {
	WorkspaceTheme,
	ThemeTokens,
	ThemePalette,
	ThemeAccent,
	ThemeAccentPreset,
	ThemeRadius
} from './decl/theme.ts';
export { app, group, messages, secrets, workspace, type MessagesOptions } from './decl/runtime/app.ts';
export { automation } from './decl/runtime/automation.ts';
export { seeder } from './decl/seeder.ts';
export { sync } from './decl/runtime/sync.ts';
export type { SyncChange, SyncWriteAck } from './decl/runtime/sync.ts';
export { id_of, new_id } from './decl/id.ts';
export { model } from './decl/model.ts';
export { instance_id, integration, is_instance } from './decl/runtime/integration.ts';

export type { Actor } from './decl/access/actor.ts';
export type { ApprovalFlow, ApprovalGate, ApprovalStepInput, Verdict } from './decl/access/policy.ts';
export type {
	ActInput,
	ActOutput,
	BodyError,
	Callable,
	CreatedRow,
	CarriedWrites,
	Clock,
	CreateInput,
	Eff,
	MessageKey,
	Cursor,
	ListRow,
	IndexSearch,
	Page,
	BatchedQuery,
	PolicyCtx,
	ReadAnswer,
	ReadRequest,
	ReadRequestBase,
	SnapshotQuery,
	StoredTree,
	UpdateInput,
	WorkspaceQuery,
	WriteCtx
} from './decl/ctx.ts';
export type { InputFields, InputOf, ValueOf } from './decl/fields.ts';
export type {
	Names,
	ModelName,
	PolicyName,
	InstanceId,
	IntegrationName,
	PersonalIntegrationName,
	WorkspaceIntegrationName,
	Row,
	StoredRow
} from './decl/names.ts';
/** For the generated `.norbital/names.ts` only: its declarations' compile-time verdict. */
export type { Check, Verify } from './decl/verify.ts';
export { Instant, PlainDate, is_zone } from './decl/values.ts';
export type {
	CurrencyCode,
	DateOffset,
	Decimal,
	Duration,
	FileRef,
	Grain,
	Id,
	InstantOffset,
	Json,
	LocalTime,
	Period,
	PlainTime,
	Point,
	TimeOfDay,
	IanaZone,
	Zone,
	ZoneValue
} from './decl/values.ts';
export type { LayerWhere, Where } from './decl/where.ts';
export type { AutomationCtx, EffectCtx } from './decl/runtime/automation.ts';
export type {
	ApprovalRecipient,
	CronTrigger,
	ImageFacts,
	Notice,
	NoticeAttachment,
	NoticeLink,
	Notify,
	Recipient,
	Schedule,
	ScheduleOptions,
	ScheduleTrigger,
	StartInput,
	TimeTrigger,
	Unschedule,
	WriteTrigger
} from './decl/runtime/facilities.ts';
export type { Model, ModelLiteral, ModelLiteralInput } from './decl/model.ts';
export type {
	Attachment,
	CalendarEvent,
	Integration,
	IntegrationLiteral,
	IntegrationLiteralInput,
	IntegrationScope
} from './decl/runtime/integration.ts';
export type { Finding, Health, SyncCtx, SyncRow } from './decl/runtime/sync.ts';
export type { DatabaseRequest, DatabaseResult } from '@norbital-ai/host-api';
export type { CustomFieldView, RecordView } from './shell/runtime.ts'; // a representation's and a custom field's view props

export { input_schema, type Kind, type Value } from '@norbital-ai/store/kind'; // field kinds: the authoring language
export { compile, context, evaluate, formula } from '@norbital-ai/store/formula'; // user-edited CEL rules
