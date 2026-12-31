// The wire's Schemas: every body and live frame of `/__fuselage/*`, the callables that are not a model's,
// the integration offers, a sign-in code's request, and `norbital.template.json`. A body is
// decoded once where it enters (the host's request, the client's answer); every wire type is its Schema's own.
import { Effect, Option, Schema, SchemaTransformation, Struct } from 'effect';
import { isArray } from 'effect/Array';
import {
	PAPER_SIZES,
	ProviderChoice,
	RunBy,
	STUDIO_ROLES,
	ToolBehavior,
	ToolView
} from '@norbital-ai/host-api';
import { KindSchema } from '@norbital-ai/store/kind';
import { PermissionScopeSchema, RecordPermissionsSchema } from './record-contracts.ts';
import { MessageValues } from '../decl/errors/refusal.ts';
import { IntegrationScope } from '../decl/runtime/integration.ts';

const QuestionText = Schema.String.check(Schema.isPattern(/\S/));
const ChoiceList = Schema.NonEmptyArray(QuestionText).check(Schema.isUnique());
const questionFields = {
	prompt: QuestionText,
	placeholder: Schema.optionalKey(Schema.String)
};
export const AgentQuestionItem = Schema.Union([
	Schema.Struct({
		...questionFields,
		kind: Schema.Literal('text'),
		options: Schema.optionalKey(Schema.Never),
		allow_other: Schema.optionalKey(Schema.Never)
	}),
	Schema.Struct({
		...questionFields,
		kind: Schema.Literals(['single', 'multiple']),
		options: ChoiceList,
		allow_other: Schema.optionalKey(Schema.Boolean)
	})
]);
export type AgentQuestionItem = typeof AgentQuestionItem.Type;
const Items = Schema.NonEmptyArray(AgentQuestionItem);
const StructuredQuestion = Schema.Struct({ question: QuestionText, items: Items });
/** Flat questions occur in stored conversations. Decode them once and always emit the structured form. */
const StoredQuestion = Schema.Struct({
	question: QuestionText,
	options: Schema.optionalKey(Schema.Array(QuestionText).check(Schema.isUnique())),
	multiple: Schema.optionalKey(Schema.Boolean),
	items: Schema.optionalKey(Items)
}).check(
	Schema.makeFilter(
		(q) =>
			q.items !== undefined || (q.options !== undefined && (!q.multiple || q.options.length > 0))
	)
);
export const AgentQuestion = StoredQuestion.pipe(
	Schema.decodeTo(
		StructuredQuestion,
		SchemaTransformation.transform<typeof StructuredQuestion.Type, typeof StoredQuestion.Type>({
			decode: ({ question, items, options, multiple }) => {
				if (items) return { question, items };
				const [first, ...rest] = options ?? [];
				return {
					question,
					items: [
						first === undefined
							? { prompt: question, kind: 'text' }
							: {
									prompt: question,
									kind: multiple ? 'multiple' : 'single',
									options: [first, ...rest]
								}
					]
				};
			},
			encode: (value) => value
		})
	)
);
export type AgentQuestion = typeof AgentQuestion.Type;

const Member = Schema.Struct({
	kind: Schema.Literal('member'),
	id: Schema.String,
	email: Schema.NullOr(Schema.String),
	phone: Schema.NullOr(Schema.String),
	external: Schema.Boolean,
	teams: Schema.Array(Schema.String),
	team_path: Schema.Array(Schema.String),
	admin: Schema.Boolean,
	party: Schema.NullOr(Schema.Struct({ model: Schema.String, id: Schema.String }))
});
const Requestor = Schema.Union([
	Member,
	Schema.Struct({
		kind: Schema.Literal('envoy'),
		envoy: Schema.String,
		instance: Schema.String,
		sender: Schema.String,
		member: Schema.NullOr(Schema.String),
		linked: Schema.optionalKey(Member)
	}),
	Schema.Struct({
		kind: Schema.Literal('visitor'),
		app: Schema.String,
		visitor: Schema.String,
		anonymous: Schema.optionalKey(Schema.Literal(true))
	}),
	Schema.Struct({ kind: Schema.Literal('api_key'), key: Schema.String })
]);
/** An engine actor (`EngineActor`): a member, an envoy's turn, a visitor, an API key or the system identity's run. */
export const EngineActorSchema = Schema.Union([
	...Requestor.members,
	Schema.Struct({ kind: Schema.Literal('system'), run: Schema.String, by: RunBy })
]);
export const TriggerBySchema = Schema.Union([
	Schema.Struct({ automation: Schema.String, run: Schema.String }),
	Schema.Struct({ automation: Schema.String, invocation: Schema.String }),
	Schema.Struct({ conversation: Schema.String })
]);
/** On a trigger: someone not signed in caused the run, so a claim takes it after everyone else's due work. */
const VisitorMark = Schema.optionalKey(Schema.Literal(true));
const CronTrigger = Schema.Struct({
	kind: Schema.Literal('system'),
	cause: Schema.Literal('cron'),
	zone: Schema.String,
	at: Schema.String
});
const EffectTrigger = Schema.Struct({
	kind: Schema.Literal('system'),
	cause: Schema.Literal('effect'),
	model: Schema.String,
	verb: Schema.Literals(['create', 'update', 'delete']),
	records: Schema.Array(Schema.String),
	visitor: VisitorMark,
	by: Schema.optionalKey(TriggerBySchema)
});
const Change = Schema.Struct({
	model: Schema.String,
	verb: Schema.Literals(['create', 'update', 'delete']),
	id: Schema.String,
	refs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
});
const WriteTrigger = Schema.Struct({
	kind: Schema.Literal('system'),
	cause: Schema.Literal('write'),
	changes: Schema.Array(Change),
	overflow: Schema.optionalKey(Schema.Literal(true)),
	visitor: VisitorMark,
	by: Schema.optionalKey(TriggerBySchema)
});
const TimeTrigger = Schema.Struct({
	kind: Schema.Literal('system'),
	cause: Schema.Literal('time'),
	model: Schema.String,
	field: Schema.String,
	records: Schema.Array(Schema.String),
	offset: Schema.String,
	at: Schema.String
});
const ScheduleTrigger = Schema.Struct({
	kind: Schema.Literal('system'),
	cause: Schema.Literal('schedule'),
	key: Schema.NullOr(Schema.String),
	at: Schema.String,
	visitor: VisitorMark,
	by: Schema.optionalKey(TriggerBySchema)
});
/** An automation run's trigger (`RunTrigger`, `sys_run.trigger`). */
export const RunTriggerSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal('person'),
		actor: Requestor,
		agent: Schema.optionalKey(Schema.Struct({ conversation: Schema.String })),
		visitor: VisitorMark
	}),
	CronTrigger,
	EffectTrigger,
	WriteTrigger,
	TimeTrigger,
	ScheduleTrigger
]);
const RecordsShown = Schema.optionalKey(Schema.Array(Schema.String));
/**
 * A run's trigger as the run ledger answers it (`RunTriggerView`). The records it started from are named to an
 * administrator alone: whoever else reads the run may not read them all.
 */
