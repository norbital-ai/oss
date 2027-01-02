// WhatsApp's patched receipt waits for a durable emit; SDK callbacks run in the link-owned FiberSet.
import {
	Cache,
	Cause,
	Clock,
	Data,
	Deferred,
	Effect,
	Exit,
	Fiber,
	FiberHandle,
	FiberSet,
	Option,
	Queue,
	Random,
	Result,
	Schedule,
	Schema,
	Semaphore,
	Predicate,
	Stream
} from 'effect';
import type {
	DriverEvent,
	DriverOpen,
	LinkStatus,
	OutboundAttachment
} from '@norbital-ai/host-api';
import type { Json } from 'effect/Schema';
import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { GroupMetadata } from '@whiskeysockets/baileys';
import { FirstSyncs, ProviderRuntime, type ProviderDef } from '../abi.ts';
import { LinkClosed, PairingInvalid, ProviderRefused, ProviderUnavailable } from '../errors.ts';
import { hostCall, str } from '../util.ts';

/** The part of a Baileys socket this adapter uses, read structurally. */
export type WaSocket = {
	// SDK event payloads enter as unknown and are decoded by the handler's actual schema.
	ev: { on(event: string, listener: (arg: unknown) => void): void };
	user?: { id: string; lid?: string } | undefined;
	/** The account's LID↔phone map. A group mention names our LID, and `user.lid` is optional and often absent. */
	signalRepository?:
		| {
				getLIDForPN?(pn: string): Promise<string | null>;
				lidMapping?: {
					getLIDForPN(pn: string): Promise<string | null>;
					getPNForLID(lid: string): Promise<string | null>;
				};
		  }
		| undefined;
	sendMessage(
		jid: string,
		content:
			| { text: string }
			| { image: Buffer; mimetype: string }
			| { document: Buffer; mimetype: string; fileName: string },
		options: { messageId: string }
	): Promise<{ key?: { id?: string | null }; message?: unknown } | undefined>;
	sendPresenceUpdate?(type: 'available' | 'composing' | 'paused', jid?: string): Promise<void>;
	/** Read receipts (blue ticks) for received messages. */
	readMessages?(keys: readonly MessageKey[]): Promise<void>;
	/** Asks WhatsApp for this chat's `presence.update` events (the sender typing). */
	presenceSubscribe?(jid: string): Promise<void>;
	requestPairingCode(phone: string): Promise<string>;
	groupMetadata?(jid: string): Promise<GroupMetadata>;
	groupFetchAllParticipating?(): Promise<Record<string, GroupMetadata>>;
	logout(): Promise<void>;
	end(error: Error | undefined): void | Promise<void>;
};
/** A received message's key, as `readMessages` takes it. */
type MessageKey = { remoteJid: string; id: string; participant?: string };
const decodeStringArray = Schema.decodeUnknownOption(Schema.Array(Schema.String));
const decodeUnknownArray = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));
const decodeGroupParticipantUpdate = Schema.decodeUnknownOption(
	Schema.Struct({ id: Schema.String })
);
const decodeGroupsUpdate = Schema.decodeUnknownOption(
	Schema.Array(Schema.Struct({ id: Schema.optionalKey(Schema.String) }))
);
const RawKey = Schema.Struct({
	key: Schema.Struct({
		remoteJid: Schema.String,
		id: Schema.String,
		fromMe: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
		participant: Schema.optionalKey(Schema.NullOr(Schema.String))
	})
});
/** `presence.update`: a chat and each participant's last known presence. */
const Presence = Schema.Struct({
	id: Schema.String,
	presences: Schema.Record(
		Schema.String,
		Schema.Struct({ lastKnownPresence: Schema.optionalKey(Schema.String) })
	)
});
/** The instance's keys as Baileys' `auth` reads them: Json values (its Buffers encoded), written through. */
export type WaStore = {
	/** The paired creds, or `null` for a new pairing. */
	readonly creds: Json | null;
	get(type: string, ids: readonly string[]): { [id: string]: Json };
	/** One Baileys `keys.set` (`null` deletes): one statement once paired. */
	set(data: { readonly [type: string]: { readonly [id: string]: Json | null } }): Promise<void>;
	/** The whole creds after a `creds.update`. */
	update(creds: Json): Promise<void>;
};
/** Baileys' `CacheStore`. */
export type WaCache = {
	get(key: string): Promise<unknown>;
	set(key: string, value: unknown): Promise<void>;
	del(key: string): Promise<void>;
	flushAll(): Promise<void>;
};
/** What a link hands its socket. */
export type WaConfig = {
	store: WaStore;
	/** A personal account (full history, the desktop companion); a workspace one skips the full history. */
	personal: boolean;
	/** Ask the phone for its whole history: a personal account, unless its import starts now (nothing older is kept). */
	fullHistory: boolean;
	/** The patch's hook: resolves once the message is stored; a rejection withholds the receipt and ends the socket. */
	beforeReceipt(message: unknown, type: 'notify' | 'append'): Promise<void>;
	/** Stores a decoded history chunk before the notification's receipt permits the next chunk. */
	beforeHistory(messages: readonly unknown[]): Promise<void>;
	/** A message we sent, for a recipient's retry receipt (kept across reconnects). */
	getMessage(key: { id?: string | null }): Promise<unknown>;
	cachedGroupMetadata(jid: string): Promise<GroupMetadata | undefined>;
	msgRetryCounterCache: WaCache;
	/** SDK version lookup shares the link's Effect cache. */
	version(
		load: (signal: AbortSignal) => Promise<{ version: number[]; isLatest: boolean }>
	): Promise<number[]>;
	/** Host-provided outbound fetch (SSRF-guarded `public_fetch` in production hosts). */
	fetch?: typeof fetch;
};
/** A message's media: its name, type and size (`bytes`), and its `data` when it was downloaded (`null`: too large, or not fetched). */
export type WaMedia = { name: string; mime: string; bytes: number; data: Uint8Array | null };
export type WaOpen = (c: WaConfig) => Promise<{
	socket: WaSocket;
	media(message: unknown, download: boolean): Promise<WaMedia | null>;
}>;
const CREDS = 'creds';
// libsignal (under Baileys) prints whole session records — private keys included — through the global console. Keep
// those lines' text and drop the records; every other console call passes through untouched.
const SESSION_LOG =
	/^(Closing session:|Opening session:|Removing old closed session:|Session already (closed|open)|Migrating session to:)/;
export const redactSessionLogs = (console_: Pick<Console, 'info' | 'warn'>) => {
	for (const level of ['info', 'warn'] as const) {
		const write = console_[level].bind(console_);
		console_[level] = (...args: unknown[]) =>
			typeof args[0] === 'string' && SESSION_LOG.test(args[0]) ? write(args[0]) : write(...args);
	}
};
redactSessionLogs(console);
const MEDIA_MAX = 32 * 1024 * 1024;
export type BaileysOptions = {
	open?: WaOpen;
	/** How long a closing link waits for messages in flight to land (default 10 s). */
	grace_ms?: number;
	/** How long an emit is retried in place before the socket ends unreceipted (default 30 s). */
	retry_ms?: number;
	/** How long opening a socket may take (default 60 s). */
	open_ms?: number;
};

export function baileys(o: BaileysOptions = {}): ProviderDef {
	return {
		_tag: 'ProviderDef',
		driver: 'whatsapp',
		personal: true,
		id: 'baileys',
		name: { en: 'WhatsApp (QR code)', zh: 'WhatsApp（二维码）' },
		icon: 'simple-icons:whatsapp',
		description: {
			en: 'Scan a QR code from Linked devices on your phone',
			zh: '在手机“已关联的设备”中扫描二维码'
		},
		import_start: { kind: 'timestamp', precision: 'second' },
		label: { en: 'QR code', zh: '二维码' },
		setup: {
			kind: 'qr',
			steps: []
		},
		// a message to the connected account itself: "Message yourself" on the phone
		test: {},
		open: (ctx) => link(ctx, o, false)
	};
}

export function baileysCode(o: BaileysOptions = {}): ProviderDef {
	return {
		_tag: 'ProviderDef',
		driver: 'whatsapp',
		personal: true,
		id: 'baileys-code',
		name: { en: 'WhatsApp (Phone number)', zh: 'WhatsApp（手机号配对）' },
		icon: 'simple-icons:whatsapp',
		description: {
			en: 'Link with your phone number and an 8-digit pairing code',
			zh: '使用手机号码和 8 位配对码关联设备'
		},
		import_start: { kind: 'timestamp', precision: 'second' },
		label: { en: 'Pairing code', zh: '配对码' },
		setup: {
			kind: 'code',
			steps: [],
			fields: [
				{
					name: 'phone',
					label: { en: 'Phone number', zh: '手机号码' },
					hint: {
						en: 'Digits with country code, e.g. 6591234567',
						zh: '含国家代码的纯数字，例如 6591234567'
					}
				}
			]
		},
		test: {},
		open: (ctx) => link(ctx, o, true)
	};
}

const digits = (jid: string | undefined) => jid?.split(':')[0]?.split('@')[0] ?? null;
const jidOf = (to: string) => (to.includes('@') ? to : `${to.replace(/\D/g, '')}@s.whatsapp.net`);
const paired = (creds: Json | null) =>
	Predicate.isObject(creds) && creds['account'] !== undefined && creds['account'] !== null;
