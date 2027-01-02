// The workspace's runs, log and audit trail as they cross (`ctx.runs`, `ctx.logs`, `ctx.audit`): what each is asked and answers.
import { AuditQuery, AuditRecord, AuditSummary, LOG_MAKERS } from '@norbital-ai/host-api';
import { Schema } from 'effect';
import { After } from './read-request.ts';
import type { Id, Json } from '../decl/values.ts';
import type { AuditDetail, AuditLine, LogLine, Settings } from '../decl/workspace-client.ts';

const Instant = Schema.String.check(
	Schema.makeFilter((v) => !Number.isNaN(Date.parse(v)) || 'an ISO instant')
);
/** What `ctx.audit.list` is asked. */
export const AuditRead = Schema.Struct({ ...AuditQuery.fields, after: After });
const Level = Schema.Literals(['info', 'warn', 'error']);
const Maker = Schema.Literals(LOG_MAKERS);
export const LogsRead = Schema.Struct({
	since: Schema.optionalKey(Instant),
	until: Schema.optionalKey(Instant),
	level: Schema.optionalKey(Level),
	levels: Schema.optionalKey(Schema.Array(Level)),
	text: Schema.optionalKey(Schema.String),
	by: Schema.optionalKey(Schema.Union([Maker, Schema.Array(Maker)])),
	event: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
	exclude_events: Schema.optionalKey(Schema.Array(Schema.String)),
	person: Schema.optionalKey(Schema.String),
	automation: Schema.optionalKey(Schema.String),
	envoy: Schema.optionalKey(Schema.String),
	connection: Schema.optionalKey(Schema.String),
	run: Schema.optionalKey(Schema.String),
	conversation: Schema.optionalKey(Schema.String),
	invocation: Schema.optionalKey(Schema.String),
	limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
	after: After
});
export const LogLineAnswer: Schema.Decoder<LogLine> = Schema.Struct({
	id: Schema.String,
	at: Schema.String,
	level: Level,
	event: Schema.String,
	by: Schema.NullOr(Schema.Literals(LOG_MAKERS)),
	person: Schema.NullOr(Schema.String),
	automation: Schema.NullOr(Schema.String),
	envoy: Schema.NullOr(Schema.String),
	connection: Schema.NullOr(Schema.String),
	run: Schema.NullOr(Schema.String),
	conversation: Schema.NullOr(Schema.String),
	invocation: Schema.NullOr(Schema.String),
	attributes: Schema.Record(Schema.String, Schema.Json)
});
export const LogsAnswer = Schema.Struct({
	rows: Schema.Array(LogLineAnswer),
	next: Schema.NullOr(Schema.String)
});

const InvitationId = Schema.declare(
	(value: unknown): value is Id<'sys_invitation'> => typeof value === 'string'
);
export const InvitedAnswer = Schema.Struct({
	ids: Schema.Array(InvitationId),
	failed: Schema.Array(InvitationId)
});
export const InvitationAnswer = Schema.Struct({ id: InvitationId });
/** What `ctx.settings` does, by the name of its method. */
export const SETTINGS_OPS = [
	'get',
	'set_agent',
	'set_retention',
	'set_access',
	'set_theme',
	'set_alerts',
	'setSignup',
	'set_automation_enabled',
	'inviteMany',
	'revokeInvitation',
	'resendInvitation',
	'notifications'
] as const satisfies readonly (keyof Settings)[];

const { subject: _subject, ...event } = AuditSummary.fields;
const line = {
	...event,
	model: Schema.NullOr(Schema.String),
	record: Schema.NullOr(Schema.String),
	revision: Schema.NullOr(Schema.Number)
};
export const AuditLinesAnswer: Schema.Decoder<{
	readonly rows: readonly AuditLine[];
	readonly next: string | null;
}> = Schema.Struct({ rows: Schema.Array(Schema.Struct(line)), next: Schema.NullOr(Schema.String) });
export const AuditDetailAnswer: Schema.Decoder<AuditDetail | null> = Schema.NullOr(
	Schema.Struct({ ...line, payload: AuditRecord.fields.payload })
);
/** An event as its filters name it: the record it is of beside it, by `model` and `record`. */
export const auditLine = <E extends typeof AuditSummary.Type>({ subject, ...event }: E) => ({
	...event,
	model: subject?.model ?? null,
	record: subject?.id ?? null,
	revision: subject?.revision ?? null
});