export const RunTriggerViewSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal('person'),
		ref: Schema.String,
		name: Schema.NullOr(Schema.String),
		agent: Schema.optionalKey(Schema.Struct({ conversation: Schema.String }))
	}),
	CronTrigger,
	EffectTrigger.mapFields(Struct.assign({ records: RecordsShown })),
	WriteTrigger.mapFields(
		Struct.assign({
			changes: Schema.Array(
				Change.mapFields(Struct.assign({ id: Schema.optionalKey(Schema.String) }))
			)
		})
	),
	TimeTrigger.mapFields(Struct.assign({ records: RecordsShown })),
	ScheduleTrigger
]);
/** A driver's name: one of Fuselage's kinds or one a definition declares. */
export const Driver = Schema.String;
/** An optional key whose value is dropped, not fatal, when it does not decode: one stray member never hides the rest. */
const tolerant = <S extends Schema.Constraint>(schema: S) =>
	Schema.optionalKey(Schema.catchDecoding<S>(() => Effect.succeedNone)(schema));
/** The members of a list that decode as `item`, the others dropped; anything but a list is empty. */
const listOf = <A>(item: Schema.Codec<A, unknown>): Schema.Codec<ReadonlyArray<A>, unknown> =>
	Schema.Unknown.pipe(
		Schema.decodeTo(
			Schema.Array(Schema.toType(item)),
			SchemaTransformation.transform<ReadonlyArray<A>, unknown>({
				decode: (u) =>
					isArray(u) ? u.flatMap((x) => Option.toArray(Schema.decodeUnknownOption(item)(x))) : [],
				encode: (xs) => xs
			})
		)
	);

// ── reads, acts, live ──
const READ_METHODS = [
	'aggregate',
	'history',
	'query',
	'view',
	'transcript',
	'inbox',
	'conversations',
	'runs',
	'approvals'
] as const;
/**
 * One read as it crosses: `ctx.query.orders({ name, … })` is `{ m: 'query', a: ['orders', { name, … }] }`; `view`
 * (`a: [layer map]`) is the kit's own views', whose columns a person picks. `lower_read` decodes `a`.
 * `transcript` (`a: [conversation]`) and `conversations` (`a: []`, the member's own; `a: [{ archived: true }]` the archived
 * ones) are the agent panel's. `{ scope: 'workspace', id?, archived? }` is administrator inspection of all members'
 * in-app sessions and other readable AI transcripts; without `archived` it includes both lists. Reads are authorized
 * for both `/live` and `/q`. `runs` (`a: [{ automation?, id?, limit?, brief?, where? }]`, `where` a
 * `RunsWhere`) is the runs the caller may see, live through `sys_run` changes. `approvals` (`a: [ApprovalFilter]`) is
 * the approval requests the caller may see, live through every request's moves.
 */
export const WireRead = Schema.Struct({
	m: Schema.Literals(READ_METHODS),
	a: Schema.Array(Schema.Json),
	/** Judge the answered rows' permissions too. A live view sends them after the rows, so no read waits on them. */
	permissions: Schema.optionalKey(PermissionScopeSchema)
});
export type WireRead = typeof WireRead.Type;
/** The model a named read (`query`) answers a page of; a `view`'s layer map answers one per root instead. */
export const named_model = (read: Pick<WireRead, 'm' | 'a'>): string | undefined => {
	const [model] = read.a;
	return read.m === 'query' && typeof model === 'string' ? model : undefined;
};
/** Reads one `/q` body may carry: a page's wave is a handful, and each read's answer is bounded only on its own. */
const Q_MAX_READS = 200;
export const QBody = Schema.Struct({
	reads: Schema.Array(WireRead).check(
		Schema.makeFilter(
			(reads) => reads.length <= Q_MAX_READS || `at most ${Q_MAX_READS} reads in one request`
		)
	)
});
export type QBody = typeof QBody.Type;
export const QReply = Schema.Struct({
	answers: Schema.Array(Schema.Json),
	/** Present when any read asked: each read's row permissions, `null` for one that did not ask. */
	permissions: Schema.optionalKey(Schema.Array(Schema.NullOr(RecordPermissionsSchema)))
});
export type QReply = typeof QReply.Type;
/**
 * `/act`: every write, action, `start` and approval decision; the key rides `Idempotency-Key`. A model's
 * callable is `<model>.<name>`; the others are `OwnCall`'s.
 */
export const WriteMapBody = Schema.Struct({
	acts: Schema.Record(Schema.String, Schema.Json),
	issued_at: Schema.String
});
export type WriteMapBody = typeof WriteMapBody.Type;
/** Platform and agent commands have their own input codecs and capabilities. */
const CommandBody = Schema.Struct({
	callable: Schema.String,
	input: Schema.Json,
	issued_at: Schema.String,
	observed: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number))
});
export const ActBody = Schema.Union([WriteMapBody, CommandBody]);
export type ActBody = typeof ActBody.Type;
/** Native manual sync control; sync identities never enter the author callable namespace. */
export const SyncControlBody = Schema.Struct({
	model: Schema.String,
	sync: Schema.String,
	id: Schema.String,
	input: Schema.Json,
	issued_at: Schema.String
});
export type SyncControlBody = typeof SyncControlBody.Type;