const synced = (creds: Json | null) =>
	Predicate.isObject(creds) && Number(creds['accountSyncCounter'] ?? 0) > 0;
type Supervisor = Data.TaggedEnum<{
	Idle: {};
	Pairing: {};
	Connecting: {};
	RestartingAfterPairing: {};
	CatchingUp: {};
	Connected: {};
	Backoff: {};
	Closing: {};
	Terminal: { readonly code: string; readonly error: string };
}>;
const Supervisor = Data.taggedEnum<Supervisor>();
const TRANSITIONS: { readonly [Phase in Supervisor['_tag']]: readonly Supervisor['_tag'][] } = {
	Idle: ['Idle', 'Connecting', 'Pairing', 'Closing', 'Terminal'],
	Pairing: [
		'Pairing',
		'Connecting',
		'RestartingAfterPairing',
		'CatchingUp',
		'Backoff',
		'Closing',
		'Terminal',
		'Idle'
	],
	Connecting: [
		'Pairing',
		'RestartingAfterPairing',
		'CatchingUp',
		'Backoff',
		'Closing',
		'Terminal',
		'Idle',
		'Connecting'
	],
	RestartingAfterPairing: ['Connecting', 'Closing', 'Terminal', 'Idle'],
	CatchingUp: [
		'Connected',
		'RestartingAfterPairing',
		'Backoff',
		'Closing',
		'Terminal',
		'Connecting',
		'Idle'
	],
	Connected: ['Backoff', 'RestartingAfterPairing', 'Closing', 'Terminal', 'Connecting', 'Idle'],
	Backoff: ['Connecting', 'Closing', 'Terminal', 'Idle'],
	Closing: ['Idle', 'Closing', 'Terminal'],
	Terminal: ['Idle', 'Closing', 'Terminal']
};
type Classified =
	| { kind: 'terminal'; code: string; error: string; clear?: true }
	| { kind: 'restart' }
	| { kind: 'backoff'; floor?: number; cap?: number };
const loggedOut = (): Classified => ({
	kind: 'terminal',
	code: 'loggedOut',
	error: 'WhatsApp logged this device out. Pair again.',
	clear: true
});
const CLASSIFIERS: Readonly<Record<number, (wasPaired: boolean) => Classified>> = {
	401: loggedOut,
	419: loggedOut,
	403: () => ({
		kind: 'terminal',
		code: 'forbidden',
		error:
			'WhatsApp refused this account; it may be restricted. Check it on the phone before pairing again.'
	}),
	411: () => ({
		kind: 'terminal',
		code: 'unsupported',
		error:
			'This account cannot link a device this way. Update WhatsApp on the phone, then pair again.'
	}),
	440: () => ({
		kind: 'terminal',
		code: 'replaced',
		error:
			'Another session opened this account, so this one stopped. Pair it again here to take it back.'
	}),
	515: () => ({ kind: 'restart' }),
	503: () => ({ kind: 'backoff', floor: 30000, cap: 600000 }),
	408: (wasPaired) =>
		wasPaired
			? { kind: 'backoff' }
			: {
					kind: 'terminal',
					code: 'pairingExpired',
					error: 'The pairing expired before the phone linked. Pair again.'
				},
	428: () => ({ kind: 'backoff' }),
	500: () => ({ kind: 'backoff' })
};
export const classify = (code: number | undefined, wasPaired: boolean): Classified =>
	code === undefined
		? { kind: 'backoff' }
		: (CLASSIFIERS[code]?.(wasPaired) ??
			(code >= 400 && code < 500
				? {
						kind: 'terminal',
						code: `failure:${code}`,
						error: `WhatsApp refused the connection (${code}). Pair again.`
					}
				: { kind: 'backoff' }));
class Disconnected extends Schema.TaggedError<Disconnected>()('WhatsAppDisconnected', {
	code: Schema.optionalKey(Schema.Number),
	message: Schema.String,
	last_disconnect: Schema.Json
}) {}
const Connection = Schema.Struct({
	connection: Schema.optionalKey(Schema.String),
	qr: Schema.optionalKey(Schema.String),
	receivedPendingNotifications: Schema.optionalKey(Schema.Boolean),
	lastDisconnect: Schema.optionalKey(
		Schema.Struct({
			error: Schema.optionalKey(
				Schema.Struct({
					output: Schema.optionalKey(
						Schema.Struct({ statusCode: Schema.optionalKey(Schema.Number) })
					),
					message: Schema.optionalKey(Schema.String)
				})
			)
		})
	)
});
const Imported = Schema.Struct({
	messages: Schema.Array(Schema.Unknown),
	requestId: Schema.optionalKey(Schema.String)
});
const Group = Schema.Struct({
	id: Schema.String,
	owner: Schema.UndefinedOr(Schema.String),
	subject: Schema.String,
	participants: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			// Baileys writes absent attributes as explicit `undefined`.
			phoneNumber: Schema.optional(Schema.String),
			name: Schema.optional(Schema.String),
			notify: Schema.optional(Schema.String)
		})
	),
	addressingMode: Schema.optional(Schema.Literals(['lid', 'pn'])),
	ephemeralDuration: Schema.optional(Schema.Number)
});
/** Baileys' `messages.delete`: delete-for-me keys, or a cleared chat (`before`, ms, is the realm patch's clear bound). */
const Deleted = Schema.Union([
	Schema.Struct({
		keys: Schema.Array(Schema.Struct({ id: Schema.optional(Schema.NullOr(Schema.String)) }))
	}),
	Schema.Struct({
		jid: Schema.String,
		all: Schema.Literal(true),
		before: Schema.optional(Schema.Finite)
	})
]);
const Outbound = Schema.Struct({
	id: Schema.NonEmptyString,
	to: Schema.NonEmptyString,
	text: Schema.String
});
/** A message part's WhatsApp id, in Baileys' own shape (`generateMessageIDV2`): a retry names the same one. */
const messageIdOf = (id: string, part: number) =>
	`3EB0${createHash('sha256').update(`${id}:${part}`).digest('hex').toUpperCase().slice(0, 18)}`;
export const InboundMessage = Schema.Struct({
	id: Schema.String,
	thread: Schema.String,
	sent_at: Schema.String,
	source_at: Schema.String,
	from: Schema.Struct({ handle: Schema.String, name: Schema.NullOr(Schema.String) }),
	text: Schema.String,
	group: Schema.Boolean,
	attachments: Schema.Array(Schema.JsonObject),
	invocation: Schema.Literals(['direct', 'mention', 'reply', 'ambient']),
	reply_to: Schema.optionalKey(Schema.NullOr(Schema.String)),
	mentions: Schema.optionalKey(Schema.Array(Schema.String)),
	title: Schema.optionalKey(Schema.String),
	participants: Schema.optionalKey(
		Schema.Array(Schema.Struct({ handle: Schema.String, name: Schema.NullOr(Schema.String) }))
	),
	direction: Schema.optionalKey(Schema.Literals(['inbound', 'outbound'])),
	version: Schema.optionalKey(Schema.String),
	deleted: Schema.optionalKey(Schema.Boolean)
});

const keyStore = Effect.fn('WhatsApp.keyStore')(function* (
	ctx: DriverOpen,
	loaded: ReadonlyMap<string, Json>,
	onFence: Effect.Effect<void>
) {
	const keys = new Map<string, Json>();
	let creds: Json | null = null,
		dirty = false,
		first = false;
	for (const [key, value] of loaded)
		if (key === CREDS) creds = value;
		else keys.set(key, value);
	let held = paired(creds);
	const writes = yield* Semaphore.make(1);
	const seal = (changes: ReadonlyMap<string, Json | null>) =>
		Effect.uninterruptible(
			hostCall('store WhatsApp credentials', () => ctx.credentials.write(changes))
		).pipe(
			Effect.catchTag('Fenced', (error) =>
				onFence.pipe(Effect.andThen(Effect.fail(new LinkClosed({ message: error.message }))))
			)
		);
	const flush = writes.withPermit(
		Effect.suspend(() => {
			if (!held || !dirty) return Effect.void;
			const changes = new Map<string, Json | null>([[CREDS, creds], ...(first ? keys : [])]);
			const initial = first;
			first = false;
			dirty = false;
			return seal(changes).pipe(
				Effect.tapError(() =>
					Effect.sync(() => {
						dirty = true;
						first = initial;
					})
				)
			);
		})
	);
	return {
		get creds() {
			return creds;
		},
		get paired() {
			return held;
		},
		get(type: string, ids: readonly string[]): Record<string, Json> {
			const out: Record<string, Json> = {};
			for (const id of ids) {
				const value = keys.get(`${type}:${id}`);
				if (value !== undefined) out[id] = value;
			}
			return out;
		},
		set: (data: { readonly [type: string]: { readonly [id: string]: Json | null } }) =>
			Effect.suspend(() => {
				const changes = new Map<string, Json | null>();
				for (const [type, byId] of Object.entries(data))
					for (const [id, value] of Object.entries(byId)) {
						const key = `${type}:${id}`;
						if (value === null) keys.delete(key);
						else keys.set(key, value);
						changes.set(key, value);
					}
				return held && changes.size > 0 ? writes.withPermit(seal(changes)) : Effect.void;
			}),
		update: (next: Json) =>
			Effect.suspend(() => {
				creds = next;
				dirty = true;
				if (!held && paired(next)) {
					held = true;
					first = true;
				}
				return held ? flush : Effect.void;
			}),
		flush,
		settled: writes.withPermit(Effect.void),
		clear: writes.withPermit(
			Effect.suspend(() => {
				const names = [...keys.keys(), ...(creds === null ? [] : [CREDS])];
				keys.clear();
				creds = null;
				held = false;
				dirty = false;
				first = false;
				return names.length === 0 ? Effect.void : seal(new Map(names.map((name) => [name, null])));
			})
		)
	};
});

