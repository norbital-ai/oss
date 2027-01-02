// A chat platform as an adapter, in the shape of Chat SDK's: each platform is one folder that says how to connect,
// verify and parse a delivery, send, and read history. Everything between an adapter and the engine is `chatProvider`,
// so every platform stores before it acknowledges, dedupes and recovers the same way. An adapter holds no unbounded
// state.
import { Clock, Context, Effect, Predicate, Schedule, Schema, Semaphore } from 'effect';
import type { DeliveryReport, DriverOpen, OutboundAttachment } from '@norbital-ai/host-api';
import type { Json } from 'effect/Schema';
import type { LinkDef, ProviderDef, ProviderText } from '../abi.ts';
import { answerFailure, notConnected, PairingInvalid, ProviderUnavailable } from '../errors.ts';
import { inbound, type ChatMessage } from '../inbound.ts';
import { hostCall, storedCredential } from '../util.ts';
import {
	decideWebhookStep,
	dedupeDeliveryMessages,
	planLruEviction,
	stepCursorAdvance
} from './delivery.kernel.ts';

const MEDIA_MAX = 20 * 1024 * 1024;

/** A file a message carries; its bytes are fetched once the message is on its way to the store. */
export type IncomingFile = {
	readonly name: string;
	readonly mime: string;
	readonly bytes?: number;
	readonly fetch?: () => Promise<
		Uint8Array | { readonly bytes: Uint8Array; readonly mime?: string }
	>;
};
/** A deleted message carrying only its platform id, where the platform sends no other fields. */
export type Tombstone = { readonly id: string; readonly deleted: true };
/** One message in a platform's delivery, parsed by its adapter. `id` is the platform's and deduplicates. */
export type Incoming = Pick<ChatMessage, 'id' | 'thread' | 'sent_at' | 'from' | 'text'> &
	Partial<
		Pick<
			ChatMessage,
			| 'group'
			| 'mentioned'
			| 'replied_to'
			| 'reply_to'
			| 'title'
			| 'version'
			| 'deleted'
			| 'direction'
		>
	> & { readonly files?: readonly IncomingFile[] };
/**
 * What a delivery came to: its messages, delivery reports on outbound messages, a response when the platform expects a
 * particular answer, and `about`, facts the connection's page then shows a person, for a value the platform hands over
 * only here.
 */
export type Delivery = {
	readonly messages: readonly (Incoming | Tombstone)[];
	readonly reports?: readonly { readonly provider_id: string; readonly report: DeliveryReport }[];
	readonly response?: Response;
	readonly about?: Readonly<Record<string, string>>;
};
/** A verified delivery that carries nothing to store: a handshake, or an event no message came from. */
export const nothing = (response?: Response): Delivery => ({
	messages: [],
	...(response === undefined ? {} : { response })
});
/**
 * What the newest of `limit` keys last held: the most an adapter may keep per thread, such as the message a reply must
 * name. It lives for the connection, so a restart forgets it.
 */
export const recent = <V>(limit = 1000) => {
	const held = new Map<string, V>();
	return {
		get: (key: string) => held.get(key),
		set(key: string, value: V) {
			const plan = planLruEviction(held.size, held.has(key), limit);
			if (!plan.admit) return;
			held.delete(key);
			held.set(key, value);
			if (plan.evictOldest) {
				const oldest = held.keys().next().value;
				if (oldest !== undefined) held.delete(oldest);
			}
		}
	};
};

/** The platform's refusal of a call: its status decides whether a send retries. */
export class PlatformError extends Error {
	readonly status: number;
	readonly retry_after_ms: number | undefined;
	readonly code: string | undefined;
	constructor(message: string, status: number, retry_after_ms?: number, code?: string) {
		super(message);
		this.status = status;
		this.retry_after_ms = retry_after_ms;
		this.code = code;
	}
}
/**
 * Sends what follows a message's first part. The platform holds that part by now, so its limit on a later one (429) must
 * not read as "nothing was taken": the message sent again would bring the first part twice.
 */
export const laterParts = (send: () => Promise<void>): Promise<void> =>
	send().catch((error: unknown) => {
		throw error instanceof PlatformError && error.status === 429
			? new Error(error.message, { cause: error })
			: error;
	});
/** A delivery that fails its signature. */
export class Unverified extends Error {
	readonly status: 401 | 403;
	constructor(message?: string, status: 401 | 403 = 401, options?: ErrorOptions) {
		super(message, options);
		this.status = status;
	}
}
/** A delivery whose body is malformed (400). */
export class BadRequest extends Error {}

