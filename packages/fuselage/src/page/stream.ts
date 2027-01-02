// One scoped EventSource connection; every reconnect wait belongs to the consuming runtime. A page hidden for 30 s lets
// its connection go (the server's `every` timers and the stream's hold on the cell end with it) until it is visible.
import { Cause, Duration, Effect, Queue, Random, Schedule, Schema, Stream } from 'effect';
import { uuidv7 } from '@norbital-ai/host-api';
import { ProtocolFailed } from '../decl/errors.ts';
import { Frame, WireRead } from '../protocol/schema.ts';
import {
	brokenAs,
	CLOSED,
	hears,
	JOINED,
	LEADS,
	toldSeconds,
	waitsFor,
	type Ended,
	type Holds,
	type Part
} from './stream.kernel.ts';

export type EventSourceLike = {
	/** The address it opened, asked why when it refuses the stream (`toldWait`). */
	readonly url?: string | undefined;
	onmessage: ((event: MessageEvent<string>) => void) | null;
	onerror: ((event: Event) => void) | null;
	close(): void;
};
export type Signals = {
	readonly hidden: boolean;
	addEventListener(type: 'visibilitychange' | 'online', listener: () => void): void;
	removeEventListener?(type: 'visibilitychange' | 'online', listener: () => void): void;
};
/** The browser page's visibility (document) and connectivity (window); none outside a page. */
export const pageSignals = (): Signals | undefined =>
	typeof document === 'undefined'
		? undefined
		: {
				get hidden() {
					return document.hidden;
				},
				addEventListener: (type, listener) => {
					if (type === 'online') window.addEventListener(type, listener);
					else document.addEventListener(type, listener);
				},
				removeEventListener: (type, listener) => {
					if (type === 'online') window.removeEventListener(type, listener);
					else document.removeEventListener(type, listener);
				}
			};
/** A browser page with BroadcastChannel, Web Locks and WebCrypto's digest (a secure context). */
export const shareable = (): boolean =>
	typeof window !== 'undefined' &&
	typeof BroadcastChannel !== 'undefined' &&
	navigator.locks !== undefined &&
	typeof crypto !== 'undefined' &&
	typeof crypto.subtle?.digest === 'function';
/** A view a tab holds through the leader: its id (equal for equivalent reads, `create_fuselage`) and its read. */
type Attached = { readonly view: string; readonly read: WireRead };
/** What the leader hears of the other tabs: views attached, views detached, and a tab that has gone. */
export type Hold = Holds<Attached> | { readonly gone: string };
/** A tab's part in the browser's one live connection. */
export type SharedSource = EventSourceLike & {
	/** This tab holds the connection's lock and stream. */
	readonly leads: boolean;
	/** The first frame of the stream this tab opened (its connection's `hello`), once it arrives. */
	readonly own: string | undefined;
	/** The leader passes on a frame once it has applied it; a `hello` makes every tab attach its views again. */
	relay(data: string, hello: boolean): void;
	/** The leader sends one tab a frame: the image of a view it attached, or a refusal. */
	send(tab: string, frame: string): void;
	/** A follower attaches views to the leader's, or detaches them. */
	hold(attach: readonly Attached[], detach: readonly string[]): void;
	/** The leader hears every other tab's holds. */
	onhold: ((hold: Hold) => void) | null;
};
const Attach = Schema.Struct({ view: Schema.String, read: WireRead });
/**
 * On a tab's channel: a frame the leader applied, a joining tab's question, the leader's `hello` (to every tab for a new
 * connection, or to the tab that asked), a frame to one tab, and a follower's attach or detach.
 */
const TabMessage = Schema.Union([
	Schema.String,
	Schema.Struct({ ask: Schema.String }),
	Schema.Struct({ hello: Schema.String, to: Schema.optionalKey(Schema.String) }),
	Schema.Struct({ to: Schema.String, frame: Schema.String }),
	Schema.Struct({ tab: Schema.String, attach: Schema.Array(Attach) }),
	Schema.Struct({ tab: Schema.String, detach: Schema.Array(Schema.String) })
]);
const decodeMessage = Schema.decodeUnknownOption(TabMessage);
/**
 * One live connection per browser for `url`, however many tabs show it: HTTP/1.1 allows six connections a host, so a
 * stream per tab starves every other request of the sixth tab. The tab holding the Web Lock opens the stream and owns
 * every tab's views: equivalent ones are one registration on its connection, and it relays each frame over a
 * BroadcastChannel once applied. A follower attaches its views (`hold`) and is sent each one's current image before any
 * later frame; one that joins asks for the leader's `hello`. Each tab holds a lock of its own for its life: the leader
 * waits on it, so a tab that closes or dies lets its views go without a poll. When the leader goes its lock passes to
 * the next tab, whose `hello` makes every tab attach its views again.
 */