const link = Effect.fn('WhatsApp.open')(function* (
	ctx: DriverOpen,
	options: BaileysOptions,
	requirePhone = false
) {
	type Opened = Awaited<ReturnType<WaOpen>>;
	const open = options.open ?? baileysSocket,
		firstSyncs = yield* FirstSyncs,
		callbackRun = yield* ProviderRuntime;
	const callbacks = yield* FiberSet.make(),
		supervisor = yield* FiberHandle.make<void>();
	// External SDK Promise callbacks run only here and are interrupted with this link's scope.
	const sdk = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
		callbackRun(
			Effect.gen(function* () {
				const fiber = yield* FiberSet.run(callbacks, effect);
				return yield* Fiber.join(fiber);
			})
		);
	let current: Opened | undefined,
		phase: Supervisor = Supervisor.Idle(),
		account: string | null = null,
		lid: string | undefined,
		attempt = 0,
		openedAt = 0;
	// ponytail: in memory per link, the last 20 keys per chat; a reconnect forgets them (their ticks wait for the next message)
	const unread = new Map<string, MessageKey[]>();
	/** Sockets that announced `available` (WhatsApp shows typing only from an online account) and the DMs whose typing they watch. */
	const online = new WeakSet<WaSocket>(),
		watched = new WeakMap<WaSocket, Set<string>>();
	const status = (value: LinkStatus) => hostCall('report WhatsApp status', () => ctx.status(value));
	const transition = (next: Supervisor) =>
		Effect.suspend(() =>
			TRANSITIONS[phase._tag].includes(next._tag)
				? Effect.sync(() => {
						phase = next;
					})
				: Effect.die(`invalid WhatsApp supervisor transition ${phase._tag} → ${next._tag}`)
		);
	const terminal = (code: string, error: string, last_disconnect?: Json) =>
		Effect.gen(function* () {
			if (phase._tag === 'Closing' || phase._tag === 'Terminal') return;
			yield* transition(Supervisor.Terminal({ code, error }));
			yield* status({
				state: 'error',
				code,
				error,
				...(last_disconnect === undefined ? {} : { last_disconnect })
			});
			const socket = current?.socket;
			if (socket !== undefined)
				yield* hostCall('end terminal WhatsApp socket', () =>
					Promise.resolve(socket.end(undefined))
				).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
		});
	const store = yield* keyStore(
		ctx,
		yield* hostCall('read WhatsApp credentials', () => ctx.credentials.load()),
		Effect.suspend(() => terminal('replaced', 'the link was replaced')).pipe(
			Effect.tapCause(Effect.logWarning),
			Effect.ignore
		)
	);
	const sent = yield* Cache.make({
		capacity: 2000,
		lookup: (_key: string) => Effect.succeed<unknown>(undefined),
		timeToLive: '24 hours'
	});
	const fuselageSent = yield* Cache.make({
		capacity: 2000,
		lookup: (_key: string) => Effect.succeed(false),
		timeToLive: '24 hours'
	});
	const retries = yield* Cache.make({
		capacity: 2000,
		lookup: (_key: string) => Effect.succeed<unknown>(undefined),
		timeToLive: '1 hour'
	});
	let loadVersion:
		((signal: AbortSignal) => Promise<{ version: number[]; isLatest: boolean }>) | undefined;
	const versions = yield* Cache.makeWith(
		(_key: undefined) =>
			Effect.suspend(() => {
				const load = loadVersion;
				return load === undefined
					? Effect.fail(
							new ProviderUnavailable({ message: 'WhatsApp version source is unavailable' })
						)
					: hostCall('read WhatsApp version', load).pipe(
							Effect.timeoutOrElse({
								duration: '5 seconds',
								orElse: () =>
									Effect.fail(
										new ProviderUnavailable({ message: 'WhatsApp version lookup timed out' })
									)
							})
						);
			}),
		{
			capacity: 1,
			timeToLive: (exit) => (Exit.isSuccess(exit) && exit.value.isLatest ? '1 hour' : 0)
		}
	);
	const groups = yield* Cache.makeWith(
		(jid: string) =>
			Effect.gen(function* () {
				const socket = current?.socket;
				if (socket?.groupMetadata === undefined) return undefined;
				const load = socket.groupMetadata;
				const value = yield* hostCall('read WhatsApp group', () => load.call(socket, jid));
				yield* Schema.decodeUnknownEffect(Group)(value).pipe(
					Effect.mapError(
						() => new ProviderUnavailable({ message: 'WhatsApp group metadata is malformed' })
					)
				);
				// Keep SDK metadata, including its addressing mode and expiration, intact after validation.
				return value;
			}).pipe(
				Effect.tapCause(Effect.logWarning),
				Effect.orElseSucceed(() => undefined)
			),
		{
			capacity: 2000,
			timeToLive: (exit) =>
				Exit.isSuccess(exit) && exit.value !== undefined ? Infinity : '30 seconds'
		}
	);
	const historySerial = yield* Semaphore.make(1);
	const emitting = (event: DriverEvent) =>
		hostCall('store WhatsApp message', () => ctx.emit(event)).pipe(
			Effect.tapError((error) =>
				error._tag === 'Fenced' ? terminal('replaced', error.message) : Effect.logWarning(error)
			),
			Effect.retry({
				schedule: Schedule.max([
					Schedule.min([Schedule.exponential('250 millis'), Schedule.spaced('5 seconds')]),
					Schedule.during(options.retry_ms ?? 30000)
				]),
				while: (error) => error._tag !== 'Fenced' && !ctx.signal.aborted
			})
		);
	const groupOf = (jid: string) => Cache.get(groups, jid);
	const resolvePhone = (socket: WaSocket, jid: string) => {
		const mapping = socket.signalRepository?.lidMapping;
		return mapping === undefined
			? Effect.succeed(jid)
			: hostCall('resolve WhatsApp phone', () => mapping.getPNForLID(jid)).pipe(
					Effect.tapCause(Effect.logWarning),
					Effect.orElseSucceed(() => null)
				);
	};
	/** A chat's thread as `wire` names it: a DM by its phone JID once the LID resolves, a group by its JID. */
	const threadOf = (socket: WaSocket, jid: string) =>
		jid.endsWith('@lid')
			? resolvePhone(socket, jid).pipe(
					Effect.map((phone) =>
						phone?.endsWith('@s.whatsapp.net')
							? phone.replace(/:\d+(?=@s\.whatsapp\.net$)/, '')
							: jid
					)
				)
			: Effect.succeed(jid);
	const deletes = (got: Opened, type: 'messages.delete' | 'chats.delete', value: unknown) =>
		Effect.gen(function* () {
			const now = new Date(yield* Clock.currentTimeMillis).toISOString();
			const clears: { jid: string; before: string }[] = [],
				ids: Json[] = [];
			if (type === 'chats.delete')
				for (const jid of Option.getOrElse(decodeStringArray(value), () => []))
					clears.push({ jid, before: now });
			else {
				const decoded = Schema.decodeUnknownOption(Deleted)(value);
				if (Option.isNone(decoded)) return;
				const deleted = decoded.value;
				if ('keys' in deleted) {
					for (const key of deleted.keys)
						if (typeof key.id === 'string') ids.push({ id: key.id, deleted: true });
				} else
					clears.push({
						jid: deleted.jid,
						before: deleted.before === undefined ? now : new Date(deleted.before).toISOString()
					});
			}
			for (const clear of clears)
				yield* emitting({
					kind: 'clear',
					thread: yield* threadOf(got.socket, clear.jid),
					before: clear.before
				});
			if (ids.length > 0) yield* emitting({ kind: 'messages', messages: ids });
		});
	/** A live received message: its key waits for the read receipt `typing` sends, and a DM's typing is watched. */
	const heard = (socket: WaSocket, raw: unknown, message: Json) =>
		Effect.gen(function* () {
			const key = Option.getOrUndefined(Schema.decodeUnknownOption(RawKey)(raw))?.key;
			const thread = Predicate.isObject(message) ? str(message['thread']) : null;
			if (key === undefined || key.fromMe === true || thread === null) return;
			const keys = unread.get(thread) ?? [];
			keys.push({
				remoteJid: key.remoteJid,
				id: key.id,
				...(typeof key.participant === 'string' ? { participant: key.participant } : {})
			});
			unread.set(thread, keys.slice(-20));
			const seen = watched.get(socket) ?? new Set<string>();
			watched.set(socket, seen);
			if (key.remoteJid.endsWith('@g.us') || seen.has(key.remoteJid)) return;
			seen.add(key.remoteJid);
			const subscribe = socket.presenceSubscribe;
			if (subscribe !== undefined)
				yield* hostCall('watch WhatsApp typing', () => subscribe.call(socket, key.remoteJid)).pipe(
					Effect.tapCause(Effect.logWarning),
					Effect.ignore
				);
		});
	const wire = (got: Opened, raw: unknown, live: boolean) =>
		Effect.gen(function* () {
			const found = whatsappMessage(raw, got.socket.user?.id, {
				...(lid === undefined ? {} : { lid })
			});
			if (found === null) return null;
			if (
				ctx.import_start?.kind === 'since' &&
				Date.parse(found.sent_at) < Date.parse(ctx.import_start.at)
			)
				return null;
			// a revoke names only its target: the engine tombstones the row, or holds the id so a later copy never lands
			if (found.deleted === true) {
				const revoke: Json = {
					id: found.id,
					deleted: true,
					source_at: found.sent_at
				};
				return { message: revoke, bins: undefined };
			}
			// Suppress echoes of messages Fuselage itself sent through this link; human-sent fromMe messages flow as outbound.
			if (found.direction === 'outbound' && (yield* Cache.has(fuselageSent, found.id))) return null;
			const group = found.group ? yield* groupOf(found.thread) : undefined;
			const participants =
				group?.participants === undefined || !ctx.personal
					? undefined
					: yield* Effect.forEach(
							group.participants,
							(participant) =>
								Effect.gen(function* () {
									const handle =
										participant.phoneNumber ??
										(participant.id.endsWith('@lid')
											? ((yield* resolvePhone(got.socket, participant.id)) ?? participant.id)
											: participant.id);
									return { handle, name: participant.name ?? participant.notify ?? null };
								}),
							{ concurrency: 'unbounded' }
						);
			const sender = found.from.handle;
			const phone = sender.endsWith('@lid') ? yield* resolvePhone(got.socket, sender) : sender;
			const media = yield* hostCall('read WhatsApp media', () => got.media(raw, live));
			if (found.text === '' && media === null) return null;
			const resolvedFrom = phone?.endsWith('@s.whatsapp.net')
				? { ...found.from, handle: phone }
				: found.from;
			const resolvedThread =
				phone?.endsWith('@s.whatsapp.net') && !found.group
					? phone.replace(/:\d+(?=@s\.whatsapp\.net$)/, '')
					: found.thread;
			const message: typeof InboundMessage.Type = {
				id: found.id,
				thread: resolvedThread,
				sent_at: found.sent_at,
				source_at: found.sent_at,
				from: resolvedFrom,
				text: found.text,
				group: found.group,
				attachments:
					media === null
						? []
						: [
								{
									name: media.name,
									mime: media.mime,
									bytes: media.bytes,
									...(media.data === null ? {} : { bin: 0 })
								}
							],
				invocation: found.invocation,
				direction: found.direction,
				...(found.reply_to === undefined ? {} : { reply_to: found.reply_to }),
				...(found.mentions === undefined ? {} : { mentions: found.mentions }),
				...(found.version === undefined ? {} : { version: found.version }),
				...(group?.subject ? { title: group.subject } : {}),
				...(participants === undefined ? {} : { participants })
			};
			return { message, ...(media?.data ? { bins: [media.data] } : {}) };
		});
	const imported = (got: Opened, raws: readonly unknown[], backfill: boolean) =>
		historySerial.withPermit(
			Effect.gen(function* () {
				let messages: Json[] = [];
				for (const raw of raws) {
					const found = yield* wire(got, raw, !backfill);
					if (found === null) continue;
					if (!backfill) yield* heard(got.socket, raw, found.message);
					if (found.bins === undefined) {
						messages.push(found.message);
						if (messages.length === 100) {
							yield* emitting({
								kind: 'messages',
								messages,
								...(backfill ? { history: true } : {})
							});
							messages = [];
						}
					} else
						yield* emitting({
							kind: 'messages',
							messages: [found.message],
							bins: found.bins,
							...(backfill ? { history: true } : {})
						});
				}
				if (messages.length > 0)
					yield* emitting({
						kind: 'messages',
						messages,
						...(backfill ? { history: true } : {})
					});
			})
		);
	// shortcut: unpatched SDKs cannot backpressure history; retain every chunk until drained, then upgrade their receipt hook.
	const acknowledged = yield* Queue.unbounded<
		{ got: Opened; messages: readonly unknown[]; history: boolean },
		Cause.Done
	>();
	const historyWorker = yield* Stream.fromQueue(acknowledged).pipe(
		Stream.runForEach((chunk) =>
			imported(chunk.got, chunk.messages, chunk.history).pipe(
				Effect.tapCause(Effect.logWarning),
				Effect.catch((error) =>
					error._tag === 'Fenced'
						? terminal('replaced', error.message)
						: phase._tag === 'Closing' || phase._tag === 'Terminal' || current !== chunk.got
							? Effect.void
							: hostCall('end WhatsApp socket after history failure', () =>
									Promise.resolve(
										chunk.got.socket.end(
											Object.assign(new Error(error.message), { output: { statusCode: 428 } })
										)
									)
								).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
				)
			)
		),
		Effect.forkScoped
	);

	const session = (phone?: string) =>
		Effect.scoped(
			Effect.gen(function* () {
				const restarting = phase._tag === 'RestartingAfterPairing';
				yield* transition(Supervisor.Connecting());
				yield* status({
					state: 'connecting',
					detail: restarting
						? 'restarting after pairing'
						: `opening the socket (attempt ${attempt + 1})`,
					...(account === null ? {} : { account })
				});
				const syncedGate = yield* Deferred.make<void>(),
					held = yield* FiberHandle.make<void>(),
					catchUp = yield* FiberHandle.make<void>();
				if (store.paired && !synced(store.creds)) {
					const acquired = yield* Deferred.make<void>();
					yield* FiberHandle.run(
						held,
						firstSyncs.withPermit(
							Deferred.succeed(acquired, undefined).pipe(
								Effect.andThen(Deferred.await(syncedGate)),
								Effect.timeoutOption('2 minutes'),
								Effect.asVoid
							)
						)
					);
					yield* Deferred.await(acquired);
				}
				const config: WaConfig = {
					store: {
						get creds() {
							return store.creds;
						},
						get: store.get,
						set: (data) => sdk(store.set(data)),
						update: (creds) =>
							sdk(
								store.update(creds).pipe(
									Effect.tapError((error) =>
										error._tag === 'LinkClosed'
											? Effect.void
											: Effect.logWarning(error).pipe(
													Effect.andThen(
														Effect.suspend(() => {
															const active = current;
															return phase._tag === 'Closing' ||
																phase._tag === 'Terminal' ||
																active === undefined
																? Effect.void
																: hostCall(
																		'end WhatsApp socket after credential write failure',
																		() =>
																			Promise.resolve(
																				active.socket.end(
																					Object.assign(new Error(error.message), {
																						output: { statusCode: 428 }
																					})
																				)
																			)
																	).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
														})
													)
												)
									)
								)
							)
					},
					personal: ctx.personal,
					fullHistory:
						ctx.personal &&
						!(ctx.import_start?.kind === 'since' && ctx.import_start.origin === 'now'),
					beforeHistory: (messages) =>
						sdk(
							Effect.gen(function* () {
								const got = current;
								if (phase._tag === 'Closing' || got === undefined || phase._tag === 'Terminal')
									return yield* Effect.fail(
										new LinkClosed({ message: 'the WhatsApp link is closing' })
									);
								yield* imported(got, messages, true);
							})
						),
					beforeReceipt: (raw) =>
						sdk(
							Effect.gen(function* () {
								const got = current;
								if (phase._tag === 'Closing' || got === undefined || phase._tag === 'Terminal')
									return yield* Effect.fail(
										new LinkClosed({ message: 'the WhatsApp link is closing' })
									);
								const found = yield* wire(got, raw, true);
								if (found !== null) {
									yield* emitting({
										kind: 'messages',
										messages: [found.message],
										...(found.bins === undefined ? {} : { bins: found.bins })
									});
									yield* heard(got.socket, raw, found.message);
								}
							})
						),
					getMessage: (key) => sdk(Cache.get(sent, key.id ?? '')),
					cachedGroupMetadata: (jid) => sdk(groupOf(jid)),
					msgRetryCounterCache: {
						get: (key) => sdk(Cache.get(retries, key)),
						set: (key, value) => sdk(Cache.set(retries, key, value)),
						del: (key) => sdk(Cache.invalidate(retries, key)),
						flushAll: () => sdk(Cache.invalidateAll(retries))
					},
					version: (load) => {
						loadVersion = load;
						return sdk(Cache.get(versions, undefined).pipe(Effect.map((value) => value.version)));
					},
					fetch: ctx.fetch
				};
				const got = yield* Effect.acquireRelease(
					Effect.tryPromise({
						try: (signal) => {
							const pending = open(config);
							void pending.then(
								(late) =>
									signal.aborted
										? Promise.resolve(late.socket.end(undefined)).catch((error) =>
												console.warn('[providers] late WhatsApp socket did not end', error)
											)
										: undefined,
								() => undefined
							);
							return pending;
						},
						catch: (error) =>
							new ProviderUnavailable({
								message: `the socket did not open: ${error instanceof Error ? error.message : 'SDK refused'}`
							})
					}).pipe(
						Effect.timeoutOrElse({
							duration: options.open_ms ?? 60000,
							orElse: () =>
								Effect.fail(
									new ProviderUnavailable({
										message: 'the socket did not open within its deadline'
									})
								)
						})
					),
					(got) =>
						hostCall('end WhatsApp socket', () => Promise.resolve(got.socket.end(undefined))).pipe(
							Effect.tapCause(Effect.logWarning),
							Effect.ignore,
							Effect.tap(() =>
								Effect.sync(() => {
									if (current === got) current = undefined;
								})
							)
						)
				);
				current = got;
				let codeAsked = false;
				const connected = () =>
					Effect.gen(function* () {
						if (current !== got || phase._tag !== 'CatchingUp') return;
						yield* transition(Supervisor.Connected());
						yield* status({
							state: 'connected',
							account,
							about: account === null ? {} : { account }
						});
					});
				const events = Stream.callback<{ type: string; value: unknown }>((queue) =>
					Effect.sync(() => {
						for (const type of [
							'connection.update',
							'creds.update',
							'group-participants.update',
							'groups.update',
							'messaging-history.set',
							'messages.upsert',
							'messages.update',
							'messages.delete',
							'chats.delete',
							'message-receipt.update',
							'presence.update'
						])
							got.socket.ev.on(type, (value: unknown) => {
								if (current !== got || phase._tag === 'Closing') return;
								// The scoped SDK runner starts synchronous invalidation before the next receipt callback.
								if (type === 'group-participants.update') {
									const decoded = decodeGroupParticipantUpdate(value);
									if (Option.isSome(decoded)) void sdk(Cache.invalidate(groups, decoded.value.id));
									return;
								}
								if (type === 'groups.update') {
									const decoded = decodeGroupsUpdate(value);
									if (Option.isSome(decoded))
										for (const group of decoded.value)
											if (group.id !== undefined) void sdk(Cache.invalidate(groups, group.id));
									return;
								}
								if (type === 'messaging-history.set' || type === 'messages.upsert') {
									const decoded = Schema.decodeUnknownOption(Imported)(value);
									if (
										Option.isSome(decoded) &&
										(type === 'messaging-history.set' || decoded.value.requestId !== undefined)
									)
										Queue.offerUnsafe(acknowledged, {
											got,
											messages: decoded.value.messages,
											history: type === 'messaging-history.set'
										});
								} else Queue.offerUnsafe(queue, { type, value });
							});
					})
				);
				yield* events.pipe(
					Stream.runForEach(({ type, value }) =>
						Effect.gen(function* () {
							if (type === 'connection.update') {
								const decoded = Schema.decodeUnknownOption(Connection)(value);
								if (Option.isNone(decoded)) return;
								const update = decoded.value;
								if (update.qr !== undefined) {
									const qr = update.qr;
									if (phone === undefined || codeAsked) {
										yield* transition(Supervisor.Pairing());
										yield* Effect.sync(() => ctx.pairing({ kind: 'qr', value: qr }));
										yield* status({ state: 'pairing' });
									} else {
										codeAsked = true;
										const code = yield* hostCall('request WhatsApp pairing code', () =>
											got.socket.requestPairingCode(phone)
										);
										yield* transition(Supervisor.Pairing());
										yield* Effect.sync(() => ctx.pairing({ kind: 'code', value: code }));
										yield* status({ state: 'pairing' });
									}
								}
								if (update.connection === 'open') {
									account = digits(got.socket.user?.id);
									openedAt = yield* Clock.currentTimeMillis;
									yield* transition(Supervisor.CatchingUp());
									const repository = got.socket.signalRepository;
									const mapped = yield* hostCall(
										'read WhatsApp LID',
										() =>
											repository?.lidMapping?.getLIDForPN(got.socket.user?.id ?? '') ??
											repository?.getLIDForPN?.(got.socket.user?.id ?? '') ??
											Promise.resolve(null)
									).pipe(
										Effect.tapCause(Effect.logWarning),
										Effect.orElseSucceed(() => null)
									);
									lid = got.socket.user?.lid ?? mapped ?? undefined;
									yield* status({
										state: 'connecting',
										detail: 'catching up on missed messages',
										...(account === null ? {} : { account })
									});
									yield* FiberHandle.run(catchUp, connected().pipe(Effect.delay('30 seconds')));
								}
								if (update.receivedPendingNotifications) {
									yield* FiberHandle.clear(catchUp);
									yield* connected();
								}
								if (update.connection === 'close') {
									const code = update.lastDisconnect?.error?.output?.statusCode,
										message = update.lastDisconnect?.error?.message ?? 'closed';
									return yield* Effect.fail(
										new Disconnected({
											...(code === undefined ? {} : { code }),
											message,
											last_disconnect: {
												code: code ?? null,
												message,
												at: new Date(yield* Clock.currentTimeMillis).toISOString()
											}
										})
									);
								}
							} else if (type === 'messages.delete' || type === 'chats.delete') {
								// app-state deletes (delete for me, clear chat, delete chat): Baileys has already stored the
								// collection's version, so a refused emit is logged, not retried by a reconnect
								yield* deletes(got, type, value).pipe(
									Effect.tapCause(Effect.logWarning),
									Effect.ignore
								);
							} else if (type === 'presence.update') {
								// the sender is typing: the engine holds their burst a little longer
								const decoded = Schema.decodeUnknownOption(Presence)(value);
								if (Option.isSome(decoded)) {
									const typing = Object.values(decoded.value.presences).some(
										(p) =>
											p.lastKnownPresence === 'composing' || p.lastKnownPresence === 'recording'
									);
									const thread = yield* threadOf(got.socket, decoded.value.id);
									yield* hostCall('report WhatsApp typing', () =>
										ctx.emit({ kind: 'presence', thread, typing })
									).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
								}
							} else if (type === 'creds.update') {
								if (synced(store.creds)) yield* Deferred.succeed(syncedGate, undefined);
							} else if (type === 'messages.update' || type === 'message-receipt.update') {
								const decoded = decodeUnknownArray(value);
								if (Option.isSome(decoded)) {
									const now = yield* Clock.currentTimeMillis;
									for (const item of decoded.value) {
										const receipt =
											type === 'messages.update'
												? baileysReceipt(item, now)
												: baileysGroupReceipt(item, now);
										if (receipt !== null)
											yield* hostCall('store WhatsApp receipt', () =>
												ctx.emit({ kind: 'delivery', ...receipt })
											).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
									}
								}
							}
						})
					)
				);
			})
		);
	const backoff = Schedule.spaced('2 seconds').pipe(
		Schedule.modifyDelay(({ input }) =>
			Effect.gen(function* () {
				const action: Classified =
					input instanceof Disconnected ? classify(input.code, store.paired) : { kind: 'backoff' };
				if (action.kind === 'restart') return 0;
				if (openedAt > 0 && (yield* Clock.currentTimeMillis) - openedAt >= 60000) attempt = 0;
				const floor = action.kind === 'backoff' ? (action.floor ?? 0) : 0,
					cap = action.kind === 'backoff' ? (action.cap ?? 120000) : 120000;
				const ceiling = Math.min(cap, Math.max(2000, floor) * 2 ** attempt++);
				return Math.max(floor, (yield* Random.next) * ceiling);
			})
		)
	);
	const start = (phone?: string) =>
		FiberHandle.run(
			supervisor,
			session(phone).pipe(
				Effect.tapError((error) =>
					Effect.gen(function* () {
						if (phase._tag === 'Terminal' || phase._tag === 'Closing') return;
						const action: Classified =
							error._tag === 'WhatsAppDisconnected'
								? classify(error.code, store.paired)
								: { kind: 'backoff' };
						if (action.kind === 'terminal') {
							if (action.clear) yield* store.clear;
							yield* terminal(
								action.code,
								action.error,
								error._tag === 'WhatsAppDisconnected' ? error.last_disconnect : undefined
							);
						} else if (action.kind === 'restart') {
							yield* store.flush;
							yield* transition(Supervisor.RestartingAfterPairing());
						} else {
							yield* transition(Supervisor.Backoff());
							yield* status({
								state: 'reconnecting',
								detail: error.message,
								last_disconnect:
									error._tag === 'WhatsAppDisconnected'
										? error.last_disconnect
										: {
												code: null,
												message: error.message,
												at: new Date(yield* Clock.currentTimeMillis).toISOString()
											}
							});
						}
					})
				),
				Effect.retry({
					schedule: backoff,
					while: () => phase._tag !== 'Closing' && phase._tag !== 'Terminal'
				}),
				Effect.tapCause(Effect.logWarning),
				Effect.ignore
			)
		).pipe(Effect.asVoid);
	if (store.paired) yield* start();
	else yield* status({ state: 'unpaired' });
	return {
		pair: (input: Json) =>
			Effect.gen(function* () {
				const phone = Predicate.isObject(input)
					? str(input['phone'])?.replace(/\D/g, '')
					: undefined;
				if (
					(requirePhone && (phone === undefined || phone === null || !/^\d{6,15}$/.test(phone))) ||
					(!requirePhone && phone !== undefined && phone !== null && !/^\d{6,15}$/.test(phone))
				)
					return yield* Effect.fail(
						new PairingInvalid({ message: 'a pairing phone is digits, country code first' })
					);
				yield* FiberHandle.clear(supervisor);
				yield* store.clear;
				attempt = 0;
				account = null;
				yield* transition(Supervisor.Idle());
				yield* start(phone ?? undefined);
			}),
		unpair: () =>
			Effect.gen(function* () {
				yield* transition(Supervisor.Closing());
				const socket = current?.socket;
				if (socket !== undefined)
					yield* hostCall('log out WhatsApp', () => socket.logout()).pipe(
						Effect.tapCause(Effect.logWarning),
						Effect.ignore
					);
				yield* FiberHandle.clear(supervisor);
				yield* FiberSet.awaitEmpty(callbacks);
				yield* store.settled;
			}),
		close: Effect.gen(function* () {
			yield* transition(Supervisor.Closing());
			yield* FiberSet.awaitEmpty(callbacks).pipe(Effect.timeoutOption(options.grace_ms ?? 10000));
			yield* FiberHandle.clear(supervisor);
			yield* Queue.end(acknowledged);
			yield* Fiber.join(historyWorker).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
			yield* FiberSet.clear(callbacks);
			yield* store.flush.pipe(
				Effect.catch((error) =>
					error._tag === 'LinkClosed'
						? Effect.void
						: Effect.logWarning(error).pipe(
								Effect.andThen(
									status({ state: 'error', code: 'credsNotPersisted', error: error.message }).pipe(
										Effect.tapCause(Effect.logWarning),
										Effect.ignore
									)
								)
							)
				)
			);
		}),
		send: (message: Json, files: readonly OutboundAttachment[] = []) =>
			Effect.gen(function* () {
				const socket = current?.socket;
				if (socket === undefined || (phase._tag !== 'Connected' && phase._tag !== 'CatchingUp'))
					return yield* Effect.fail(
						new ProviderRefused({ message: 'the WhatsApp session is not open', permanent: false })
					);
				const outbound = yield* Schema.decodeUnknownEffect(Outbound)(message).pipe(
					Effect.mapError(
						() => new PairingInvalid({ message: 'a WhatsApp message needs `to` and `text`' })
					)
				);
				const remember = (result: Awaited<ReturnType<WaSocket['sendMessage']>>) =>
					Effect.gen(function* () {
						const id = result?.key?.id;
						if (typeof id === 'string' && result?.message !== undefined && result.message !== null)
							yield* Cache.set(sent, id, result.message);
						return id;
					});
				// No `idempotent_sends`: a stable id keeps receipts on one message, but nothing in Baileys or any published
				// source shows WhatsApp dropping a repeat of it, so a send that timed out stays `uncertain`.
				const jid = jidOf(outbound.to);
				const primaryId = messageIdOf(outbound.id, 0);
				yield* Cache.set(fuselageSent, primaryId, true);
				yield* hostCall('store outbound WhatsApp reference', () =>
					ctx.emit({ kind: 'outbound_ref', message: outbound.id, provider_id: primaryId })
				);
				const id = yield* remember(
					yield* hostCall('send WhatsApp message', () =>
						socket.sendMessage(jid, { text: outbound.text }, { messageId: primaryId })
					)
				);
				if (typeof id === 'string') yield* Cache.set(fuselageSent, id, true);
				for (const [index, file] of files.entries()) {
					const partId = messageIdOf(outbound.id, index + 1);
					yield* Cache.set(fuselageSent, partId, true);
					const sentPart = yield* remember(
						yield* hostCall('send WhatsApp attachment', () =>
							socket.sendMessage(
								jid,
								file.mime.startsWith('image/')
									? { image: Buffer.from(file.bytes), mimetype: file.mime }
									: { document: Buffer.from(file.bytes), mimetype: file.mime, fileName: file.name },
								{ messageId: partId }
							)
						)
					);
					if (typeof sentPart === 'string') yield* Cache.set(fuselageSent, sentPart, true);
				}
				if (typeof id !== 'string')
					return yield* Effect.fail(
						new ProviderUnavailable({ message: 'WhatsApp returned no message id' })
					);
				return { provider_id: id };
			}),
		// typing on reads the chat's waiting messages (blue ticks) and, once per socket, goes online first
		typing: (to: string, on: boolean) =>
			Effect.gen(function* () {
				const socket = current?.socket,
					presence = socket?.sendPresenceUpdate;
				if (socket === undefined || presence === undefined || phase._tag !== 'Connected') return;
				if (on) {
					const keys = unread.get(to),
						read = socket.readMessages;
					unread.delete(to);
					if (keys !== undefined && read !== undefined)
						yield* hostCall('read WhatsApp messages', () => read.call(socket, keys));
					if (!online.has(socket)) {
						online.add(socket);
						yield* hostCall('WhatsApp online', () => presence.call(socket, 'available'));
					}
				}
				yield* hostCall('WhatsApp typing', () =>
					presence.call(socket, on ? 'composing' : 'paused', jidOf(to))
				);
			}),
		discover: () =>
			Effect.gen(function* () {
				const socket = current?.socket;
				const fetchAll = socket?.groupFetchAllParticipating;
				if (
					socket === undefined ||
					fetchAll === undefined ||
					(phase._tag !== 'Connected' && phase._tag !== 'CatchingUp')
				)
					return [];
				const map = yield* hostCall('list WhatsApp groups', () => fetchAll.call(socket));
				return Object.entries(map)
					.map(([id, meta]) => ({
						id,
						label:
							typeof meta?.subject === 'string' && meta.subject.trim() !== ''
								? meta.subject.trim()
								: id
					}))
					.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
			})
	};
});

