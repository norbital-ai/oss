import { Schema } from 'effect';

export const Signal = Schema.Union([
	/** A person's words, with the files they attached and the page they were on (none when Norbius sent it for them). */
	Schema.TaggedStruct('Feedback', {
		by: Schema.String,
		text: Schema.String,
		files: Schema.Array(Schema.Json),
		route: Schema.NullOr(Schema.String)
	}),
	/** A person asks the administrators for something only they can do in the workspace: an invitation, access, a connection. */
	Schema.TaggedStruct('Request', { by: Schema.String, text: Schema.String }),
	/** An automation's run failed: the run, and why in its own words. */
	Schema.TaggedStruct('RunFailed', {
		automation: Schema.String,
		run: Schema.NullOr(Schema.String),
		error: Schema.String
	}),
	/** A sync or a connection failed: which, and why in its own words. */
	Schema.TaggedStruct('IntegrationFailed', { integration: Schema.String, error: Schema.String }),
	/**
	 * The source migrator hands over a Fuselage release this workspace's source must change to take: the changelog
	 * entries between the two versions, and what the migrator's own attempt hit (empty when it did not try).
	 */
	Schema.TaggedStruct('Upgrade', {
		from: Schema.String,
		to: Schema.String,
		notes: Schema.String,
		errors: Schema.String
	})
]);
export type Signal = typeof Signal.Type;

export type SignalKind = 'feedback' | 'request' | 'failure' | 'upgrade';
/** Discriminated origin: human-raised support tickets vs system-triggered operational issues. */
export type TicketOrigin = 'ticket' | 'system';

export const ImprovementConfig = Schema.Struct({
	enabled: Schema.Boolean,
	triggers: Schema.Struct({
		feedback: Schema.Boolean,
		failures: Schema.Boolean
	}),
	policies: Schema.Array(Schema.String),
	monthly_limit: Schema.NullOr(Schema.Number),
	task_limit: Schema.NullOr(Schema.Number)
});
export type ImprovementConfig = typeof ImprovementConfig.Type;

export const Status = Schema.Literals([
	/** recorded; no task works on it */
	'open',
	/** its task is running */
	'working',
	/** its task needs an answer, write approval or merge decision */
	'blocked',
	'merged',
	/** completed by an administrator or by System Norbius after explicit administrator approval */
	'done',
	/** its task judged the fault the platform's, not the workspace's */
	'platform',
	/** an administrator dismissed it */
	'dismissed'
]);
export type Status = typeof Status.Type;

/** How a task ends its work on a thread (`improvement_report`). */
export const Outcome = Schema.Literals(['merge', 'done', 'question', 'platform', 'no_fault']);
export type Outcome = typeof Outcome.Type;

/** Where a thread's card opens on the workspace's Bulletin page. */
export const cardPath = (id: string): string => `/workspace/bulletin/${encodeURIComponent(id)}`;
export const ReportQuestion = Schema.Struct({
	prompt: Schema.String.check(Schema.isMinLength(1)),
	kind: Schema.Literals(['single', 'multiple', 'text']),
	options: Schema.optionalKey(Schema.Array(Schema.String)),
	allow_other: Schema.optionalKey(Schema.Boolean),
	placeholder: Schema.optionalKey(Schema.String)
});
export type ReportQuestion = typeof ReportQuestion.Type;

/** One entry of a thread's timeline. */
export const Entry = Schema.Union([
	Schema.TaggedStruct('Signal', { signal: Signal }),
	/** An administrator's public reply: reporters read it in their Bulletin ticket and receive a bell notice. */
	Schema.TaggedStruct('Note', { text: Schema.String }),
	/** A member's follow-up reply on their own ticket (notifies administrators; never wakes the coding agent directly). */
	Schema.TaggedStruct('MemberReply', { text: Schema.String }),
	/** An administrator steering / interjection directed at the cluster's agent (never shown to end-user reporters). */
	Schema.TaggedStruct('Steer', { text: Schema.String, delivered: Schema.Boolean }),
	/** An internal team-only administrator comment (never wakes agent, never shown to end-user reporters). */
	Schema.TaggedStruct('Comment', { text: Schema.String }),
	/** The task's report: what it concluded, in its words, with optional structured questions for administrators. */
	Schema.TaggedStruct('Report', {
		outcome: Outcome,
		text: Schema.String,
		questions: Schema.optionalKey(Schema.Array(ReportQuestion))
	}),
	/** What the board or an administrator did, and why. */
	Schema.TaggedStruct('Lifecycle', { text: Schema.String })
]);
export type Entry = typeof Entry.Type;