export function sharedSource(url: string, open: () => EventSourceLike): SharedSource {
	const name = `fuselage-live:${url}`,
		me = uuidv7(),
		channel = new BroadcastChannel(name),
		waiting = new AbortController(),
		watched = new Set<string>();
	let source: EventSourceLike | undefined,
		own: string | undefined,
		part: Part = JOINED,
		release: (() => void) | undefined,
		alive: (() => void) | undefined;
	const post = (message: typeof TabMessage.Type) => channel.postMessage(message);
	const deliver = (data: string) => self.onmessage?.(new MessageEvent('message', { data }));
	const self: SharedSource = {
		onmessage: null,
		onerror: null,
		onhold: null,
		get url() {
			return source?.url;
		},
		get leads() {
			return part.part === 'leads';
		},
		get own() {
			return own;
		},
		relay: (data, greet) => {
			if (greet) part = { ...part, hello: data };
			post(greet ? { hello: data } : data);
		},
		send: (to, frame) => post({ to, frame }),
		hold: (attach, detach) => {
			if (attach.length > 0) post({ tab: me, attach });
			if (detach.length > 0) post({ tab: me, detach });
		},
		close: () => {
			waiting.abort();
			channel.close();
			source?.close();
			source = undefined;
			part = CLOSED;
			release?.();
			alive?.();
		}
	};
	const isAbortError = (err: unknown): boolean =>
		typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
	// a holding tab's lock passes to the leader only when that tab closes or dies
	const watch = (tab: string) => {
		if (watched.has(tab)) return;
		watched.add(tab);
		navigator.locks
			.request(`${name}#${tab}`, { signal: waiting.signal }, () => {
				watched.delete(tab);
				if (self.leads) self.onhold?.({ gone: tab });
			})
			.catch((err: unknown) => {
				watched.delete(tab);
				if (isAbortError(err)) return;
				if (typeof console !== 'undefined')
					console.warn('fuselage live tab watch lock failed', err);
			});
	};
	channel.onmessage = (event: MessageEvent<unknown>) => {
		const message = decodeMessage(event.data);
		if (message._tag === 'None') return;
		const heard = hears(part, me, message.value);
		switch (heard.does) {
			case 'nothing':
				return;
			case 'deliver':
				return deliver(heard.data);
			case 'greet':
				part = { ...part, hello: heard.hello };
				return deliver(heard.hello);
			case 'answer':
				return post({ to: heard.to, hello: heard.hello });
			case 'hold':
				if ('attach' in heard.hold) watch(heard.hold.tab);
				self.onhold?.(heard.hold);
		}
	};
	const onLockFailure = (err: unknown) => {
		if (isAbortError(err)) return;
		if (typeof console !== 'undefined') console.warn('fuselage live lock failed', err);
		self.onerror?.(new Event('error'));
	};
	navigator.locks
		.request(
			`${name}#${me}`,
			{ signal: waiting.signal },
			() =>
				new Promise<void>((resolve) => {
					alive = resolve;
				})
		)
		.catch(onLockFailure);
	navigator.locks
		.request(
			name,
			{ signal: waiting.signal },
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
					part = JOINED;
					try {
						source = open();
					} catch {
						self.onerror?.(new Event('error'));
						return resolve();
					}
					part = LEADS;
					source.onmessage = (event) => {
						own ??= event.data;
						deliver(event.data);
					};
					source.onerror = (event) => self.onerror?.(event);
				})
		)
		.catch(onLockFailure);
	post({ ask: me });
	return self;
}
const decodeFrame = Schema.decodeUnknownResult(Schema.fromJsonString(Frame));
const reconnect = Schedule.min([
	Schedule.exponential('500 millis').pipe(
		Schedule.modifyDelay(({ duration }) =>
			Random.nextBetween(0.5, 1.5).pipe(Effect.map((factor) => Duration.times(duration, factor)))
		)
	),
	Schedule.spaced('30 seconds')
]);
/** The connection ended before its first frame: `url` refused it, or could not be reached. */
class Refused extends ProtocolFailed {
	readonly url: string;
	constructor(url: string) {
		super({ message: 'The live connection was refused.' });
		this.url = url;
	}
}
/**
 * Waits as long as the address that refused a stream says (`Retry-After` of a 503: as many pages are open as it serves,
 * or its release is changing), and up to half as long again, so that those refused together do not return together. An
 * `EventSource` tells that it was refused, never why, so the address is asked again for its answer. One that gives no
 * wait, or no answer in ten seconds, leaves the wait to the backoff.
 */