type Report = Extract<DriverEvent, { kind: 'delivery' }>['report'];
/** WhatsApp's `WebMessageInfo.Status`: ERROR, PENDING, SERVER_ACK, DELIVERY_ACK, READ, PLAYED. */
const RECEIPT: { readonly [status: number]: 'failed' | 'sent' | 'delivered' | 'read' } = {
	0: 'failed',
	2: 'sent',
	3: 'delivered',
	4: 'read',
	5: 'read'
};
/** One `messages.update` entry on a message we sent → its delivery report, or `null` (someone else's message, no status change). */
export function baileysReceipt(
	u: unknown,
	now: number
): { provider_id: string; report: Report } | null {
	if (
		!Predicate.isObject(u) ||
		!Predicate.isObject(u['key']) ||
		u['key']['fromMe'] !== true ||
		!Predicate.isObject(u['update'])
	)
		return null;
	const id = str(u['key']['id']),
		status = u['update']['status'];
	const kind = typeof status === 'number' ? RECEIPT[status] : undefined;
	if (id === null || kind === undefined) return null;
	const at = new Date(now).toISOString();
	const report: Report =
		kind === 'failed'
			? { kind: 'failed', at, provider: 'baileys', reason: 'WhatsApp reported an error' }
			: kind === 'sent'
				? { kind: 'sent', at, provider: 'baileys' }
				: kind === 'delivered'
					? { kind: 'delivered', at, provider: 'baileys' }
					: { kind: 'read', at, provider: 'baileys' };
	return { provider_id: id, report };
}
/** One `message-receipt.update` entry (a group member's receipt on a message we sent) → its delivery report, or `null`. */
export function baileysGroupReceipt(
	u: unknown,
	now: number
): { provider_id: string; report: Report } | null {
	if (
		!Predicate.isObject(u) ||
		!Predicate.isObject(u['key']) ||
		u['key']['fromMe'] !== true ||
		!Predicate.isObject(u['receipt'])
	)
		return null;
	const id = str(u['key']['id']),
		r = u['receipt'];
	const set = (k: string) => r[k] !== undefined && r[k] !== null;
	if (id === null) return null;
	const at = new Date(now).toISOString();
	if (set('readTimestamp') || set('playedTimestamp'))
		return { provider_id: id, report: { kind: 'read', at, provider: 'baileys' } };
	if (set('receiptTimestamp'))
		return { provider_id: id, report: { kind: 'delivered', at, provider: 'baileys' } };
	return null;
}