/** A refusal's code: an authored `refused` or one of the platform's (`PlatformRefusal`). */
const REFUSAL_CODES = [
	'refused',
	'locked',
	'source_changed',
	'timeout',
	'unsupported',
	'read_budget_exceeded',
	'forbidden',
	'not_found',
	'invalid_input',
	'unique',
	'check',
	'overlap',
	'missing_ref',
	'restricted',
	'required',
	'overflow',
	'rate_limited',
	'key_reuse',
	'approval_split',
	/** The act names a contract this workspace no longer runs; reload the page. */
	'release_changed',
	/** An `issued_at` older than 23 hours or more than five minutes ahead. */
	'expired',
	/** Tenant-code exceptions and guest budgets. */
	'internal',
	'cpu_budget',
	'crossing_budget',
	'memory',
	'too_large'
] as const;
export const Written = Schema.Array(
	Schema.Struct({ model: Schema.String, id: Schema.String, revision: Schema.Number })
);
/** A write's outcome, told apart by `kind`: what the engine stores and replays for an idempotency key. */
export const WriteOutcome = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal('committed'),
		output: Schema.Json,
		records: Written,
		/** An act that wrote no row: the records that already held every supplied value (after callbacks). */
		unchanged: Schema.optionalKey(
			Schema.Array(Schema.Struct({ model: Schema.String, id: Schema.String }))
		)
	}),
	Schema.Struct({
		kind: Schema.Literal('pending_approval'),
		request_id: Schema.String,
		records: Written
	}),
	Schema.Struct({
		kind: Schema.Literal('refused'),
		code: Schema.Literals(REFUSAL_CODES),
		/** The text a person reads; an authored refusal's catalogue `key` and `values` rendered it. */
		message: Schema.String,
		key: Schema.optionalKey(Schema.String),
		values: Schema.optionalKey(MessageValues),
		field: Schema.optionalKey(Schema.String),
		row: Schema.optionalKey(Schema.Number),
		rows: Schema.optionalKey(Schema.Array(Schema.Number)),
		/** The tenant code that refused — `'<model>.transform'` or `'<model>.<action>'`. */
		rule: Schema.optionalKey(Schema.String),
		data: Schema.optionalKey(Schema.Struct({ request_id: Schema.String }))
	}),
	Schema.Struct({
		kind: Schema.Literal('conflict'),
		records: Schema.Array(Schema.Struct({ model: Schema.String, id: Schema.String }))
	}),
	Schema.Struct({ kind: Schema.Literal('unknown'), invocation: Schema.String })
]);
/** Every answer of an act on the wire: a write's outcome, or `running` past the person-wait. */
export const Outcome = Schema.Union([
	...WriteOutcome.members,
	Schema.Struct({ kind: Schema.Literal('running'), run: Schema.String })
]);
export type Outcome = typeof Outcome.Type;
export type WriteOutcome = typeof WriteOutcome.Type;
/** `v`: the lane sequence of the act's last commit. */
export const ActReply = Schema.Struct({ outcome: Outcome, v: Schema.Number });
export type ActReply = typeof ActReply.Type;
/** A transport failure (a refusal is an outcome, never one of these). */
export const WireError = Schema.Struct({
	error: Schema.Struct({
		code: Schema.String,
		message: Schema.String,
		/** A refused upload's `accept` and `max`. */
		values: Schema.optionalKey(MessageValues)
	})
});
export type WireError = typeof WireError.Type;

/** A live registration. Declared-query dependencies are recorded while answering it. */
export const LiveAdd = Schema.Struct({
	view: Schema.String,
	read: WireRead,
	/** A retained authoritative image; the server still authorizes and executes this read. */
	known: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
	/** Lane version at which `known` was authoritative, for generation-scoped delta catch-up. */
	since_v: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	/** Generation epoch token received on `hello` that pairs with `since_v`. */
	epoch: Schema.optionalKey(Schema.String)
});
export type LiveAdd = typeof LiveAdd.Type;
export const LiveBody = Schema.Struct({
	conn: Schema.String,
	add: Schema.optionalKey(Schema.Array(LiveAdd)),
	drop: Schema.optionalKey(Schema.Array(Schema.String))
});
export type LiveBody = typeof LiveBody.Type;
/** `subscription_too_large`, `too_many_subscriptions`, `cell_budget`, or an engine failure's code. */
export const LiveErrorCode = Schema.String;
export type LiveErrorCode = typeof LiveErrorCode.Type;
export const LiveReply = Schema.Struct({
	errors: Schema.Array(
		Schema.Struct({ view: Schema.String, code: LiveErrorCode, message: Schema.String })
	)
});
export type LiveReply = typeof LiveReply.Type;
/** A delta's bounds: its ops, and the depth of an op's path. A change past them is sent as a whole `answer`. */
export const DELTA = { ops: 1_000, depth: 8 } as const;
const PROTOTYPE = new Set(['__proto__', 'constructor', 'prototype']);
/** A key an op names: an own property of a JSON object, never one that reaches its prototype. */
const DeltaKey = Schema.String.check(
	Schema.makeFilter(
		(key: string) => !PROTOTYPE.has(key) || `'${key}' reaches an object's prototype`
	)
);
const DeltaPath = Schema.Array(DeltaKey).check(Schema.isMaxLength(DELTA.depth));
/**
 * One change to a container of a view's value. `path` names the keys from the value to that container, as the view's
 * compiled read nests it: `[]` the value itself, `['orders']` a read request's `orders` root.
 *
 * A page's `rows`: `upsert` drops the row with `row.id`, if any, then inserts `row` at `index` of what remains;
 * `remove` drops the row with `id`. Beside them: `meta` sets one key (a count, a transcript's conversation `status`),
 * `unset` deletes it; neither names `rows`, and a page's `next` is never patched. A `get` view's value is its row or
 * `null`: `upsert` (at 0) sets it, `remove` empties it.
 */
