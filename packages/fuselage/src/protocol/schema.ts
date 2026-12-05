// The wire's Schemas: every body and live frame of `/__fuselage/*`, the callables that are not a model's,
// the integration offers, the session and host-operation bodies, and `norbital.template.json`. A body is
// decoded once where it enters (the host's request, the client's answer); every wire type is its Schema's own.
import { Effect, Option, Schema, SchemaTransformation } from 'effect';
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
import { MessageValues } from '../decl/errors/refusal.ts';
import { IntegrationScope } from '../decl/runtime/integration.ts';

/** A question keeps its choices through storage, channel delivery and the shell. */
export const AgentQuestion = Schema.Struct({
	question: Schema.String,
	options: Schema.Array(Schema.String)
});
export type AgentQuestion = typeof AgentQuestion.Type;

const PageActionAbsent = {
	click: Schema.optionalKey(Schema.Never),
	tour: Schema.optionalKey(Schema.Never),
	scroll: Schema.optionalKey(Schema.Never),
	go: Schema.optionalKey(Schema.Never),
	highlight: Schema.optionalKey(Schema.Never),
	type: Schema.optionalKey(Schema.Never),
	control: Schema.optionalKey(Schema.Never)
};
/** A closed action in the person's active tab: click visible text, drive a registered UI control, type, scroll, or go back/forward. */
export const PageAction = Schema.Union([
	Schema.Struct({ ...PageActionAbsent, click: Schema.String }),
	/** A walkthrough toward the person's goal, planned by their tab from the controls they may use. */
	Schema.Struct({ ...PageActionAbsent, tour: Schema.String }),
	Schema.Struct({ ...PageActionAbsent, scroll: Schema.Finite }),
	Schema.Struct({ ...PageActionAbsent, go: Schema.Literals(['back', 'forward']) }),
	Schema.Struct({ ...PageActionAbsent, highlight: Schema.String }),
	Schema.Struct({
		...PageActionAbsent,
		type: Schema.Struct({
			label: Schema.String,
			text: Schema.String,
			submit: Schema.optionalKey(Schema.Boolean)
		})
	}),
	Schema.Struct({
		...PageActionAbsent,
		control: Schema.Struct({
			ref: Schema.String,
			action: Schema.String,
			args: Schema.optionalKey(Schema.Array(Schema.Json))
		})
	})
]);
export type PageAction = typeof PageAction.Type;
/** The active tab's answer to a page action: whether the client found and performed it. */
export const PageResult = Schema.Struct({
	ok: Schema.Boolean,
	note: Schema.optionalKey(Schema.String),
	url: Schema.optionalKey(Schema.String),
	/** What the page shows once it settled: its headings and controls as they read. */
	screen: Schema.optionalKey(Schema.String)
});
export type PageResult = typeof PageResult.Type;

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
const SystemTrigger = [
	Schema.Struct({ kind: Schema.Literal('system'), cause: Schema.Literal('cron') }),
	Schema.Struct({
		kind: Schema.Literal('system'),
		cause: Schema.Literals(['effect', 'event']),
		model: Schema.String,
		verb: Schema.Literals(['create', 'update', 'delete']),
		records: Schema.Array(Schema.String),
		overflow: Schema.optionalKey(Schema.Literal(true))
	}),
	Schema.Struct({
		kind: Schema.Literal('system'),
		cause: Schema.Literal('wake'),
		key: Schema.NullOr(Schema.String),
		scheduled_at: Schema.String
	}),
	Schema.Struct({
		kind: Schema.Literal('system'),
		cause: Schema.Literal('schedule'),
		by: Schema.optionalKey(
			Schema.Union([
				Schema.Struct({ automation: Schema.String, run: Schema.String }),
				Schema.Struct({ automation: Schema.String, invocation: Schema.String })
			])
		)
	})
] as const;
/** An automation run's trigger (`RunTrigger`, `sys_run.trigger`). */
export const RunTriggerSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal('person'),
		actor: Requestor,
		agent: Schema.optionalKey(Schema.Struct({ conversation: Schema.String }))
	}),
	...SystemTrigger
]);
/** A run's trigger as the run ledger answers it (`RunTriggerView`). */
export const RunTriggerViewSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal('person'),
		ref: Schema.String,
		name: Schema.NullOr(Schema.String),
		agent: Schema.optionalKey(Schema.Literal(true))
	}),
	...SystemTrigger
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
	'transcript',
	'inbox',
	'conversations',
	'runs'
] as const;
/**
 * One read as the guest names it (`ctx.query('c', q)` → `{ m: 'query', a: ['c', q] }`; a read request
 * `ctx.query({ … })` → `{ m: 'query', a: [request] }`); `lower_read` decodes `a`.
 * `transcript` (`a: [conversation]`) and `conversations` (`a: []`, the member's own; `a: [{ archived: true }]` the archived
 * ones) are the agent panel's. `{ scope: 'workspace', id?, archived? }` is administrator inspection of all members'
 * in-app sessions and other readable AI transcripts; without `archived` it includes both lists. Reads are authorized
 * for both `/live` and `/q`. `runs` (`a: [{ automation?, id?, limit?, brief? }]`) is the runs
 * the caller may see, live through `sys_run` changes.
 */