export type WhatsAppRevoke = {
	readonly id: string;
	readonly sent_at: string;
	readonly deleted: true;
};
export type WhatsAppParsedMessage = {
	readonly id: string;
	readonly thread: string;
	readonly sent_at: string;
	readonly from: { readonly handle: string; readonly name: string | null };
	readonly text: string;
	readonly group: boolean;
	readonly attachments: readonly [];
	readonly direction: 'inbound' | 'outbound';
	readonly invocation: 'direct' | 'mention' | 'reply' | 'ambient';
	readonly deleted?: undefined;
	readonly reply_to?: string | null;
	readonly mentions?: readonly string[];
	readonly version?: string;
};
export type WhatsAppMessage = WhatsAppRevoke | WhatsAppParsedMessage;

/** One Baileys `WAMessage` (read structurally) → the 2-way wire message, or `null` (a receipt or empty message). */
export function whatsappMessage(
	msg: unknown,
	self: string | undefined,
	options: { lid?: string } = {}
): WhatsAppMessage | null {
	if (!Predicate.isObject(msg) || !Predicate.isObject(msg['key'])) return null;
	const key = msg['key'],
		jid = str(key['remoteJid']),
		id = str(key['id']),
		content = unwrap(msg['message']);
	const ts = Number(msg['messageTimestamp']);
	if (jid === null || id === null || !Predicate.isObject(content) || !Number.isFinite(ts))
		return null;
	const group = jid.endsWith('@g.us');
	const sent_at = new Date(ts * 1000).toISOString();
	const alternate = str(key['remoteJidAlt']);
	const from = {
		handle: group
			? (str(key['participantPn']) ?? str(key['participant']) ?? jid)
			: alternate?.endsWith('@s.whatsapp.net')
				? alternate
				: jid,
		name: str(msg['pushName'])?.trim() ?? null
	};
	const attachments: readonly [] = [];
	const direction: 'inbound' | 'outbound' = key['fromMe'] === true ? 'outbound' : 'inbound';
	const base = {
		thread:
			!group && from.handle.endsWith('@s.whatsapp.net')
				? from.handle.replace(/:\d+(?=@s\.whatsapp\.net$)/, '')
				: jid,
		sent_at,
		from,
		group,
		attachments,
		direction
	};
	// a sender's revoke tombstones the message (sparse: the engine tombstones or holds the id); an edit converges its
	// text (the target id is the edited message's)
	const protocol = content['protocolMessage'];
	if (Predicate.isObject(protocol)) {
		const target = Predicate.isObject(protocol['key']) ? str(protocol['key']['id']) : null;
		if (target === null) return null;
		if (Number(protocol['type']) === 0) return { id: target, sent_at, deleted: true };
		const edited = unwrap(protocol['editedMessage']);
		if (Number(protocol['type']) !== 14 || !Predicate.isObject(edited)) return null;
		return {
			...base,
			id: target,
			text: whatsappText(edited),
			version: sent_at,
			invocation: 'ambient'
		};
	}
	const text = whatsappText(content) || whatsappMediaDescription(content);
	const context = [
		content['extendedTextMessage'],
		content['imageMessage'],
		content['documentMessage'],
		content['videoMessage']
	].find(
		(x): x is Record<string, unknown> =>
			Predicate.isObject(x) && Predicate.isObject(x['contextInfo'])
	);
	const info = Predicate.isObject(context?.['contextInfo']) ? context['contextInfo'] : undefined;
	// Both of our identities: WhatsApp addresses a linked device by LID in `mentionedJid`, so matching only the phone
	// JID the number prints as reads every real mention as ambient. Either form, with or without a device suffix.
	const ours = [self, options.lid].flatMap((x) => {
		const bare = x?.split(':')[0]?.split('@')[0];
		return bare === undefined || bare === '' ? [] : [bare];
	});
	const isOurs = (j: string): boolean => ours.some((b) => j.startsWith(b));
	// every JID the message mentions, as the engine's `mentions` (a row nobody answered is diagnosed from them)
	const mentions = Array.isArray(info?.['mentionedJid'])
		? info['mentionedJid'].filter((j): j is string => typeof j === 'string')
		: [];
	// a reply to anybody is not a reply to us: only a quote of our own message counts, which `participant` names
	const repliedToUs = typeof info?.['participant'] === 'string' && isOurs(info['participant']);
	return {
		...base,
		id,
		text,
		reply_to: str(info?.['stanzaId']),
		mentions,
		invocation: !group
			? 'direct'
			: mentions.some(isOurs)
				? 'mention'
				: repliedToUs
					? 'reply'
					: 'ambient'
	};
}
/** The content inside WhatsApp's future-proof wrappers (disappearing, view-once, edited, captioned document), as Baileys' `normalizeMessageContent`. */
const WRAPPERS = [
	'ephemeralMessage',
	'viewOnceMessage',
	'documentWithCaptionMessage',
	'viewOnceMessageV2',
	'viewOnceMessageV2Extension',
	'editedMessage',
	'associatedChildMessage',
	'groupStatusMessage',
	'groupStatusMessageV2'
] as const;
const unwrap = (content: unknown): unknown => {
	for (let depth = 0; depth < 5 && Predicate.isObject(content); depth++) {
		const outer = content;
		const inner = WRAPPERS.map((k) => outer[k]).find(Predicate.isObject);
		if (inner === undefined) break;
		content = inner['message'];
	}
	return content;
};
function whatsappMediaDescription(content: Readonly<Record<string, unknown>>): string {
	for (const [kind, label] of [
		['documentMessage', 'Document'],
		['imageMessage', 'Image'],
		['videoMessage', 'Video'],
		['audioMessage', 'Audio']
	] as const) {
		if (Predicate.isObject(content[kind]))
			return `[${label}${str(content[kind]['fileName']) === null ? '' : `: ${str(content[kind]['fileName'])}`}]`;
	}
	return '';
}