export const PatchOp = Schema.Union([
	Schema.Struct({
		op: Schema.Literal('patch'),
		path: DeltaPath,
		id: Schema.String,
		set: Schema.Record(DeltaKey, Schema.Json),
		unset: Schema.optionalKey(Schema.Array(DeltaKey))
	}),
	Schema.Struct({
		op: Schema.Literal('upsert'),
		path: DeltaPath,
		index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
		row: Schema.Json
	}),
	Schema.Struct({
		op: Schema.Literal('remove'),
		path: DeltaPath,
		id: Schema.String
	}),
	Schema.Struct({
		op: Schema.Literal('meta'),
		path: DeltaPath,
		key: DeltaKey,
		value: Schema.Json
	}),
	Schema.Struct({
		op: Schema.Literal('unset'),
		path: DeltaPath,
		key: DeltaKey
	})
]);
export type PatchOp = typeof PatchOp.Type;
/** A delta's ops, applied in order, all or none. */
export const PatchOps = Schema.Array(PatchOp).check(Schema.isMaxLength(DELTA.ops));
export const Frame = Schema.Union([
	Schema.Struct({
		t: Schema.Literal('hello'),
		conn: Schema.String,
		v: Schema.Number,
		epoch: Schema.optionalKey(Schema.String)
	}),
	/** The whole value: a view's first answer, and every fallback that re-read it. */
	Schema.Struct({
		t: Schema.Literal('answer'),
		view: Schema.String,
		v: Schema.Number,
		value: Schema.Json,
		arrivals: Schema.optionalKey(Schema.Array(Schema.Json))
	}),
	/** The freshly authorized answer equals the client's retained image. */
	Schema.Struct({
		t: Schema.Literal('same'),
		view: Schema.String,
		v: Schema.Number,
		known: Schema.String
	}),
	/**
	 * The ops of one lane batch that turn the view's value at its previous frame on this connection into its value at
	 * `v`. That previous frame is the base: a connection carries a view's frames in order and skips none (one that
	 * overflows is closed), and a registration's first frame is a whole `answer` or `same`. A client applies every op or
	 * none; a delta that does not fit its image is a mismatch, and the view registers again for a whole answer.
	 */
	Schema.Struct({
		t: Schema.Literal('delta'),
		view: Schema.String,
		v: Schema.Number,
		ops: PatchOps,
		arrivals: Schema.optionalKey(Schema.Array(Schema.Json))
	}),
	Schema.Struct({
		t: Schema.Literal('error'),
		view: Schema.String,
		code: LiveErrorCode,
		message: Schema.String
	}),
	/** The permissions of rows the view's earlier frames carried (`WireRead.permissions`); every other row's stand. */
	Schema.Struct({
		t: Schema.Literal('permissions'),
		view: Schema.String,
		rows: RecordPermissionsSchema
	}),
	/** Those rows' permissions could not be judged; the view's next change judges them again. */
	Schema.Struct({
		t: Schema.Literal('unjudged'),
		view: Schema.String,
		code: LiveErrorCode,
		message: Schema.String
	}),
	/** The lane advanced to `v`; everything before it is applied. */
	Schema.Struct({ t: Schema.Literal('v'), v: Schema.Number }),
	/**
	 * A generation change (reset, restore, fork admit, release flip) ends the connection. The client forgets every image
	 * and reports `closed` (a refresh fails until it reconnects), then reconnects to the next generation and registers
	 * its views again; the shell adopts another client that generation serves once safe (`adopt_release`).
	 */
	Schema.Struct({ t: Schema.Literal('close'), release: Schema.String })
]);
export type Frame = typeof Frame.Type;
/** Where a notice points: a record sheet, a workspace-relative path, or an http(s) URL, with an optional CTA label. */
export const NoticeLink = Schema.Union([
	Schema.Struct({
		model: Schema.NonEmptyString,
		id: Schema.NonEmptyString,
		label: Schema.optionalKey(Schema.NonEmptyString)
	}),
	Schema.Struct({
		path: Schema.NonEmptyString,
		label: Schema.optionalKey(Schema.NonEmptyString)
	}),
	Schema.Struct({
		url: Schema.NonEmptyString,
		label: Schema.optionalKey(Schema.NonEmptyString)
	})
]);
export type NoticeLink = typeof NoticeLink.Type;
/** A parameterized catalogue message payload (`{ key, values? }`), resolved per viewer/recipient locale. */
export const LocalizedMessagePayload = Schema.Struct({
	key: Schema.NonEmptyString,
	values: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]))
	),
	keys: Schema.optionalKey(Schema.Array(Schema.NonEmptyString))
});
export type LocalizedMessagePayload = typeof LocalizedMessagePayload.Type;
/** Optional localization descriptors carried beside a notice's rendered fallback strings. */
export const NoticeI18n = Schema.Struct({
	title: Schema.optionalKey(LocalizedMessagePayload),
	body: Schema.optionalKey(LocalizedMessagePayload),
	label: Schema.optionalKey(LocalizedMessagePayload)
});
export type NoticeI18n = typeof NoticeI18n.Type;
/** One notice of the live inbox's answer (`{ rows, unread }`). */
export const NoticeRow = Schema.Struct({
	id: Schema.String,
	/** Who is speaking: an app of the workspace, or the platform running it. */
	source: Schema.Literals(['app', 'workspace']),
	title: Schema.String,
	body: Schema.NullOr(Schema.String),
	link: Schema.NullOr(NoticeLink),
	i18n: Schema.optionalKey(Schema.NullOr(NoticeI18n)),
	at: Schema.String,
	read: Schema.Boolean
});
export type NoticeRow = typeof NoticeRow.Type;
/** An APNs device's routing: the app's bundle id, its APNs environment and the Apple team whose key signs for it. */
const ApnsKeys = Schema.Struct({
	topic: Schema.NonEmptyString,
	environment: Schema.Literals(['development', 'production']),
	team_id: Schema.NonEmptyString
});
/**
 * `POST /__fuselage/push`: `{ endpoint, remove: true }`; a browser `PushSubscription.toJSON()` (kind `web`, an `https://`
 * endpoint); or a native iOS device, `{ kind: 'apns', endpoint: <hex device token>, keys: ApnsKeys }`. One device is
 * stored per endpoint, as its member's. Each inbox notice's durable `fuselage.push` run hands the host one message per
 * device (its `kind`, the notice's `id` and `path`), retried three times; the host deletes a device its service reports
 * gone. Delivery is not exactly once: the notice id is the browser tag and a hashed APNs collapse id. The service worker
 * suppresses a system alert only while a visible, focused window of that workspace can toast it.
 */
