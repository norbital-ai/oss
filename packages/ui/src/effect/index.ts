// `@norbital-ai/ui/effect`: the one Svelte edge. A page's Effects run on the browser runtime its mount creates
// (`mount_edge(ManagedRuntime.make(ShellLive))` in the shell, the root layout in a host app): `run` hands `{#await}` a
// Promise, `fork` runs an event handler's effect, `observe` owns streamed state and `attach` runs a scoped
// fiber for an element's lifetime. Every fiber runs in the mounted runtime's scope, so unmounting interrupts them all.
import {
	Cause,
	Effect,
	Exit,
	Option,
	Predicate,
	Result,
	Stream,
	type Fiber,
	type ManagedRuntime,
	type Scope
} from 'effect';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import { watch } from '../behaviors/index.js';
import { untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import { createSubscriber } from 'svelte/reactivity';
import { isTracking } from './tracking.svelte.js';

let edge: ManagedRuntime.ManagedRuntime<never, unknown> | null = null;
let running = 0;

/**
 * Binds the edge to a mount's runtime (the latest mount wins). The returned function disposes the runtime, which
 * interrupts every fiber still running on it and waits for them.
 */
export function mount_edge<R, E>(runtime: ManagedRuntime.ManagedRuntime<R, E>): () => Promise<void> {
	edge = runtime;
	return () => {
		if (edge === runtime) edge = null;
		return runtime.dispose();
	};
}

/** Fibers started through any edge and not yet ended: the mount/unmount leak check reads it. */
export const running_fibers = (): number => running;

function forked<A, E>(effect: Effect.Effect<A, E>): Fiber.Fiber<A, unknown> {
	if (edge === null)
		throw new Error(
			'No ui edge is mounted: the shell mount (or the host layout) calls mount_edge first.'
		);
	// a defect has no handler here: it is logged, then ends the fiber
	const runtime = edge;
	// Effect execution may start synchronously. Only the attachment/source factory declares
	// Svelte dependencies; reads inside its fiber must not restart the attachment or stream.
	const fiber = untrack(() =>
		runtime.runFork(effect.pipe(Effect.tapDefect((defect) => Effect.logError(defect))))
	);
	running++;
	fiber.addObserver(() => {
		running--;
	});
	return fiber;
}

/** For `{#await run(effect)}`: resolves with the success, rejects with the tagged failure for `{:catch}` to render. */
export const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => {
	const fiber = forked(effect);
	// repository-health:allow EFF2 -- The rendering edge exposes this owned fiber as a Promise for Svelte await blocks.
	return new Promise((resolve, reject) => {
		fiber.addObserver((exit) =>
			Exit.isSuccess(exit) ? resolve(exit.value) : reject(Cause.squash(exit.cause))
		);
	});
};

/** For an event handler: runs the effect; `onFailure` receives its failure, and the type requires it when one can occur. */
export function fork<A>(effect: Effect.Effect<A>): void;
export function fork<A, E>(effect: Effect.Effect<A, E>, onFailure: (error: E) => void): void;
export function fork<A, E>(effect: Effect.Effect<A, E>, onFailure?: (error: E) => void): void {
	forked(
		onFailure === undefined
			? effect
			: Effect.catch(effect, (error) => Effect.sync(() => onFailure(error)))
	);
}

/** Component-owned query state shared by one-shot Effects and live Streams. */
type QueryState<A, E> = {
	readonly result: AsyncResult.AsyncResult<A, E>;
	readonly current: A | undefined;
	readonly error: E | undefined;
	/** Waiting for the first answer, rather than for an open subscription to end. */
	readonly loading: boolean;
	/** Restarts the source; its answer or failure is delivered through this state. */
	refetch(): Effect.Effect<void>;
	subscribe(run: (value: A | undefined) => void): () => void;
};
/** A server answer may seed the first render and hydration, never a later query scope. */
export type QueryOptions<A> = { readonly initial?: NoInfer<A> };
/** Fresh arrays and plain row objects let Svelte's keyed items observe every frame; native class values retain identity. */
function fresh<A>(value: A): A;
function fresh(value: unknown): unknown {
	return Array.isArray(value)
		? value.map(fresh)
		: Predicate.isObject(value) && Object.getPrototypeOf(value) === Object.prototype
			? { ...value }
			: value;
}
/** `target` carrying `source`'s getters, live. */
function with_getters<T extends object, S extends object>(target: T, source: S): T & S;
function with_getters(target: object, source: object): object {
	return Object.defineProperties(target, Object.getOwnPropertyDescriptors(source));
}

/**
 * A live read in a component (call it while the component initializes): the stream `source()` names, or none for
 * `null`. A change of its reactive inputs subscribes the new stream from empty; teardown interrupts the fiber.
 */
export function observe<A, E>(
	source: () => Stream.Stream<A, E> | null,
	options: QueryOptions<A> = {}
): QueryState<A, E> {
	let result: AsyncResult.AsyncResult<A, E> =
		options.initial === undefined
			? AsyncResult.initial(true)
			: AsyncResult.success(options.initial, { waiting: true });
	let first = true;
	let notify: (() => void) | undefined;
	let refresh: (() => void) | undefined;
	const track = createSubscriber((update) => {
		notify = update;
		return () => {
			notify = undefined;
		};
	});
	const trackRefresh = createSubscriber((update) => {
		refresh = update;
		return () => {
			refresh = undefined;
		};
	});
	const readers = new Set<(value: A | undefined) => void>();
	const current = () => Option.getOrUndefined(AsyncResult.value(result));
	const emit = (next: AsyncResult.AsyncResult<A, E>) => {
		result = next;
		notify?.();
		for (const read of readers) read(current());
	};
	watch(
		() => {
			trackRefresh();
			return source();
		},
		(stream) => {
			emit(
				stream === null ? AsyncResult.initial(false) : first ? result : AsyncResult.initial(true)
			);
			first = false;
			if (stream === null) return;
			let active = true;
			const fiber = forked(
				Stream.runForEach(stream, (value) =>
					Effect.sync(() => {
						if (active) emit(AsyncResult.success(fresh(value)));
					})
				).pipe(
					Effect.catch((error) =>
						Effect.sync(() => {
							if (active) emit(AsyncResult.failure(Cause.fail(error)));
						})
					),
					Effect.onExit((exit) =>
						Effect.sync(() => {
							if (!active) return;
							if (Exit.isFailure(exit)) {
								emit(
									Cause.hasInterruptsOnly(exit.cause)
										? AsyncResult.initial(false)
										: AsyncResult.failure(exit.cause)
								);
							} else if (result.waiting) emit(AsyncResult.initial(false));
						})
					)
				)
			);
			return () => {
				active = false;
				fiber.interruptUnsafe();
			};
		}
	);
	return {
		get result() {
			track();
			return result;
		},
		get current() {
			track();
			return current();
		},
		get error() {
			track();
			return Option.getOrUndefined(AsyncResult.error(result));
		},
		get loading() {
			track();
			return result.waiting;
		},
		refetch: () => Effect.sync(() => refresh?.()),
		subscribe(read) {
			readers.add(read);
			read(current());
			return () => {
				readers.delete(read);
			};
		}
	};
}

/** A one-shot read composes into the same state and lifetime as a live query. */
export function observe_once<A, E>(
	source: () => Effect.Effect<A, E> | null,
	options: QueryOptions<A> = {}
): QueryState<A, E> {
	return observe(() => {
		const effect = source();
		return effect === null ? null : Stream.fromEffect(effect);
	}, options);
}

/** Discriminated lifecycle phase of a reactive query: initial (with optional seed), success, or failure (retaining the last good value if any). */
export type ReactiveQueryPhase<A, E> =
	| { readonly status: 'initial'; readonly value: Option.Option<A> }
	| { readonly status: 'success'; readonly value: A }
	| { readonly status: 'failure'; readonly error: E; readonly previous: Option.Option<A> };

/**
 * A query's component reads subscribe; its Promise and Effect edges read once outside component reactivity.
 * Bind the returned handle in `<script>` (or `$derived`) and read `.current` / `.loading` / `.error` in markup;
 * avoid calling the query factory inline inside `{#await ...}` or markup expressions.
 */
export function reactive_query<A, E>(
	effect: Effect.Effect<A, E>,
	stream: Stream.Stream<Result.Result<A, E>>,
	initial = Option.none<A>()
) {
	let phase: ReactiveQueryPhase<A, E> = { status: 'initial', value: initial };
	let gettersRead = false;
	const waiting = new Set<{ resolve(value: A): void; reject(error: E): void }>();
	const track = createSubscriber((update) => {
		const fiber = forked(
			Stream.runForEach(stream, (answer) =>
				Effect.sync(() => {
					const first = phase.status === 'initial';
					const previous =
						phase.status === 'success'
							? Option.some(phase.value)
							: phase.status === 'failure'
								? phase.previous
								: phase.value;
					if (Result.isSuccess(answer)) {
						phase = { status: 'success', value: fresh(answer.success) };
						for (const waiter of waiting) waiter.resolve(answer.success);
					} else {
						phase = { status: 'failure', error: answer.failure, previous };
						for (const waiter of waiting) waiter.reject(answer.failure);
					}
					waiting.clear();
					// When only `.then` subscribed (no `.current`/`.loading`/`.error` getter read), the first
					// emission settles any awaiting promise directly. Skipping `update()` on that initial emit
					// stops an inline `{#await ctx.query(...)}` from re-evaluating into an infinite replay loop.
					if (gettersRead || !first) update();
				})
			)
		);
		return () => fiber.interruptUnsafe();
	});
	const state = {
		get state(): ReactiveQueryPhase<A, E> {
			gettersRead = true;
			track();
			return phase;
		},
		get current() {
			gettersRead = true;
			track();
			return phase.status === 'success'
				? phase.value
				: Option.getOrUndefined(phase.status === 'failure' ? phase.previous : phase.value);
		},
		get loading() {
			gettersRead = true;
			track();
			return phase.status === 'initial' && Option.isNone(phase.value);
		},
		get error() {
			gettersRead = true;
			track();
			return phase.status === 'failure' ? phase.error : undefined;
		},
		get then(): Promise<A>['then'] {
			const reactive = isTracking();
			if (reactive) track();
			return (onfulfilled, onrejected) => {
				const promise = !reactive
					? run(effect)
					: phase.status === 'failure'
						? Promise.reject<A>(phase.error)
						: phase.status === 'success'
							? Promise.resolve(phase.value)
							: Option.isSome(phase.value)
								? Promise.resolve(phase.value.value)
								: new Promise<A>((resolve, reject) => waiting.add({ resolve, reject }));
				return promise.then(onfulfilled, onrejected);
			};
		}
	};
	return with_getters(
		Effect.suspend(() => effect),
		state
	);
}

/** A visible-page clock ticks at calendar boundaries in the workspace's zone; no unit is a fixed snapshot. */
export function reactive_clock<T extends object>(
	snapshot: (at: Date) => T,
	unit?: 'minute' | 'hour' | 'day',
	zone = 'UTC',
	now = () => new Date()
) {
	const opened = now();
	if (unit === undefined) return snapshot(opened);
	let current = snapshot(opened);
	const parts = new Intl.DateTimeFormat('en-CA', {
		timeZone: zone,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23'
	});
	const key = (at: Date) =>
		parts
			.formatToParts(at)
			.filter(
				(p) =>
					p.type === 'year' ||
					p.type === 'month' ||
					p.type === 'day' ||
					(unit !== 'day' && p.type === 'hour') ||
					(unit === 'minute' && p.type === 'minute')
			)
			.map((p) => p.value)
			.join('-');
	let stamp = key(opened);
	const track = createSubscriber((update) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const tick = () => {
			if (timer !== undefined) clearTimeout(timer);
			if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
			const at = now(),
				next = key(at);
			if (next !== stamp) {
				stamp = next;
				current = snapshot(at);
				update();
			}
			// IANA offsets and daylight-saving transitions are minute-aligned. Recheck the zone at each minute boundary.
			timer = setTimeout(tick, 60_000 - (at.getTime() % 60_000));
		};
		tick();
		if (typeof document !== 'undefined') document.addEventListener('visibilitychange', tick);
		return () => {
			if (timer !== undefined) clearTimeout(timer);
			if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', tick);
		};
	});
	return new Proxy(current, {
		get: (_target, property) => {
			track();
			return Reflect.get(current, property);
		}
	});
}