function whatsappText(content: Readonly<Record<string, unknown>>): string {
	for (const [k, f] of [
		['conversation', null],
		['extendedTextMessage', 'text'],
		['imageMessage', 'caption'],
		['videoMessage', 'caption'],
		['documentMessage', 'caption']
	] as const) {
		const v = f === null ? content[k] : Predicate.isObject(content[k]) ? content[k][f] : undefined;
		if (typeof v === 'string') return v;
	}
	return '';
}

type Baileys = {
	default: (o: object) => WaSocket;
	initAuthCreds(): object;
	BufferJSON: { replacer(k: string, v: unknown): unknown; reviver(k: string, v: unknown): unknown };
	proto: { Message: { AppStateSyncKeyData: { fromObject(o: object): unknown } } };
	fetchLatestWaWebVersion(o: {
		signal?: AbortSignal;
	}): Promise<{ version: number[]; isLatest: boolean }>;
	Browsers: { ubuntu(n: string): unknown; macOS(n: string): unknown };
	getMediaKeys(
		buffer: Uint8Array | string,
		mediaType: string
	): Promise<{ iv: Uint8Array; cipherKey: Uint8Array; macKey: Uint8Array }>;
};
const BaileysModule = Schema.declare<Baileys>((value): value is Baileys => {
	if (typeof value !== 'object' || value === null) return false;
	return (
		'default' in value &&
		typeof value.default === 'function' &&
		'initAuthCreds' in value &&
		typeof value.initAuthCreds === 'function' &&
		'fetchLatestWaWebVersion' in value &&
		typeof value.fetchLatestWaWebVersion === 'function' &&
		'getMediaKeys' in value &&
		typeof value.getMediaKeys === 'function' &&
		'BufferJSON' in value &&
		typeof value.BufferJSON === 'object' &&
		value.BufferJSON !== null &&
		'replacer' in value.BufferJSON &&
		typeof value.BufferJSON.replacer === 'function' &&
		'reviver' in value.BufferJSON &&
		typeof value.BufferJSON.reviver === 'function' &&
		'proto' in value &&
		typeof value.proto === 'object' &&
		value.proto !== null &&
		'Message' in value.proto &&
		(typeof value.proto.Message === 'object' || typeof value.proto.Message === 'function') &&
		value.proto.Message !== null &&
		'AppStateSyncKeyData' in value.proto.Message &&
		typeof value.proto.Message.AppStateSyncKeyData === 'function' &&
		'fromObject' in value.proto.Message.AppStateSyncKeyData &&
		typeof value.proto.Message.AppStateSyncKeyData.fromObject === 'function' &&
		'Browsers' in value &&
		typeof value.Browsers === 'object' &&
		value.Browsers !== null &&
		'macOS' in value.Browsers &&
		typeof value.Browsers.macOS === 'function' &&
		'ubuntu' in value.Browsers &&
		typeof value.Browsers.ubuntu === 'function'
	);
});
const MediaData = Schema.NullOr(
	Schema.Struct({
		mimetype: Schema.optionalKey(Schema.String),
		fileName: Schema.optionalKey(Schema.String),
		fileLength: Schema.optionalKey(Schema.Unknown),
		directPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
		url: Schema.optionalKey(Schema.NullOr(Schema.String)),
		mediaKey: Schema.optionalKey(Schema.Unknown)
	})
);
const MediaEnvelope = Schema.Struct({
	message: Schema.optionalKey(
		Schema.Struct({
			imageMessage: Schema.optionalKey(MediaData),
			documentMessage: Schema.optionalKey(MediaData),
			videoMessage: Schema.optionalKey(MediaData),
			audioMessage: Schema.optionalKey(MediaData)
		})
	)
});
const WHATSAPP_MEDIA_HOST = /^(?:mmg[a-z0-9-]*|media-[a-z0-9-]+\.cdn)\.whatsapp\.net$/i;
const WHATSAPP_DIRECT_PATH = /^\/[^\s@\\]+$/;
const MEDIA_ENCRYPTED_OVERHEAD = 64;
const MEDIA_MIN_ENCRYPTED_BYTES = 26;
const MEDIA_KIND_TYPE = {
	imageMessage: 'image',
	documentMessage: 'document',
	videoMessage: 'video',
	audioMessage: 'audio'
} as const;