export const PushBody = Schema.Union([
	Schema.Struct({ endpoint: Schema.String, remove: Schema.Literal(true) }),
	Schema.Struct({
		kind: Schema.optionalKey(Schema.Literal('web')),
		endpoint: Schema.String,
		keys: Schema.Struct({ p256dh: Schema.String, auth: Schema.String })
	}),
	Schema.Struct({ kind: Schema.Literal('apns'), endpoint: Schema.String, keys: ApnsKeys })
]);
export type PushBody = typeof PushBody.Type;

// ── the in-app agent ──
/** Every model call of a turn summed: the cost disclosure's data; on a reply, the context it filled and the model that wrote it. */
export const Usage = Schema.Struct({
	input: Schema.Number,
	output: Schema.Number,
	calls: Schema.Number,
	cost: Schema.optionalKey(Schema.Number),
	/** input tokens the provider read from its prompt cache, and output tokens spent reasoning, summed */
	cached: Schema.optionalKey(Schema.Number),
	reasoning: Schema.optionalKey(Schema.Number),
	/** Who answered, in order of first use: more than one means a conversation left its cache. */
	providers: Schema.optionalKey(Schema.Array(Schema.String)),
	context: Schema.optionalKey(Schema.Number),
	window: Schema.optionalKey(Schema.Number),
	model: Schema.optionalKey(Schema.String)
});
export type Usage = typeof Usage.Type;
/** One verified host-side SDK/HTTP crossing recorded during a `run_js` execution (tamper-proof, never sent to the LLM). */
export const ScriptTraceEntry = Schema.Struct({
	seq: Schema.Number,
	tool: Schema.String,
	args: Schema.optionalKey(Schema.String),
	ms: Schema.Number,
	ok: Schema.Boolean,
	summary: Schema.optionalKey(Schema.String),
	/** The automation runs it started, or its write queued. */
	runs: Schema.optionalKey(Schema.Array(Schema.String))
});
export type ScriptTraceEntry = typeof ScriptTraceEntry.Type;
/** The built-in models whose writes set the workspace up: a card for one is never allowed for the session. */
const SETUP_MODELS = [
	'sys_user',
	'sys_team',
	'sys_envoy',
	'sys_envoy_channel',
	'sys_integration',
	'sys_workspace'
];
/**
 * Whether a card's "Allow similar" may grant its permission scope (`act:a.create,b.update`, `run:…`, `settings:…`) for
 * the rest of the session: never a request through a connection, a file that sends, a note Norbius is to keep (every later chat reads it), a host system task write (`task:…`), an automation start, an administrator's settings
 * change, or a write to the setup models. The engine expands a grant and the panel offers the button by this one rule.
 */
export const sessionScoped = (scope: string): boolean =>
	scope !== 'tool:request' &&
	scope !== 'tool:run_js' &&
	scope !== 'tool:memory' &&
	!scope.startsWith('task:') &&
	!scope.startsWith('run:') &&
	!scope.startsWith('sync:') &&
	!scope.startsWith('settings:') &&
	!(
		scope.startsWith('act:') &&
		scope
			.slice(4)
			.split(',')
			.map((callable) => callable.trim())
			.some((callable) => SETUP_MODELS.includes(callable.slice(0, callable.lastIndexOf('.'))))
	);