type ChatConnectionBase = {
	readonly account: string | null;
	readonly about?: Readonly<Record<string, string>>;
	/** Verifies a delivery (else throws `Unverified`) and parses it. `body` is the raw text the signature covers. */
	deliver(request: Request, body: string): Promise<Delivery>;
	/**
	 * Sends into `thread`. `key` is stable across retries of one message: pass it to a platform that dedupes on one, and
	 * declare `idempotent` then, so an unknown outcome may be resent. What leaves after a first call goes through
	 * `laterParts`.
	 */
	send(
		thread: string,
		text: string,
		key: string,
		files: readonly OutboundAttachment[]
	): Promise<{ readonly id: string }>;
	typing?(thread: string, on: boolean): Promise<void>;
	/** The thread a person can be written to first, for a test message. */
	openDirect?(user: string): Promise<string>;
	discover?(): Promise<readonly { readonly id: string; readonly label: string }[]>;
	unpair?(): Promise<void>;
	close?(): Promise<void>;
};
/** A connection backed by a change log (`consistency: 'changes'`). */
export type ChangesConnection = ChatConnectionBase & {
	/**
	 * The platform's own change log: what changed since `cursor`, deletes included, and the cursor to keep. `null` asks for
	 * a starting cursor. A platform with one needs no `history`.
	 */
	changes(cursor: string | null): Promise<{
		readonly messages: readonly Incoming[];
		readonly cursor: string;
		/** The platform no longer holds `cursor`: catching up restarted, and what happened between is lost. */
		readonly gap?: boolean;
	}>;
	readonly history?: never;
};
/** A connection whose threads can be read back (`consistency: 'history'`). */
export type HistoryConnection = ChatConnectionBase & {
	/** The platform's current view of a thread since an instant: what repairs missed and deleted messages. */
	history(
		thread: string,
		since: string
	): Promise<{ readonly messages: readonly (Incoming | Tombstone)[]; readonly complete: boolean }>;
	readonly changes?: never;
};
/** A webhook- or push-only connection (`consistency: 'webhook'`). */
export type WebhookConnection = ChatConnectionBase & {
	readonly changes?: never;
	readonly history?: never;
};
/** One account of a platform, connected. Discriminated by the platform's `Consistency`. */
export type ChatConnection<C extends Consistency = Consistency> = C extends 'changes'
	? ChangesConnection
	: C extends 'history'
		? HistoryConnection
		: C extends 'webhook'
			? WebhookConnection
			: never;
/**
 * How far a platform can be repaired. `changes`: it keeps a change log, so we catch up from a cursor and nothing is lost
 * while it holds that log. `history`: its threads can be read back, so a missed or deleted message is found by comparing
 * a recent window. `webhook`: it offers neither, so what falls outside its own retries is lost.
 *
 * A repair reads at connect and daily: active threads only (activity in 7 days, at most 200 per connection, one at a
 * time, against at most 1,000 stored rows); a pass that finds nothing writes nothing. Deletes are found only where a
 * read is `complete` (one read covers the window). A repaired message keeps its files' names and sizes, not their bytes,
 * and starts no envoy turn unless it is new and recent enough that its sender may still be waiting.
 */