export function resolveWhatsAppMediaUrl(
	directPath: string | null | undefined,
	url: string | null | undefined
): string | null {
	if (
		typeof directPath === 'string' &&
		WHATSAPP_DIRECT_PATH.test(directPath) &&
		!directPath.includes('..') &&
		!directPath.includes('//')
	) {
		const built = Result.try(() => new URL(`https://mmg.whatsapp.net${directPath}`));
		if (
			Result.isSuccess(built) &&
			built.success.protocol === 'https:' &&
			built.success.hostname === 'mmg.whatsapp.net'
		)
			return built.success.href;
	}
	if (typeof url === 'string' && url !== '') {
		const parsed = Result.try(() => new URL(url));
		if (
			Result.isSuccess(parsed) &&
			parsed.success.protocol === 'https:' &&
			!parsed.success.username &&
			!parsed.success.password &&
			(!parsed.success.port || parsed.success.port === '443') &&
			WHATSAPP_MEDIA_HOST.test(parsed.success.hostname)
		)
			return parsed.success.href;
	}
	return null;
}

export async function downloadWhatsAppMedia(params: {
	readonly directPath: string | null | undefined;
	readonly url: string | null | undefined;
	readonly mediaKey: unknown;
	readonly mediaType: 'image' | 'document' | 'video' | 'audio';
	readonly fetcher: typeof fetch;
	readonly getMediaKeys: Baileys['getMediaKeys'];
	readonly maxBytes?: number;
}): Promise<Uint8Array | null> {
	const downloadUrl = resolveWhatsAppMediaUrl(params.directPath, params.url);
	if (downloadUrl === null) throw new Error('WhatsApp media URL is missing or not allowed');
	const rawKey = params.mediaKey;
	const mediaKey =
		rawKey instanceof Uint8Array
			? rawKey
			: typeof rawKey === 'string' && rawKey.length > 0
				? rawKey
				: null;
	if (mediaKey === null) throw new Error('WhatsApp media key is missing');
	const maxPlain = params.maxBytes ?? MEDIA_MAX;
	const maxEncrypted = maxPlain + MEDIA_ENCRYPTED_OVERHEAD;
	const overflow = new AbortController();
	const signal = AbortSignal.any([AbortSignal.timeout(30_000), overflow.signal]);
	const response = await params.fetcher(downloadUrl, {
		headers: { Origin: 'https://web.whatsapp.com' },
		signal,
		redirect: 'error'
	});
	if (!response.ok) throw new Error(`WhatsApp media download failed with HTTP ${response.status}`);
	const chunks: Uint8Array[] = [];
	let total = 0;
	if (response.body !== null) {
		const reader = response.body.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > maxEncrypted) {
					overflow.abort();
					await reader.cancel().catch(() => undefined);
					return null;
				}
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
	} else {
		const buf = new Uint8Array(await response.arrayBuffer());
		if (buf.byteLength > maxEncrypted) return null;
		chunks.push(buf);
		total = buf.byteLength;
	}
	const encrypted = Buffer.concat(chunks, total);
	if (encrypted.byteLength < MEDIA_MIN_ENCRYPTED_BYTES)
		throw new Error('WhatsApp media payload is too short');
	const ciphertext = encrypted.subarray(0, encrypted.byteLength - 10);
	const mac = encrypted.subarray(encrypted.byteLength - 10);
	const { iv, cipherKey, macKey } = await params.getMediaKeys(mediaKey, params.mediaType);
	const expectedMac = createHmac('sha256', macKey)
		.update(iv)
		.update(ciphertext)
		.digest()
		.subarray(0, 10);
	if (expectedMac.byteLength !== mac.byteLength || !timingSafeEqual(expectedMac, mac))
		throw new Error('WhatsApp media MAC verification failed');
	const decipher = createDecipheriv('aes-256-cbc', cipherKey, iv);
	const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
	return decrypted.byteLength <= maxPlain ? new Uint8Array(decrypted) : null;
}