/** The rows a person approves in place of a held write's own, by callable: each the one row of a single create or update. */
export const ActEdits = Schema.Record(
	Schema.String,
	Schema.Tuple([Schema.Record(Schema.String, Schema.Json)])
).check(Schema.isMinProperties(1));
export type ActEdits = typeof ActEdits.Type;
/** A held call as its card shows it, with what a script did before it paused on it. */
export const HeldCall = Schema.Struct({
	name: Schema.String,
	input: Schema.Json,
	scope: Schema.optionalKey(Schema.String),
	pre_trace: Schema.optionalKey(Schema.Array(ScriptTraceEntry))
});
export type HeldCall = typeof HeldCall.Type;
/** One transcript row as the agent panel shows it (`pending` awaits a triage decision); a held call (`state: 'confirm'`) carries the call it would make. */
export const AgentRow = Schema.Struct({
	id: Schema.String,
	seq: Schema.Number,
	role: Schema.NullOr(Schema.Literals(['user', 'assistant', 'tool', 'system'])),
	text: Schema.NullOr(Schema.String),
	/** `streaming`: a reply still being written (its text grows patch by patch); `running`: a tool call still running; `approved`: a confirmed call being carried out. */
	state: Schema.NullOr(
		Schema.Literals([
			'pending',
			'queued',
			'scheduled',
			'consumed',
			'cancelled',
			'confirm',
			'approved',
			'streaming',
			'running'
		])
	),
	/** When it was written. */
	at: Schema.optionalKey(Schema.String),
	/** A `scheduled` message's send time; none: when the running turn finishes. */
	due: Schema.optionalKey(Schema.String),
	/** The turn that took this input or wrote this reply: a reply names the inputs it answers by it. */
	turn: Schema.optionalKey(Schema.String),
	/** When set, this message is an edited revision superseding an earlier user message id. */
	supersedes: Schema.optionalKey(Schema.String),
	tag: Schema.NullOr(Schema.String),
	call: Schema.optionalKey(HeldCall),
	receipts: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				outcome: Schema.Literals(['committed', 'pending_approval']),
				callable: Schema.String,
				records: Schema.Array(Schema.Struct({ model: Schema.String, id: Schema.String })),
				request_id: Schema.optionalKey(Schema.String)
			})
		)
	),
	usage: Schema.optionalKey(Usage),
	/** A question to the person, or to a sub-agent's delegating agent. */
	asked: Schema.optionalKey(Schema.Literal(true)),
	question: Schema.optionalKey(AgentQuestion),
	answered: Schema.optionalKey(Schema.Literal(true)),
	answer_to: Schema.optionalKey(Schema.String),
	/** A sub-agent's report in its parent (tag `report`): which sub-agent, whether it asks something, and whether a call of its waits for the person. */
	report: Schema.optionalKey(
		Schema.Struct({
			conversation: Schema.String,
			asked: Schema.optionalKey(Schema.Literal(true)),
			held: Schema.optionalKey(Schema.Literal(true))
		})
	),
	/** Who wrote it, and a failed turn's reason (staff only). */
	author: Schema.optionalKey(Schema.NullOr(Schema.String)),
	detail: Schema.optionalKey(Schema.String),
	/** The files a message carries (`id` when stored, for `file_url`); `seen` a picture its step only looked at, as a screenshot. */
	files: Schema.optionalKey(
		Schema.mutable(
			Schema.Array(
				Schema.Struct({
					id: Schema.optionalKey(Schema.String),
					name: Schema.String,
					mime: Schema.String,
					seen: Schema.optionalKey(Schema.Literal(true))
				})
			)
		)
	),
	/** A tool step: which tool, whether its result was an error; `child` a spawned sub-agent's conversation; `runs` the runs started or queued by `run` or `sync`; `args` and `result` at most 600 characters each (a `logs` role's result 20,000); `preview` a preview URL it names; `ms` how long it ran. */
	tool: Schema.optionalKey(
		Schema.Struct({
			name: Schema.String,
			behavior: ToolBehavior,
			failed: Schema.Boolean,
			child: Schema.optionalKey(Schema.String),
			runs: Schema.optionalKey(Schema.Array(Schema.String)),
			running: Schema.optionalKey(Schema.Literal(true)),
			args: Schema.optionalKey(Schema.String),
			result: Schema.optionalKey(Schema.String),
			/** The preview URL the result names in full (a `preview` role's), never clipped. */
			preview: Schema.optionalKey(Schema.String),
			/** The walkthrough goal a `walkthrough` tool call opens in the shell's Show me around card, never clipped. */
			walkthrough: Schema.optionalKey(Schema.String),
			/** The held request the result names (a `publish` or `rollback` role's): the person approves it on the card. */
			approval: Schema.optionalKey(Schema.String),
			/** What a Studio result says it shows (environment, release, commit, message, branch, url, viewport, capturedAt), for its caption. */
			about: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
			/** A source edit's files and compact diffs, kept whole beside a clipped result for the panel's Changes tab. */
			changes: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({
						path: Schema.String,
						diff: Schema.String,
						change: Schema.optionalKey(Schema.String)
					})
				)
			),
			/** The tool's declared Studio role (`HostTool.studio`). */
			studio: Schema.optionalKey(Schema.Literals(STUDIO_ROLES)),
			/** How the host's call reads in the panel (`HostTool.view`). */
			view: Schema.optionalKey(ToolView),
			/** Verified host-side execution trace of inner SDK/HTTP crossings inside `run_js`. */
			trace: Schema.optionalKey(Schema.Array(ScriptTraceEntry)),
			ms: Schema.optionalKey(Schema.Number)
		})
	),
	/** An assistant row's reasoning, verbatim. */
	reasoning: Schema.optionalKey(Schema.String),
	/** A context checkpoint: the last seq it summarizes, the rows kept beside it, who asked for it. */
	compact: Schema.optionalKey(
		Schema.Struct({
			cutoff: Schema.Number,
			keep: Schema.mutable(Schema.Array(Schema.String)),
			origin: Schema.Literals(['manual', 'requested', 'automatic'])
		})
	)
});
export type AgentRow = typeof AgentRow.Type;
/** The live `conversations` read's row: a member's own in-app conversation or an envoy's thread on an instance, most recently active first (`at`). */
export const AgentConversation = Schema.Struct({
	id: Schema.String,
	title: Schema.NullOr(Schema.String),
	/** The member owning an in-app conversation; workspace administrators may inspect it. */
	owner: Schema.optionalKey(Schema.NullOr(Schema.String)),
	/** Archived by its owner: off their active list, retained in workspace inspection. */
	archived: Schema.optionalKey(Schema.Boolean),
	at: Schema.String,
	status: Schema.Literals(['idle', 'running', 'stopped']),
	model: Schema.String,
	plan: Schema.NullOr(
		Schema.Struct({
			revision: Schema.Number,
			body: Schema.String,
			status: Schema.Literals(['draft', 'active', 'verified']),
			/** The seq execution started after. */
			checkpoint: Schema.optionalKey(Schema.Number)
		})
	),
	/** The envoy serving an instance's thread and the instance it is on; both null exactly on a member's own in-app conversation. */
	envoy: Schema.NullOr(Schema.String),
	integration: Schema.NullOr(Schema.String),
	/** An instance thread's kind and its provider thread, or `task` for a system agent's conversation; null on an in-app conversation. */
	kind: Schema.NullOr(Schema.Literals(['dm', 'group', 'task'])),
	thread: Schema.NullOr(Schema.String),
	/** A linked DM sender's name, or the in-app owner during workspace inspection; null otherwise. */
	peer: Schema.NullOr(Schema.String),
	/** The parent conversation when this is a delegated sub-agent thread; null on top-level conversations. */
	parent: Schema.optionalKey(Schema.NullOr(Schema.String)),
	/** The automation run whose inference this transcript records: read-only, an administrator's to read. */
	run: Schema.optionalKey(Schema.NullOr(Schema.String)),
	/** The automation run that started a system agent `task` conversation, when started by `ctx.ai.sys_2.task`. */
	task_run: Schema.optionalKey(Schema.NullOr(Schema.String)),
	/** Latest turn indicator when not running: unanswered question, held confirmation, completed reply, or failed turn. */
	indicator: Schema.optionalKey(
		Schema.NullOr(Schema.Literals(['question', 'approval', 'done', 'error']))
	)
});
export type AgentConversation = typeof AgentConversation.Type;