/** `{@attach attach((node) => effect)}`: the effect runs scoped for the element's lifetime, interrupted when it leaves. */
export const attach =
	<N extends Element>(f: (node: N) => Effect.Effect<unknown, never, Scope.Scope>): Attachment<N> =>
	(node) => {
		const fiber = forked(Effect.scoped(f(node)));
		return () => fiber.interruptUnsafe();
	};

/** Discriminated lifecycle phase of a reactive async action (replacing coupled `busy` / `error` / `result` flags). */
export type AsyncActionPhase<A, E> =
	| { readonly status: 'idle' }
	| { readonly status: 'running' }
	| { readonly status: 'succeeded'; readonly value: A }
	| { readonly status: 'failed'; readonly error: E };

/** Reactive handle returned by `async_action`: exposes one discriminated `phase` and cancels stale runs automatically. */
export interface AsyncAction<I, A, E> {
	/** Current discriminated lifecycle phase; reading it inside a Svelte template or `$derived` subscribes reactively. */
	readonly phase: AsyncActionPhase<A, E>;
	/** Starts the action for `input`, interrupting any prior in-flight run so stale completions cannot overwrite newer state. */
	run(input: I): void;
	/** Interrupts any in-flight run and returns `phase` to `{ status: 'idle' }`. */
	cancel(): void;
	/** Alias for `cancel()`: clears any completed/failed state and interrupts any in-flight run. */
	reset(): void;
}