export type Consistency = 'changes' | 'history' | 'webhook';
export type ChatField = {
	readonly name: string;
	readonly label: ProviderText;
	readonly secret?: true;
	readonly optional?: true;
	readonly hint?: ProviderText | string;
	readonly validate?: (value: string) => string | undefined;
};
type ChatPlatformBase = {
	readonly id: string;
	readonly driver?: 'chat' | 'whatsapp' | 'slack' | 'telegram' | 'wechat';
	readonly name?: ProviderText;
	readonly label?: ProviderText;
	readonly description?: ProviderText;
	/** How it reaches the platform: its official API, or a named third-party gateway. */
	readonly via: ProviderText;
	/** The platform dedupes `send` on its `key`, so a send that timed out is sent again rather than given up. */
	readonly idempotent?: true;
	readonly guide: string;
	readonly icon?: string;
	readonly webhook?: boolean;
	readonly steps?: ProviderDef['setup']['steps'];
	readonly fields: readonly ChatField[];
	readonly test_to?: NonNullable<ProviderDef['test']>['to'];
	readonly unpaired_status?: 401 | 404;
	/**
	 * Runs only during `pair()`, proving the settings against the platform and returning any extra metadata to persist
	 * alongside them so `open()` can connect without another round-trip.
	 */
	verify?(
		settings: Readonly<Record<string, string>>,
		host: ChatHost
	): Promise<Readonly<Record<string, string>>>;
};
export type ChatPlatform<C extends Consistency = Consistency> = C extends 'changes'
	? ChatPlatformBase & {
			readonly consistency: 'changes';
			/** Connects with the settings a person entered: a call the platform answers proves them. */
			connect(
				settings: Readonly<Record<string, string>>,
				host: ChatHost,
				stored?: Readonly<Record<string, string>>
			): Promise<ChangesConnection>;
		}
	: C extends 'history'
		? ChatPlatformBase & {
				readonly consistency: 'history';
				/** Connects with the settings a person entered: a call the platform answers proves them. */
				connect(
					settings: Readonly<Record<string, string>>,
					host: ChatHost,
					stored?: Readonly<Record<string, string>>
				): Promise<HistoryConnection>;
			}
		: C extends 'webhook'
			? ChatPlatformBase & {
					readonly consistency: 'webhook';
					/** Connects with the settings a person entered: a call the platform answers proves them. */
					connect(
						settings: Readonly<Record<string, string>>,
						host: ChatHost,
						stored?: Readonly<Record<string, string>>
					): Promise<WebhookConnection>;
				}
			: never;
/** What a connection gets from its host. `receive` is for a platform that pushes over a socket or a long poll: it stores
 * before it resolves, and a rejection means the platform's message must not be acknowledged. */
export type ChatHost = Pick<DriverOpen, 'fetch' | 'webhook_url'> & {
	/** Host Effect Clock for deterministic Cache TTLs and timers under TestClock. */
	readonly clock?: Clock.Clock;
	/**
	 * The host's services (its Clock and loggers) for work a connection forks in the background
	 * (`Effect.runForkWith`), so it times and logs as the host does; the connection interrupts it on close.
	 */
	readonly context?: Context.Context<never>;
	/** Current time in milliseconds from the host's Effect Clock (deterministic under TestClock). */
	now?(): number;
	receive(messages: readonly Incoming[]): Promise<void>;
	/** Reports a terminal background failure (such as an auth refusal in a long poll) on the link's status. */
	fail?(message: string): Promise<void>;
};

const Settings = Schema.Record(Schema.String, Schema.String);
const Message = Schema.Struct({
	id: Schema.optionalKey(Schema.String),
	to: Schema.NonEmptyString,
	text: Schema.String
});
const failure = (name: string, error: unknown) => {
	const message = `${name}: ${error instanceof Error ? error.message : 'failed'}`;
	return error instanceof PlatformError
		? answerFailure(message, error.status, error.code, error.retry_after_ms)
		: new ProviderUnavailable({ message });
};

/** What a person is told at connecting: how far this platform's state can be trusted to match ours. */
const KEEPING: Readonly<Record<Consistency, ProviderText>> = {
	changes: {
		en: 'Norbital reads this platform’s change log, so missed messages and deletes are recovered.',
		zh: 'Norbital 读取此平台的变更日志，遗漏的消息和删除都能恢复。'
	},
	history: {
		en: 'Norbital compares recent conversations with this platform each day and repairs what it missed.',
		zh: 'Norbital 每天与此平台核对近期会话，并修复遗漏的内容。'
	},
	webhook: {
		en: 'This platform keeps no record Norbital can read back, so a message it fails to deliver is lost.',
		zh: '此平台没有可供 Norbital 回读的记录，投递失败的消息将会丢失。'
	}
};

/**
 * A message in the engine's shape, its files' bytes beside it. A file that cannot be fetched keeps its descriptor.
 * ponytail: `fetched` is false on a repair, which keeps name and size only: it cannot yet tell which messages are missing
 * before reading, so bytes would download every window. Add a second read for the missing ones if repaired files matter.
 */
const stored = async (message: Incoming | Tombstone, fetched = true) => {
	if (!('thread' in message)) return { bins: [], wire: { id: message.id, deleted: true } };
	const bins: Uint8Array[] = [],
		attachments = [];
	for (const file of message.files ?? []) {
		const got = fetched
			? await file.fetch?.().catch((error) => {
					console.warn(
						`[providers] chat attachment download failed for ${file.name}; retaining descriptor`,
						error
					);
					return undefined;
				})
			: undefined;
		const bytes = got instanceof Uint8Array ? got : got?.bytes;
		const mime = got instanceof Uint8Array ? file.mime : got?.mime || file.mime;
		const kept = bytes !== undefined && bytes.byteLength <= MEDIA_MAX;
		if (kept) bins.push(bytes);
		attachments.push({
			name: file.name,
			mime,
			bytes: bytes?.byteLength ?? file.bytes ?? 0,
			...(kept ? { bin: bins.length - 1 } : {})
		});
	}
	const { files: _files, group, mentioned, replied_to, reply_to, ...rest } = message;
	return {
		bins,
		wire: inbound({
			...rest,
			group: group ?? false,
			mentioned: mentioned ?? false,
			replied_to: replied_to ?? false,
			reply_to: reply_to ?? null,
			attachments
		})
	};
};