// ── the callables that are not a model's: run starts, approval decisions, filters, the agent panel ──
const LocalFilterField = Schema.Struct({
	name: Schema.String,
	label: Schema.String,
	kind: Schema.Literals(['text', 'number', 'bool', 'enum', 'instant']),
	values: Schema.optionalKey(Schema.Array(Schema.String)),
	optional: Schema.optionalKey(Schema.Boolean)
});
export type LocalFilterField = typeof LocalFilterField.Type;
const StartRun = Schema.Struct({ input: Schema.optionalKey(Schema.Json), id: Schema.String });
/** One run (`id`, `input`) or many (`runs`, a bulk start in one request: one run per record). */
const Run = Schema.Union([
	Schema.Struct({
		automation: Schema.String,
		...StartRun.fields,
		allow_disabled: Schema.optionalKey(Schema.Boolean)
	}),
	Schema.Struct({
		automation: Schema.String,
		runs: Schema.NonEmptyArray(StartRun),
		allow_disabled: Schema.optionalKey(Schema.Boolean)
	}),
	Schema.Struct({ automation: Schema.String, input: Schema.optionalKey(Schema.Json) })
]);
export const Decide = Schema.Struct({
	revision: Schema.Int,
	request_id: Schema.String,
	decision: Schema.Literals(['approve', 'reject', 'request_changes', 'withdraw']),
	reason: tolerant(Schema.String)
});
const ConvertSource = Schema.Union([
	Schema.Struct({ html: Schema.String }),
	Schema.Struct({ layout_html: Schema.String }),
	Schema.Struct({ markdown: Schema.String })
]);
const PdfOptions = {
	page: Schema.optionalKey(Schema.Literals(PAPER_SIZES)),
	landscape: Schema.optionalKey(Schema.Boolean)
};
export const PreviewPdf = Schema.Struct({
	source: ConvertSource,
	options: Schema.Struct(PdfOptions)
});
export const Describe = Schema.Struct({
	model: Schema.String,
	text: Schema.String,
	fields: Schema.optionalKey(Schema.Array(LocalFilterField))
});
/** One progress step streamed by `POST /__fuselage/filter/describe`. */
const DescribeStepSchema = Schema.Struct({
	id: Schema.String,
	label: Schema.String,
	detail: Schema.optionalKey(Schema.String),
	status: Schema.Literals(['running', 'done', 'error'])
});
export type DescribeStep = typeof DescribeStepSchema.Type;
/** One SSE event emitted by `POST /__fuselage/filter/describe`. */
export const DescribeStreamEvent = Schema.Union([
	Schema.Struct({ t: Schema.Literal('step'), step: DescribeStepSchema }),
	Schema.Struct({
		t: Schema.Literal('done'),
		where: Schema.optionalKey(Schema.Json),
		order_by: Schema.optionalKey(Schema.Json),
		steps: Schema.optionalKey(Schema.Array(DescribeStepSchema))
	}),
	Schema.Struct({
		t: Schema.Literal('error'),
		code: Schema.String,
		message: Schema.String,
		steps: Schema.optionalKey(Schema.Array(DescribeStepSchema))
	})
]);
export type DescribeStreamEvent = typeof DescribeStreamEvent.Type;
const Options = Schema.Struct({
	model: Schema.String,
	fields: Schema.optionalKey(Schema.Array(LocalFilterField))
});
const notificationChannelFields = {
	channel: Schema.String,
	on: Schema.Boolean,
	/** The member's address there; null when they have none, so it cannot be switched on. */
	address: Schema.NullOr(Schema.String),
	/** Whether the member gives this connection their address themself, by sending it a code (`sys_notification.link`). */
	linkable: Schema.Boolean,
	/** False once the workspace no longer offers it; it stays listed while still on, so it can be switched off. */
	offered: Schema.Boolean
};
/**
 * One channel a staff member's notices may go out on beyond their inbox, and whether it is switched on for them.
 * `channel` is `'email'` or `'sms'` (the host's own senders) or the id of a workspace conversation connection that
 * carries notifications (`sys_integration.notifies`).
 */
export const NotificationChannel = Schema.Union([
	Schema.Struct({ ...notificationChannelFields, kind: Schema.Literal('email') }),
	Schema.Struct({ ...notificationChannelFields, kind: Schema.Literal('sms') }),
	Schema.Struct({
		...notificationChannelFields,
		kind: Schema.Literal('connection'),
		name: Schema.String,
		integration: Schema.String
	})
]);
export type NotificationChannel = typeof NotificationChannel.Type;
export const NotificationChannels = Schema.Struct({ channels: Schema.Array(NotificationChannel) });
export type NotificationChannels = typeof NotificationChannels.Type;
const MarkNotices = Schema.Union([
	Schema.Struct({ all: Schema.Literal(true) }),
	Schema.Struct({ ids: Schema.Array(Schema.String) })
]);
/**
 * Switches one channel on or off for a staff member's notices: their own, or `member`'s when an administrator asks.
 * Their inbox holds every notice either way.
 */
export const SetNotificationPreferences = Schema.Struct({
	member: Schema.optionalKey(Schema.NonEmptyString),
	channel: Schema.NonEmptyString,
	on: Schema.Boolean
});
/** Whose channels to read (`sys_notification.preferences`): the caller's own, or `member`'s for an administrator. */
export const ReadNotificationPreferences = Schema.Struct({
	member: Schema.optionalKey(Schema.NonEmptyString)
});
/** The workspace connection a member links their own chat account to (`sys_notification.link`). */
export const LinkNotificationChannel = Schema.Struct({ channel: Schema.NonEmptyString });
/** The code a member sends to the connection's account from their own chat app, and until when it holds. */
export const NotificationLinkCode = Schema.Struct({
	code: Schema.String,
	expires_at: Schema.String
});
export type NotificationLinkCode = typeof NotificationLinkCode.Type;
/** A per-record restore's target: one live record and the past revision whose own fields it takes back. */
const RestoreTarget = Schema.Struct({
	model: Schema.String,
	record: Schema.String,
	revision: Schema.Number
});
const own = <C extends string, I extends Schema.Constraint>(callable: C, input: I) =>
	Schema.Struct({ callable: Schema.Literal(callable), input });