const toldWait = (url: string): Effect.Effect<void> =>
	Effect.tryPromise(async (signal) => {
		const response = await fetch(url, {
			credentials: 'include',
			cache: 'no-store',
			headers: { accept: 'text/event-stream' },
			signal
		});
		await response.body?.cancel();
		return toldSeconds(response.status, response.headers.get('retry-after'));
	}).pipe(
		Effect.timeout('10 seconds'),
		Effect.tapError(Effect.logDebug),
		Effect.orElseSucceed(() => 0),
		Effect.flatMap((seconds) =>
			seconds > 0
				? Effect.flatMap(Random.nextBetween(1, 1.5), (factor) =>
						Effect.sleep(Duration.seconds(seconds * factor))
					)
				: Effect.void
		)
	);
const until = (hidden: boolean, page: Signals) =>
	Effect.suspend(() =>
		page.hidden === hidden
			? Effect.void
			: Effect.callback<void>((resume) => {
					const check = () => {
						if (page.hidden === hidden) resume(Effect.void);
					};
					page.addEventListener('visibilitychange', check);
					return Effect.sync(() => page.removeEventListener?.('visibilitychange', check));
				})
	);
/** Waits while the page is hidden: a poll skips the reads nobody sees. */
export const visible: Effect.Effect<void> = Effect.suspend(() => {
	const page = pageSignals();
	return page === undefined ? Effect.void : until(false, page);
});
/** How long a hidden page keeps its live connection. */
const HIDDEN = Duration.seconds(30);

/** A frame as the stream decoded it, beside the text it came as (what a leading tab relays). */
export type Received = { readonly message: Frame; readonly data: string };
export function liveStream(
	open: () => EventSourceLike,
	onDown: Effect.Effect<void> = Effect.void,
	signals?: Signals,
	restart?: Effect.Effect<void>
): Stream.Stream<Received, ProtocolFailed> {
	const missing = new ProtocolFailed({ message: 'The live connection is gone.' }),
		asleep = new ProtocolFailed({ message: 'The page is hidden.' });
	const endedAs = (failure: unknown): Ended =>
		failure === missing
			? 'asked'
			: failure === asleep
				? 'hidden'
				: failure instanceof Refused
					? 'refused'
					: 'broken';
	const retry = reconnect.pipe(
		Schedule.modifyDelay(({ input, duration }) => {
			const wait = waitsFor(endedAs(input));
			if (wait === 'nothing') return Effect.succeed(Duration.zero);
			if (wait === 'visible' && signals !== undefined)
				return until(false, signals).pipe(Effect.as(Duration.zero));
			const waited =
				wait === 'told' && input instanceof Refused
					? Effect.all([Effect.sleep(duration), toldWait(input.url)], {
							concurrency: 'unbounded',
							discard: true
						})
					: Effect.sleep(duration);
			if (signals === undefined) return waited.pipe(Effect.as(Duration.zero));
			return Effect.raceFirst(
				waited,
				Effect.callback<void>((resume) => {
					const ready = () => resume(Effect.void);
					const visible = () => {
						if (!signals.hidden) ready();
					};
					signals.addEventListener('visibilitychange', visible);
					signals.addEventListener('online', ready);
					return Effect.sync(() => {
						signals.removeEventListener?.('visibilitychange', visible);
						signals.removeEventListener?.('online', ready);
					});
				})
			).pipe(Effect.as(Duration.zero));
		})
	);
	const connection = Stream.callback<Received, ProtocolFailed>((queue) =>
		Effect.acquireRelease(
			Effect.try({
				try: open,
				catch: () => new ProtocolFailed({ message: 'The live connection could not be opened.' })
			}),
			(source) => Effect.sync(() => source.close()).pipe(Effect.andThen(onDown))
		).pipe(
			Effect.flatMap((source) =>
				Effect.sync(() => {
					let heard = false;
					source.onmessage = (event) => {
						heard = true;
						const frame = decodeFrame(event.data);
						if (frame._tag === 'Success')
							Queue.offerUnsafe(queue, { message: frame.success, data: event.data });
						else
							Queue.failCauseUnsafe(
								queue,
								Cause.fail(
									new ProtocolFailed({ message: 'The live connection returned an invalid frame.' })
								)
							);
					};
					source.onerror = () => {
						const line = brokenAs(heard, source.url);
						Queue.failCauseUnsafe(
							queue,
							Cause.fail(
								line.ended === 'refused'
									? new Refused(line.by)
									: new ProtocolFailed({ message: 'The live connection was interrupted.' })
							)
						);
					};
				})
			)
		)
	);
	const restarting =
		restart === undefined
			? connection
			: connection.pipe(Stream.mergeEffect(restart.pipe(Effect.andThen(Effect.fail(missing)))));
	return (
		signals === undefined
			? restarting
			: restarting.pipe(
					Stream.mergeEffect(
						until(true, signals).pipe(
							Effect.andThen(
								Effect.raceFirst(
									Effect.sleep(HIDDEN).pipe(Effect.andThen(Effect.fail(asleep))),
									until(false, signals)
								)
							),
							Effect.forever
						)
					)
				)
	).pipe(Stream.retry(retry));
}