export const ThreadSummary = Schema.Struct({
	id: Schema.String,
	kind: Schema.Literals(['feedback', 'request', 'failure', 'upgrade']),
	origin: Schema.Literals(['ticket', 'system']),
	status: Status,
	title: Schema.String,
	route: Schema.NullOr(Schema.String),
	seen: Schema.Number,
	report_count: Schema.Number,
	reporters: Schema.Number,
	updated_at: Schema.String,
	last: Schema.NullOr(Schema.String),
	held: Schema.NullOr(Schema.String),
	change_id: Schema.NullOr(Schema.String),
	conversation: Schema.NullOr(Schema.String)
});

export const MemberTicketStatus = Schema.Literals([
	'received',
	'working',
	'answered',
	'done',
	'closed',
	'platform'
]);

export const MemberTicketMessage = Schema.Struct({
	id: Schema.String,
	at: Schema.String,
	by: Schema.Literals(['member', 'administrator']),
	text: Schema.String
});

export const MemberTicketSummary = Schema.Struct({
	id: Schema.String,
	kind: Schema.Literals(['feedback', 'request']),
	status: MemberTicketStatus,
	title: Schema.String,
	text: Schema.String,
	created_at: Schema.String,
	updated_at: Schema.String,
	last_reply: Schema.NullOr(
		Schema.Struct({
			by: Schema.Literals(['member', 'administrator']),
			text: Schema.String,
			at: Schema.String
		})
	)
});

export const MemberTicketDetail = Schema.Struct({
	ticket: MemberTicketSummary,
	messages: Schema.Array(MemberTicketMessage)
});

export const MemberTicketsResponseSchema = Schema.Struct({
	tickets: Schema.Array(MemberTicketSummary)
});

export const CreateTicketResponseSchema = Schema.Struct({
	id: Schema.String,
	detail: Schema.NullOr(MemberTicketDetail)
});

export const ImprovementReport = Schema.Struct({
	id: Schema.String,
	improvement: Schema.String,
	kind: Schema.Literals(['feedback', 'request', 'failure', 'upgrade']),
	by: Schema.NullOr(Schema.String),
	route: Schema.NullOr(Schema.String),
	text: Schema.String,
	files: Schema.Array(Schema.Json),
	created_at: Schema.String
});

export const ThreadEvent = Schema.Struct({
	id: Schema.String,
	at: Schema.String,
	actor: Schema.String,
	entry: Entry
});

export const ImprovementsBoardResponse = Schema.Struct({
	threads: Schema.Array(ThreadSummary),
	config: Schema.optionalKey(ImprovementConfig),
	active_count: Schema.Number,
	max_open: Schema.Number,
	monthly_spent: Schema.Number,
	policies: Schema.Array(Schema.String)
});
export type ImprovementsBoardResponse = typeof ImprovementsBoardResponse.Type;

export const ImprovementDetailResponse = Schema.Struct({
	thread: ThreadSummary,
	reports: Schema.Array(ImprovementReport),
	timeline: Schema.Array(ThreadEvent)
});
export type ImprovementDetailResponse = typeof ImprovementDetailResponse.Type;

export type ThreadSummary = typeof ThreadSummary.Type;
export type MemberTicketStatus = typeof MemberTicketStatus.Type;
export type MemberTicketMessage = typeof MemberTicketMessage.Type;
export type MemberTicketSummary = typeof MemberTicketSummary.Type;
export type MemberTicketDetail = typeof MemberTicketDetail.Type;
export type ImprovementReport = typeof ImprovementReport.Type;
export type ThreadEvent = typeof ThreadEvent.Type;