/** A platform callable's call, decoded by `callable`; the agent's callables carry their own inputs (`agentCallables`). */
export const OwnCall = Schema.Union([
	own('run', Run),
	own('approvals.decide', Decide),
	own('filter.options', Options),
	own('sys_notification.mark_read', MarkNotices),
	own('sys_notification.set_preferences', SetNotificationPreferences),
	own('sys_notification.preferences', ReadNotificationPreferences),
	own('sys_notification.link', LinkNotificationChannel),
	own('history.preview', RestoreTarget),
	own('history.restore', RestoreTarget)
]);
/** The names `OwnCall` decodes. */
export const OWN_CALLS: ReadonlySet<string> = new Set(
	OwnCall.members.map((call) => call.fields.callable.literal)
);
export type OwnCall = typeof OwnCall.Type;

// ── integration offers: a definition's providers as the shell offers them ──
/**
 * One definition a member may connect (`GET /__fuselage/integrations`): whose accounts it makes (`scope`) and the
 * providers this host offers for them, possibly none.
 */
export const IntegrationOffer = Schema.Struct({
	integration: Schema.String,
	driver: Driver,
	/** Explicit display title declared in `+workspace.ts` `connections` for built-in workspace connections. */
	title: Schema.optionalKey(Schema.String),
	description: Schema.String,
	/** The workspace's accounts (`/workspace/connection`) or each member's own (`/personal/connection`), never both. */
	scope: IntegrationScope,
	/** `true` for workspace-declared integrations (`src/integration/`), `false` for Fuselage built-ins. */
	custom: Schema.optionalKey(Schema.Boolean),
	/** `true` when declared as a workspace connection (`src/integration/*` non-personal or listed in `workspace.connections`). */
	declared: Schema.optionalKey(Schema.Boolean),
	/** Runtime configuration fields declared on the integration definition. */
	configuration: Schema.optionalKey(Schema.Record(Schema.String, KindSchema)),
	/** It carries a conversation, so an envoy can answer on a workspace account of it. */
	conversation: Schema.Boolean,
	providers: listOf(ProviderChoice)
});
export type IntegrationOffer = typeof IntegrationOffer.Type;

/** One raw conversation message as a connection's History view lists it: either direction, with delivery timeline. */
export const InstanceMessage = Schema.Struct({
	id: Schema.String,
	seq: Schema.String,
	direction: Schema.Literals(['inbound', 'outbound']),
	at: Schema.String,
	thread: Schema.NullOr(Schema.String),
	kind: Schema.NullOr(Schema.String),
	title: Schema.NullOr(Schema.String),
	sender: Schema.NullOr(Schema.String),
	sender_name: Schema.NullOr(Schema.String),
	text: Schema.NullOr(Schema.String),
	files: Schema.Number,
	status: Schema.NullOr(Schema.String),
	error: Schema.NullOr(Schema.String),
	/** Outbound: the delivery timeline, oldest first; `[]` inbound. */
	delivery: Schema.Array(
		Schema.Struct({
			kind: Schema.Literals([
				'queued',
				'sent',
				'deferred',
				'delivered',
				'read',
				'opened',
				'bounced',
				'failed',
				'complained',
				'replied',
				'auto_replied'
			]),
			at: Schema.String,
			provider: Schema.String,
			code: Schema.optionalKey(Schema.String),
			reason: Schema.optionalKey(Schema.String),
			permanent: Schema.optionalKey(Schema.Boolean),
			presumed: Schema.optionalKey(Schema.Boolean),
			approximate: Schema.optionalKey(Schema.Boolean),
			raw: Schema.optionalKey(Schema.Json),
			reply: Schema.optionalKey(Schema.String)
		})
	)
});
export type InstanceMessage = typeof InstanceMessage.Type;

// ── sessions ──
/** `POST /__fuselage/session/code`: where to send a sign-in code, and by which channel for a mobile number. */
export const SessionCode = Schema.Struct({
	address: Schema.String,
	via: Schema.optionalKey(Schema.Literals(['sms', 'whatsapp']))
});

// ── `norbital.template.json`: a template's catalogue entry ──
const Copy = Schema.String.check(Schema.isPattern(/\S/));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
/** Standardized Fuselage framework capability categories declared by a template for catalogue search and filtering. */
export const TemplateCapability = Schema.Literals([
	'data_modeling',
	'complex_business_logic',
	'workflow_approvals',
	'scheduled_automations',
	'ai_classification',
	'document_intelligence',
	'browser_automation',
	'channel_integrations',
	'third_party_saas',
	'gps_geospatial',
	'complex_files',
	'self_service_portal'
]);
export type TemplateCapability = typeof TemplateCapability.Type;
/** What the template repositories' gate checks, the website draws and a host's template picker lists. */
export const TemplateManifest = Schema.Struct({
	schema_version: Schema.Literal(1),
	/** The workspace handle: DNS-standard tenant id a host provisions it as (not the directory name). */
	key: Schema.String.check(Schema.isPattern(/^(?=.{1,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/)),
	name: Copy,
	industry: Copy,
	description: Copy,
	visibility: Schema.Literals(['public', 'unlisted']),
	/** Generated by fuselage build from source roles; not a handwritten inventory. */
	counts: Schema.Struct({ models: Count, apps: Count, automations: Count }),
	tags: Schema.Array(Schema.String),
	/** Standardized Fuselage framework capability categories demonstrated by this template. */
	capabilities: Schema.optionalKey(Schema.Array(TemplateCapability)),
	name_zh: Schema.optionalKey(Schema.NonEmptyString),
	industry_zh: Schema.optionalKey(Schema.NonEmptyString),
	description_zh: Schema.optionalKey(Schema.NonEmptyString),
	tags_zh: Schema.optionalKey(Schema.Array(Schema.String))
});
export type TemplateManifest = typeof TemplateManifest.Type;