export const WireRead = Schema.Struct({
	m: Schema.Literals(READ_METHODS),
	a: Schema.Array(Schema.Json)
});
export type WireRead = typeof WireRead.Type;
/** Reads one `/q` body may carry: a page's wave is a handful, and each read's answer is bounded only on its own. */
const Q_MAX_READS = 200;
export const QBody = Schema.Struct({
	reads: Schema.Array(WireRead).check(
		Schema.makeFilter((reads) => reads.length <= Q_MAX_READS || `at most ${Q_MAX_READS} reads in one request`)
	)
});
export type QBody = typeof QBody.Type;
export const QReply = Schema.Struct({ answers: Schema.Array(Schema.Json) });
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
	error: Schema.Struct({ code: Schema.String, message: Schema.String })
});
export type WireError = typeof WireError.Type;

/** A live registration. Declared-query dependencies are recorded while answering it. */
export const LiveAdd = Schema.Struct({
	view: Schema.String,
	read: WireRead,
	/** A retained authoritative image; the server still authorizes and executes this read. */
	known: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)))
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
	Schema.Struct({ t: Schema.Literal('hello'), conn: Schema.String, v: Schema.Number }),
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
/** One notice of the live inbox's answer (`{ rows, unread }`). */
export const NoticeRow = Schema.Struct({
	id: Schema.String,
	title: Schema.String,
	body: Schema.NullOr(Schema.String),
	link: Schema.NullOr(NoticeLink),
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
	call: Schema.optionalKey(Schema.Struct({ name: Schema.String, input: Schema.Json })),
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
	/** A sub-agent's report in its parent (tag `report`): which sub-agent, and whether it asks something. */
	report: Schema.optionalKey(
		Schema.Struct({
			conversation: Schema.String,
			asked: Schema.optionalKey(Schema.Literal(true))
		})
	),
	/** Who wrote it, a failed turn's reason (staff only), what it is filed about. */
	author: Schema.optionalKey(Schema.NullOr(Schema.String)),
	detail: Schema.optionalKey(Schema.String),
	about: Schema.optionalKey(Schema.Json),
	/** The files a message carries (`id` when stored, for `file_url`). */
	files: Schema.optionalKey(
		Schema.mutable(
			Schema.Array(
				Schema.Struct({
					id: Schema.optionalKey(Schema.String),
					name: Schema.String,
					mime: Schema.String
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
			/** The preview URL the result names in full (a `preview` role's, `page { preview }`'s), never clipped. */
			preview: Schema.optionalKey(Schema.String),
			/** The held request the result names (a `publish` or `rollback` role's): the person approves it on the card. */
			approval: Schema.optionalKey(Schema.String),
			navigation: Schema.optionalKey(Schema.String),
			/** A current-tab action this step requested (a closed vocabulary: click, scroll, back/forward). */
			page: Schema.optionalKey(PageAction),
			/** The active tab's answer to that request, written by the client after it acts. */
			page_result: Schema.optionalKey(PageResult),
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
	/** The automation run whose inference this transcript records: read-only, an administrator's to read. */
	run: Schema.optionalKey(Schema.NullOr(Schema.String))
});
export type AgentConversation = typeof AgentConversation.Type;

// ── the callables that are not a model's: run starts, approval decisions, filters, the agent panel ──
const LocalFilterField = Schema.Struct({
	name: Schema.String,
	label: Schema.String,
	kind: Schema.Literals(['text', 'number', 'bool']),
	optional: Schema.optionalKey(Schema.Boolean)
});
export type LocalFilterField = typeof LocalFilterField.Type;
const Conversation = { conversation: Schema.String };
const Message = { message: Schema.String };
const ConversationIn = Schema.Struct(Conversation),
	MessageIn = Schema.Struct(Message);
const StartRun = Schema.Struct({ input: Schema.optionalKey(Schema.Json), id: Schema.String });
/** One run (`id`, `input`) or many (`runs`, a bulk start in one request: one run per record). */
const Run = Schema.Union([
	Schema.Struct({ automation: Schema.String, ...StartRun.fields }),
	Schema.Struct({ automation: Schema.String, runs: Schema.NonEmptyArray(StartRun) }),
	Schema.Struct({ automation: Schema.String, input: Schema.optionalKey(Schema.Json) })
]);
export const Decide = Schema.Struct({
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
const PostFields = Schema.Struct({
	...Conversation,
	text: Schema.String,
	/** Answer this question once, in the same commit as the message. */
	question: Schema.optionalKey(Schema.String),
	attachments: Schema.optionalKey(Schema.Array(Schema.Json)),
	/** `compact` is `/compact`; `plan` plans; anything else is the agent. */
	mode: tolerant(Schema.Literals(['agent', 'plan', 'compact'])),
	/** Skip triage. */
	now: tolerant(Schema.Boolean),
	/** Hold it: an ISO instant, or `finish` for when the running turn finishes. */
	schedule: Schema.optionalKey(Schema.String),
	/** The person's clock. */
	tz: tolerant(Schema.String)
});
/** A post carries text or an attachment. */
const Post = PostFields.check(
	Schema.makeFilter<typeof PostFields.Type>(
		(x) => x.text.trim() !== '' || (x.attachments?.length ?? 0) > 0
	)
);
const SetModel = Schema.Struct({ ...Conversation, model: Schema.String });
const SetAgent = Schema.Struct({ ...Conversation, agent: Schema.String });
const Revise = Schema.Struct({
	...Message,
	text: Schema.String,
	attachments: Schema.optionalKey(Schema.Array(Schema.Json))
});
const Reorder = Schema.Struct({ ...Conversation, messages: Schema.Array(Schema.String) });
const FileAbout = Schema.Struct({
	...Message,
	about: Schema.NullOr(Schema.Struct({ model: Schema.String, id: Schema.String })).pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(null))
	)
});
/** Transactional channel choices for member notification subscriptions. */
const NotificationChannel = Schema.Literals(['email', 'sms']);
const MarkNotices = Schema.Union([
	Schema.Struct({ all: Schema.Literal(true) }),
	Schema.Struct({ ids: Schema.Array(Schema.String) })
]);
const SetNotificationPreferences = Schema.Struct({
	channel: Schema.optionalKey(NotificationChannel),
	approvals: Schema.optionalKey(Schema.Boolean)
});
const SetConversationNotify = Schema.Struct({
	...Conversation,
	notify: Schema.Boolean
});
const Confirm = Schema.Struct({ ...Message, approve: Schema.Boolean });
/** A per-record restore's target: one live record and the past revision whose own fields it takes back. */
const RestoreTarget = Schema.Struct({
	model: Schema.String,
	record: Schema.String,
	revision: Schema.Number
});
const own = <C extends string, I extends Schema.Constraint>(callable: C, input: I) =>
	Schema.Struct({ callable: Schema.Literal(callable), input });
/** An own callable's call, decoded by `callable`. */
export const OwnCall = Schema.Union([
	own('run', Run),
	own('approvals.decide', Decide),
	own('filter.describe', Describe),
	own('filter.options', Options),
	/** Never refused: what does not decode starts a conversation with the defaults. */
	own(
		'sys_conversation.start',
		Schema.Struct({ title: tolerant(Schema.String), model: tolerant(Schema.String) }).pipe(
			Schema.catchDecoding(() => Effect.succeedSome({}))
		)
	),
	own('sys_message.post', Post),
	own('sys_conversation.respond_now', ConversationIn),
	own('sys_conversation.stop', ConversationIn),
	own('sys_conversation.resume', ConversationIn),
	own('sys_conversation.set_model', SetModel),
	own('sys_conversation.set_agent', SetAgent),
	own('sys_conversation.set_notify', SetConversationNotify),
	own('sys_conversation.archive', ConversationIn),
	own('sys_conversation.unarchive', ConversationIn),
	own('sys_conversation.delete', ConversationIn),
	own('sys_message.revise', Revise),
	own('sys_message.restart', MessageIn),
	own('sys_message.dequeue', MessageIn),
	own('sys_message.reorder', Reorder),
	own('sys_message.execute_plan', ConversationIn),
	own('sys_message.discard_plan', ConversationIn),
	own('sys_message.file', FileAbout),
	own('sys_message.mark_read', ConversationIn),
	own('sys_notification.mark_read', MarkNotices),
	own('sys_notification.set_preferences', SetNotificationPreferences),
	own('sys_message.confirm', Confirm),
	own('history.preview', RestoreTarget),
	own('history.restore', RestoreTarget)
]);
export type OwnCall = typeof OwnCall.Type;
/** The own callables whose input can be refused (starting a conversation never is). */
type RefusableCall = Exclude<OwnCall['callable'], 'sys_conversation.start'>;
type Check = readonly [input: Schema.ConstraintDecoder<unknown>, refusal: string];
const conversationFirst: Check = [ConversationIn, 'this call takes { conversation }'],
	messageFirst: Check = [MessageIn, 'this call takes { message }'];
/** Each own callable's checks of its input, in the order its sender has always met them, each with its refusal. */
const CHECKS: { readonly [C in RefusableCall]: readonly [Check, ...Check[]] } = {
	run: [[Run, 'run takes { automation, input, id } or { automation, runs: [{ input, id }] }']],
	'approvals.decide': [[Decide, 'approvals.decide takes { request_id, decision, reason? }']],
	'filter.describe': [
		[
			Schema.Struct({ model: Schema.String, text: Schema.String }),
			'filter.describe takes { model, text }'
		],
		[Describe, 'filter.describe fields are invalid']
	],
	'filter.options': [
		[Schema.Struct({ model: Schema.String }), 'filter.options takes { model }'],
		[Options, 'filter.options fields are invalid']
	],
	'sys_message.post': [
		[Post, 'sys_message.post takes { conversation, text, attachments?, mode? }']
	],
	'sys_conversation.respond_now': [
		[ConversationIn, 'sys_conversation.respond_now takes { conversation }']
	],
	'sys_conversation.stop': [conversationFirst],
	'sys_conversation.resume': [conversationFirst],
	'sys_conversation.set_model': [
		conversationFirst,
		[SetModel, 'sys_conversation.set_model takes { conversation, model }']
	],
	'sys_conversation.set_agent': [
		conversationFirst,
		[SetAgent, 'sys_conversation.set_agent takes { conversation, agent }']
	],
	'sys_conversation.set_notify': [
		conversationFirst,
		[SetConversationNotify, 'sys_conversation.set_notify takes { conversation, notify }']
	],
	'sys_conversation.archive': [conversationFirst],
	'sys_conversation.unarchive': [conversationFirst],
	'sys_conversation.delete': [conversationFirst],
	'sys_message.revise': [
		messageFirst,
		[Revise, 'sys_message.revise takes { message, text, attachments? }']
	],
	'sys_message.restart': [messageFirst],
	'sys_message.dequeue': [messageFirst],
	'sys_message.reorder': [
		conversationFirst,
		[Reorder, 'sys_message.reorder takes { conversation, messages }']
	],
	'sys_message.execute_plan': [conversationFirst],
	'sys_message.discard_plan': [conversationFirst],
	'sys_message.file': [
		[FileAbout, 'sys_message.file takes { message, about: { model, id } | null }']
	],
	'sys_message.mark_read': [conversationFirst],
	'sys_notification.mark_read': [
		[MarkNotices, 'sys_notification.mark_read takes { ids } or { all: true }']
	],
	'sys_notification.set_preferences': [
		[SetNotificationPreferences, 'sys_notification.set_preferences takes { channel?, approvals? }']
	],
	'sys_message.confirm': [[Confirm, 'sys_message.confirm takes { message, approve }']],
	'history.preview': [[RestoreTarget, 'history.preview takes { model, record, revision }']],
	'history.restore': [[RestoreTarget, 'history.restore takes { model, record, revision }']]
};
/**
 * The refusal (`invalid`, `decode`) of an own callable's input that does not decode, as its sender has always read it:
 * the first of its checks the input fails.
 */
export const ownRefusal = (callable: RefusableCall, input: unknown): string => {
	const checks = CHECKS[callable];
	return (checks.find(([schema]) => Option.isNone(Schema.decodeUnknownOption(schema)(input))) ??
		checks[0])[1];
};

// ── integration offers: a definition's providers as the shell offers them ──
/**
 * One definition a member may connect (`GET /__fuselage/integrations`): its providers for a member's own account
 * (`personal`) and for a workspace instance (`workspace`), each possibly empty on this host.
 */
export const IntegrationOffer = Schema.Struct({
	integration: Schema.String,
	driver: Driver,
	/** Explicit display title declared in `+workspace.ts` `connections` for built-in workspace connections. */
	title: Schema.optionalKey(Schema.String),
	description: Schema.String,
	/** Where instances may be created (`'workspace'`, `'personal'`, or `'both'`). */
	scope: Schema.optionalKey(IntegrationScope),
	/** `true` for workspace-declared integrations (`src/integration/`), `false` for Fuselage built-ins. */
	custom: Schema.optionalKey(Schema.Boolean),
	/** `true` when declared as a workspace connection (`src/integration/*` non-personal or listed in `workspace.connections`). */
	declared: Schema.optionalKey(Schema.Boolean),
	/** Runtime configuration fields declared on the integration definition. */
	configuration: Schema.optionalKey(Schema.Record(Schema.String, KindSchema)),
	/** It carries a conversation, so an envoy can answer on it. */
	conversation: Schema.Boolean,
	personal: listOf(ProviderChoice),
	workspace: listOf(ProviderChoice)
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

// ── sessions and host operations ──
/** `POST /__fuselage/session/code`: where to send a sign-in code, and by which channel for a mobile number. */
export const SessionCode = Schema.Struct({
	address: Schema.String,
	via: Schema.optionalKey(Schema.Literals(['sms', 'whatsapp']))
});
/** `POST /__fuselage/session/{code,verify,signout,invitation}`. */
export const SessionRequest = Schema.Union([
	Schema.Struct({ path: Schema.Literal('code'), body: SessionCode }),
	Schema.Struct({
		path: Schema.Literal('verify'),
		body: Schema.Struct({ address: Schema.String, code: Schema.String })
	}),
	Schema.Struct({ path: Schema.Literal('signout'), body: Schema.optionalKey(Schema.Undefined) }),
	Schema.Struct({ path: Schema.Literal('invitation'), body: Schema.Struct({ id: Schema.String }) })
]);
export type SessionRequest = typeof SessionRequest.Type;
/** `verify` answers the user (and sets the session cookie); the others answer `null`. */
export const SessionResponse = Schema.Union([
	Schema.Struct({ value: Schema.NullOr(Schema.Struct({ user: Schema.String })) }),
	WireError
]);
export type SessionResponse = typeof SessionResponse.Type;
/** A host channel operation (a host's private socket, or fuselage-server's MAC-signed `POST /__fuselage/ops`): `host.ping`, `session.mint`, `founder.bootstrap`, … */
export const HostOperation = Schema.Struct({
	op: Schema.String,
	input: Schema.Record(Schema.String, Schema.Json),
	runId: Schema.optionalKey(Schema.String)
});
export type HostOperation = typeof HostOperation.Type;
export const HostOperationResult = Schema.Union([Schema.Struct({ value: Schema.Json }), WireError]);
export type HostOperationResult = typeof HostOperationResult.Type;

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
	description_zh: Schema.optionalKey(Schema.NonEmptyString),
	tags_zh: Schema.optionalKey(Schema.Array(Schema.String))
});
export type TemplateManifest = typeof TemplateManifest.Type;