/** The real socket. Baileys is an optional dependency, so it is imported by name at first use. */
export const baileysSocket: WaOpen = async (c) => {
	const name = '@whiskeysockets/baileys';
	const b = await Schema.decodeUnknownPromise(BaileysModule)(await import(name));
	const encode = (value: unknown): Promise<Json> =>
		Schema.decodeUnknownPromise(Schema.fromJsonString(Schema.Json))(
			JSON.stringify(value, b.BufferJSON.replacer)
		);
	const revive = (j: Json): unknown => JSON.parse(JSON.stringify(j), b.BufferJSON.reviver);
	const creds = await Schema.decodeUnknownPromise(Schema.Record(Schema.String, Schema.Unknown))(
		c.store.creds === null ? b.initAuthCreds() : revive(c.store.creds)
	);
	const keys = {
		get: async (type: string, ids: string[]) => {
			const out: { [id: string]: unknown } = {};
			for (const [id, v] of Object.entries(c.store.get(type, ids))) {
				const x = revive(v);
				out[id] =
					type === 'app-state-sync-key' && Predicate.isObject(x)
						? b.proto.Message.AppStateSyncKeyData.fromObject(x)
						: x;
			}
			return out;
		},
		set: async (data: { [type: string]: { [id: string]: unknown } }) =>
			c.store.set(
				Object.fromEntries(
					await Promise.all(
						Object.entries(data).map(async ([type, byId]) => [
							type,
							Object.fromEntries(
								await Promise.all(
									Object.entries(byId).map(async ([id, v]) => [
										id,
										v === null || v === undefined ? null : await encode(v)
									])
								)
							)
						])
					)
				)
			)
	};
	const quiet = {
		level: 'silent',
		child: () => quiet,
		trace() {},
		debug() {},
		info() {},
		warn() {},
		error: (m: unknown) => console.error('[baileys]', m)
	};
	const socket = b.default({
		version: await c.version((signal) => b.fetchLatestWaWebVersion({ signal })),
		auth: { creds, keys },
		logger: quiet,
		markOnlineOnConnect: false,
		beforeReceipt: c.beforeReceipt,
		beforeHistory: c.beforeHistory,
		getMessage: c.getMessage,
		cachedGroupMetadata: c.cachedGroupMetadata,
		msgRetryCounterCache: c.msgRetryCounterCache,
		// WhatsApp terminates a 'Desktop' companion before the QR (2026-10); 'Chrome' still syncs full history
		browser: c.personal ? b.Browsers.macOS('Chrome') : b.Browsers.ubuntu('Fuselage'),
		// full history only when it is kept; otherwise Baileys' default filter (no FULL chunks) still bootstraps the
		// LID mappings and the first app-state sync that the RECENT notification triggers
		...(c.fullHistory
			? { syncFullHistory: true, shouldSyncHistoryMessage: () => true }
			: { syncFullHistory: false })
	});
	// Baileys merges each update into `creds` first; the whole creds goes to the store
	socket.ev.on('creds.update', () => {
		void encode(creds)
			.then((stored) => c.store.update(stored))
			.catch((error) => {
				if (error instanceof LinkClosed) return;
				console.warn('[providers] WhatsApp creds not persisted', error);
				void Promise.resolve(
					socket.end(
						Object.assign(error instanceof Error ? error : new Error(String(error)), {
							output: { statusCode: 428 }
						})
					)
				).catch((endError) =>
					console.warn('[providers] WhatsApp socket did not end after creds failure', endError)
				);
			});
	});
	return {
		socket,
		async media(message, download) {
			// a disappearing or view-once message wraps its media; unwrapped as Baileys' `downloadMediaMessage` does
			const decoded = Schema.decodeUnknownOption(MediaEnvelope)({
				message: Predicate.isObject(message) ? unwrap(message['message']) : null
			});
			if (Option.isNone(decoded)) return null;
			const content = decoded.value.message ?? {};
			const kind = (
				['imageMessage', 'documentMessage', 'videoMessage', 'audioMessage'] as const
			).find((k) => content[k] !== undefined && content[k] !== null);
			if (kind === undefined) return null;
			const m = content[kind];
			if (m === undefined || m === null) return null;
			const mime = m.mimetype ?? 'application/octet-stream',
				declared = Number(m.fileLength ?? 0);
			let data: Uint8Array | null = null;
			if (download && declared <= MEDIA_MAX) {
				const downloaded = await downloadWhatsAppMedia({
					directPath: m.directPath,
					url: m.url,
					mediaKey: m.mediaKey,
					mediaType: MEDIA_KIND_TYPE[kind],
					fetcher: c.fetch ?? fetch,
					getMediaKeys: b.getMediaKeys
				}).then(
					(got) => Result.succeed(got),
					(error: unknown) => Result.fail(error)
				);
				if (Result.isSuccess(downloaded)) data = downloaded.success;
				else {
					console.warn(
						'[providers] WhatsApp media download failed; retaining its descriptor',
						downloaded.failure
					);
				}
			}
			// a photo carries no file name: its message id keeps every one distinct (a name alone does not)
			const key = Predicate.isObject(message) ? message['key'] : undefined;
			const id = Predicate.isObject(key) && typeof key['id'] === 'string' ? key['id'] : undefined;
			return {
				name:
					m.fileName ??
					`whatsapp${id === undefined ? '' : `-${id}`}.${mime.split('/')[1] ?? 'bin'}`,
				mime,
				bytes: data?.byteLength ?? declared,
				data
			};
		}
	};
};