/** A chat platform as a provider of its driver: a form of its settings, and the webhook URL to paste into it. */
export const chatProvider = (platform: ChatPlatform): ProviderDef => ({
	_tag: 'ProviderDef',
	driver: platform.driver ?? 'chat',
	id: platform.id,
	...(platform.name === undefined ? {} : { name: platform.name }),
	label: platform.label ?? platform.via,
	...(platform.description === undefined ? {} : { description: platform.description }),
	...(platform.idempotent === undefined ? {} : { idempotent_sends: true }),
	...(platform.icon === undefined ? {} : { icon: platform.icon }),
	setup: {
		kind: 'form',
		...(platform.webhook === false ? {} : { webhook: true }),
		steps: platform.steps ?? [
			{ text: { en: 'Setup guide', zh: '设置指南' }, href: platform.guide },
			{ text: KEEPING[platform.consistency] }
		],
		fields: platform.fields.map(({ name, label, secret, optional, hint }) => ({
			name,
			label,
			...(secret === undefined ? {} : { secret }),
			...(optional === undefined ? {} : { optional }),
			...(hint === undefined ? {} : { hint })
		}))
	},
	test: { to: platform.test_to ?? { name: 'to', label: { en: 'Send to', zh: '发送至' } } },
	open: Effect.fn(`${platform.id}.open`)(function* (ctx: DriverOpen) {
		type Live =
			| { readonly consistency: 'changes'; readonly connection: ChangesConnection }
			| { readonly consistency: 'history'; readonly connection: HistoryConnection }
			| { readonly consistency: 'webhook'; readonly connection: WebhookConnection };
		const clock = yield* Clock.Clock,
			context = yield* Effect.context<never>();
		const name = (platform.name ?? platform.label ?? platform.via).en;
		let live: Live | null = null;
		const call = <A>(what: string, work: () => Promise<A>) =>
			Effect.tryPromise({ try: work, catch: (error) => failure(`${name} ${what}`, error) });
		const report = (status: Parameters<DriverOpen['status']>[0]) =>
			hostCall(`report ${name} status`, () => ctx.status(status));
		let extraAbout: Readonly<Record<string, string>> = {};
		const aboutOf = (entry: Live) => ({ ...(entry.connection.about ?? {}), ...extraAbout });
		const connected = (entry: Live) =>
			report({
				state: 'connected',
				account: entry.connection.account ?? name,
				about: aboutOf(entry)
			});
		const store = async (messages: readonly (Incoming | Tombstone)[]) => {
			for (const message of dedupeDeliveryMessages(messages)) {
				const { wire, bins } = await stored(message);
				await ctx.emit({
					kind: 'messages',
					messages: [wire],
					...(bins.length === 0 ? {} : { bins })
				});
			}
		};
		const makeHost = (): ChatHost => ({
			fetch: ctx.fetch,
			webhook_url: ctx.webhook_url,
			clock,
			context,
			now: () => clock.currentTimeMillisUnsafe(),
			receive: store,
			fail: (message) => ctx.status({ state: 'error', error: message })
		});
		const connect = (
			settings: Readonly<Record<string, string>>,
			kept: Readonly<Record<string, string>> = settings
		) =>
			call('connect', async (): Promise<Live> => {
				const host = makeHost();
				switch (platform.consistency) {
					case 'changes':
						return {
							consistency: 'changes',
							connection: await platform.connect(settings, host, kept)
						};
					case 'history':
						return {
							consistency: 'history',
							connection: await platform.connect(settings, host, kept)
						};
					case 'webhook':
						return {
							consistency: 'webhook',
							connection: await platform.connect(settings, host, kept)
						};
				}
			});
		const need = Effect.suspend(() =>
			live === null ? Effect.fail(notConnected(name)) : Effect.succeed(live)
		);
		const settings = yield* storedCredential(ctx, Settings);
		if (settings._tag === 'Some')
			live = yield* connect(settings.value, settings.value).pipe(
				Effect.tap(connected),
				Effect.catch((error) =>
					report({ state: 'error', error: error.message }).pipe(Effect.as(null))
				)
			);
		else if (platform.unpaired_status === undefined) yield* report({ state: 'unpaired' });
		const close = (entry: Live | null) =>
			Effect.tryPromise(async () => entry?.connection.close?.()).pipe(
				Effect.tapCause(Effect.logWarning),
				Effect.ignore
			);
		// the cursor moves only once what it covers is stored, so a failure repeats the same catch-up
		const held = yield* hostCall(`read ${name} cursor`, () => ctx.credentials.load());
		const kept = held.get('cursor');
		let cursor: string | null = typeof kept === 'string' ? kept : null;
		const gate = yield* Semaphore.make(1);
		const catchUp = gate.withPermits(1)(
			Effect.gen(function* () {
				const entry = live;
				if (entry === null || entry.consistency !== 'changes') return;
				const answer = yield* call('changes', () => entry.connection.changes(cursor));
				const storedResult = yield* hostCall(`store ${name} changes`, () =>
					store(answer.messages)
				).pipe(Effect.result);
				const advanced = stepCursorAdvance(
					cursor,
					answer.cursor,
					storedResult._tag === 'Success',
					answer.gap === true
				);
				if (storedResult._tag === 'Failure') return yield* Effect.fail(storedResult.failure);
				if (advanced.persist && advanced.nextCursor !== null) {
					yield* hostCall(`keep ${name} cursor`, () =>
						ctx.credentials.write(new Map([['cursor', advanced.nextCursor]]))
					);
				}
				cursor = advanced.nextCursor;
				if (advanced.reportGap)
					yield* report({
						state: 'connected',
						account: entry.connection.account ?? name,
						detail: `${name} no longer held its place in the change log, so messages from the gap may be missing.`,
						about: aboutOf(entry)
					});
			})
		);
		if (platform.consistency === 'changes')
			yield* catchUp.pipe(
				Effect.tapCause(Effect.logWarning),
				Effect.ignore,
				Effect.repeat(Schedule.jittered(Schedule.spaced('1 day'))),
				Effect.forkScoped
			);
		const def: LinkDef = {
			pair: Effect.fn(`${platform.id}.pair`)(function* (input: Json) {
				const values = yield* Schema.decodeUnknownEffect(Settings)(input).pipe(
					Effect.mapError(() => new PairingInvalid({ message: 'settings must be text' }))
				);
				const trimmed: Record<string, string> = { ...values };
				for (const field of platform.fields) {
					const raw = values[field.name]?.trim() ?? '';
					const problem = field.validate?.(raw);
					if (problem !== undefined)
						return yield* Effect.fail(new PairingInvalid({ message: problem }));
					if (field.optional !== true && raw === '')
						return yield* Effect.fail(
							new PairingInvalid({ message: `${field.label.en} is required` })
						);
					if (values[field.name] !== undefined) trimmed[field.name] = raw;
				}
				const verify = platform.verify;
				const extra =
					verify === undefined
						? {}
						: yield* call('verify', () => verify(trimmed, makeHost())).pipe(
								Effect.mapError((error) => new PairingInvalid({ message: error.message }))
							);
				const persisted: Readonly<Record<string, string>> = { ...trimmed, ...extra };
				const made = yield* connect(trimmed, persisted).pipe(
					Effect.mapError((error) => new PairingInvalid({ message: error.message }))
				);
				const writes = new Map<string, Json | null>([['credential', persisted]]);
				if (platform.consistency === 'changes') writes.set('cursor', null);
				yield* hostCall(`store ${name} credential`, () => ctx.credentials.write(writes)).pipe(
					Effect.onError(() => close(made))
				);
				yield* close(live);
				live = made;
				cursor = null;
				extraAbout = {};
				yield* connected(made);
				yield* catchUp.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
			}),
			unpair: () =>
				Effect.gen(function* () {
					const was = live;
					live = null;
					extraAbout = {};
					if (was !== null) {
						yield* Effect.tryPromise(async () => was.connection.unpair?.()).pipe(
							Effect.tapCause(Effect.logWarning),
							Effect.ignore
						);
						yield* close(was);
					}
				}),
			close: Effect.suspend(() => close(live)),
			// stored before acknowledged, whatever the platform expects: a refused store answers 500 and it redelivers
			webhook: (request) =>
				Effect.gen(function* () {
					const ingress = decideWebhookStep({
						stage: 'ingress',
						connected: live !== null,
						unpairedStatus: platform.unpaired_status
					});
					if (ingress.kind === 'respond') return new Response(null, { status: ingress.status });
					const entry = yield* need;
					const body = yield* call('webhook', () => request.text());
					const delivery = yield* Effect.tryPromise({
						try: () => entry.connection.deliver(request, body),
						catch: (error) => error
					}).pipe(Effect.result);
					if (delivery._tag === 'Failure') {
						const errDecision = decideWebhookStep(
							delivery.failure instanceof Unverified
								? {
										stage: 'parse_error',
										errorKind: 'unverified',
										unverifiedStatus: delivery.failure.status
									}
								: delivery.failure instanceof BadRequest
									? { stage: 'parse_error', errorKind: 'bad_request' }
									: { stage: 'parse_error', errorKind: 'other' }
						);
						if (errDecision.kind === 'respond')
							return new Response(null, { status: errDecision.status });
						return yield* Effect.fail(failure(`${name} webhook`, delivery.failure));
					}
					const saved = yield* hostCall(`store ${name} message`, async () => {
						await store(delivery.success.messages);
						for (const { provider_id, report } of delivery.success.reports ?? [])
							await ctx.emit({ kind: 'delivery', provider_id, report });
					}).pipe(Effect.result);
					if (delivery.success.about !== undefined) {
						extraAbout = { ...extraAbout, ...delivery.success.about };
						yield* connected(entry);
					}
					const afterStore = decideWebhookStep({
						stage: 'after_store',
						storeOk: saved._tag === 'Success',
						unpairedStatus: platform.unpaired_status,
						messageCount: delivery.success.messages.length,
						reportCount: delivery.success.reports?.length ?? 0
					});
					if (saved._tag === 'Failure') {
						return afterStore.kind === 'respond'
							? new Response(null, { status: afterStore.status })
							: yield* Effect.fail(saved.failure);
					}
					// a push that only says something changed: the change log is the message
					if (afterStore.kind === 'catch_up') {
						const caught = yield* catchUp.pipe(Effect.result);
						const afterCatchUp = decideWebhookStep({
							stage: 'after_catchup',
							catchUpOk: caught._tag === 'Success'
						});
						if (afterCatchUp.kind === 'respond' && afterCatchUp.status !== 200)
							return new Response(null, { status: afterCatchUp.status });
					}
					return delivery.success.response ?? new Response(null, { status: 200 });
				}),
			send: Effect.fn(`${platform.id}.send`)(function* (
				message: Json,
				files: readonly OutboundAttachment[] = []
			) {
				const m = yield* Schema.decodeUnknownEffect(Message)(message).pipe(
					Effect.mapError(() => answerFailure(`a ${name} message needs to and text`, 400))
				);
				const entry = yield* need;
				const sent = yield* call('send', () =>
					entry.connection.send(m.to, m.text, m.id ?? `${m.to}:${m.text}`, files)
				);
				return { provider_id: sent.id };
			}),
			reconcile:
				platform.consistency !== 'history'
					? undefined
					: (thread, since) =>
							need.pipe(
								Effect.flatMap((entry) =>
									entry.consistency !== 'history'
										? Effect.fail(notConnected(name))
										: call('history', async () => {
												const page = await entry.connection.history(thread, since);
												const messages = await Promise.all(
													page.messages.map((message) => stored(message, false))
												);
												return {
													messages: messages.map(({ wire }) => wire),
													complete: page.complete
												};
											})
								)
							),
			discover: () =>
				Effect.suspend(() => {
					const fn = live?.connection.discover;
					return fn === undefined
						? Effect.succeed([])
						: call('discover', async () => (await fn()).map(({ id, label }) => ({ id, label })));
				}),
			typing: (to, on) =>
				need.pipe(
					Effect.flatMap((entry) => call('typing', async () => entry.connection.typing?.(to, on))),
					Effect.asVoid
				),
			test: (input) =>
				Effect.gen(function* () {
					const to = Predicate.isObject(input) ? input['to'] : undefined;
					if (typeof to !== 'string' || to === '')
						return yield* Effect.fail(answerFailure('name where the test message goes', 400));
					const entry = yield* need;
					yield* call('test', async () => {
						const thread = (await entry.connection.openDirect?.(to)) ?? to;
						await entry.connection.send(thread, 'Norbital test message', crypto.randomUUID(), []);
					});
				})
		};
		return def;
	})
});