/**
 * Creates a single-slot reactive async action backed by an explicit discriminated union (`idle | running | succeeded | failed`).
 * Starting a new run automatically interrupts any previous in-flight fiber, and leaving the component interrupts active work.
 */
export function async_action<I, A, E>(
	effect: (input: I) => Effect.Effect<A, E>
): AsyncAction<I, A, E> {
	let phase: AsyncActionPhase<A, E> = { status: 'idle' };
	let active: Fiber.Fiber<Result.Result<A, E>, unknown> | null = null;
	let serial = 0;
	let notify: (() => void) | null = null;
	const track = createSubscriber((update) => {
		notify = update;
		return () => {
			notify = null;
			serial++;
			active?.interruptUnsafe();
			active = null;
		};
	});
	const setPhase = (next: AsyncActionPhase<A, E>) => {
		phase = next;
		notify?.();
	};
	const clear = () => {
		serial++;
		active?.interruptUnsafe();
		active = null;
		setPhase({ status: 'idle' });
	};
	return {
		get phase() {
			track();
			return phase;
		},
		run(input: I) {
			const mine = ++serial;
			active?.interruptUnsafe();
			setPhase({ status: 'running' });
			const fiber = forked(Effect.result(effect(input)));
			active = fiber;
			fiber.addObserver((exit) => {
				if (mine !== serial) return;
				active = null;
				if (Exit.isSuccess(exit)) {
					if (Result.isSuccess(exit.value)) {
						setPhase({ status: 'succeeded', value: fresh(exit.value.success) });
					} else {
						setPhase({ status: 'failed', error: exit.value.failure });
					}
					return;
				}
				if (!Cause.hasInterruptsOnly(exit.cause)) {
					setPhase({ status: 'idle' });
				}
			});
		},
		cancel: clear,
		reset: clear
	};
}
