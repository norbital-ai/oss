// The driver ABI, the providers' side. A provider is written as Effects (`ProviderDef`); the engine is another
// module graph and calls it through the Promise + AbortSignal contract (`Provider`, `Link`, `DriverOpen`). `to_drivers`
// is the one adapter: every call runs on the host's runner, an aborted signal interrupts it, a refusal crosses as the
// engine's `SendRefused` and any other failure as itself; a link's resources live in its own scope, closed by `close`.
import { Context, Effect, Exit, FiberSet, Layer, Scope, Semaphore } from 'effect';
import {
	type DriverOpen,
	type DriverPage,
	type Link,
	type LocalText,
	type OutboundAttachment,
	type Provider,
	type ReconcilePage,
	type Run,
	type SendReceipt,
	SendRefused
} from '@norbital-ai/host-api';
import type { Json } from 'effect/Schema';
import { ProviderRefused, type ProviderFailure } from './errors.ts';

/** The ABI runner for SDK callbacks; its fibers belong to the opened link's scope. */
export class ProviderRuntime extends Context.Service<ProviderRuntime, Run>()('providers/Runtime') {}
/** Process-wide first-sync admission, shared by the providers a host constructs once. */
export class FirstSyncs extends Context.Service<FirstSyncs, Semaphore.Semaphore>()(
	'providers/FirstSyncs'
) {
	static readonly layer = Layer.effect(FirstSyncs, Semaphore.make(2));
}

/** One instance's live link as a provider writes it: whichever members its driver supports, each an Effect (called detached, never through `this`). */
export type LinkDef = {
	readonly close?: Effect.Effect<void> | undefined;
	readonly pair?: ((input: Json) => Effect.Effect<void, ProviderFailure>) | undefined;
	readonly unpair?: (() => Effect.Effect<void, ProviderFailure>) | undefined;
	readonly test?: ((input: Json) => Effect.Effect<void, ProviderFailure>) | undefined;
	readonly send?:
		| ((
				message: Json,
				attachments: readonly OutboundAttachment[] | undefined
		  ) => Effect.Effect<SendReceipt, ProviderFailure>)
		| undefined;
	readonly typing?: ((to: string, on: boolean) => Effect.Effect<void, ProviderFailure>) | undefined;
	readonly request?: ((op: Json) => Effect.Effect<Json, ProviderFailure>) | undefined;
	readonly read?:
		| ((
				sync: string,
				partition: string,
				cursor: Json | null
		  ) => Effect.Effect<DriverPage, ProviderFailure>)
		| undefined;
	/** Absent where the platform keeps no history. */
	readonly reconcile?:
		((thread: string, since: string) => Effect.Effect<ReconcilePage, ProviderFailure>) | undefined;
	readonly discover?:
		(() => Effect.Effect<readonly { id: string; label: string }[], ProviderFailure>) | undefined;
	readonly renew?: (() => Effect.Effect<string | null, ProviderFailure>) | undefined;
	readonly webhook?: ((request: Request) => Effect.Effect<Response, ProviderFailure>) | undefined;
};
/** Operator text a built-in provider writes, in every locale the shell ships: `zh` is required, never a bare string. */
export type ProviderText = { readonly en: string; readonly zh: string };
/** `T` with each `LocalText` it holds (setup labels, hints, steps, names) as `ProviderText`. */
type Translated<T> = [T] extends [LocalText]
	? [LocalText] extends [T]
		? ProviderText
		: T
	: T extends PromiseLike<unknown>
		? T
		: T extends (...args: infer A) => infer R
			? (...args: A) => Translated<R>
			: T extends readonly (infer E)[]
				? readonly Translated<E>[]
				: T extends object
					? { readonly [K in keyof T]: Translated<T[K]> }
					: T;
/** A provider written as Effects: `open` acquires the link's resources in the scope `close` ends. */
export type ProviderDef = Translated<Omit<Provider, 'open' | 'describe'>> & {
	/** Labels the workspace's own definition authored pass through untranslated. */
	readonly describe?: NonNullable<Provider['describe']>;
	readonly _tag: 'ProviderDef';
	readonly open: (
		ctx: DriverOpen
	) => Effect.Effect<LinkDef, ProviderFailure, Scope.Scope | ProviderRuntime | FirstSyncs>;
};

/** A failure as the engine reads a rejection: a refusal as its `SendRefused`, anything else as itself. */
const across = <A, R>(effect: Effect.Effect<A, ProviderFailure, R>) =>
	Effect.mapError(effect, (e) =>
		e._tag === 'ProviderRefused' ? new SendRefused(e.message, e.code, e.permanent) : e
	);
/**
 * A send's failure. A limit (429) and a sign-in turned away prove that the provider took nothing of the message, so each
 * refuses it for now and the engine sends it again; what else is `ProviderUnavailable` may have been taken.
 */
const notTaken = (e: ProviderFailure): ProviderFailure => {
	if (e._tag === 'ProviderUnavailable' && e.status === 429)
		return new ProviderRefused({ message: e.message, code: '429', permanent: false });
	return e._tag === 'OAuthRefused'
		? new ProviderRefused({ message: e.message, permanent: false })
		: e;
};

function link(def: LinkDef, scope: Scope.Closeable, run: Run): Link {
	const call = <A>(effect: Effect.Effect<A, ProviderFailure>, signal?: AbortSignal) =>
		run(across(effect), { signal });
	const out: Link = {
		close: () => run(Effect.ensuring(def.close ?? Effect.void, Scope.close(scope, Exit.void)))
	};
	const { pair, unpair, test, send, typing, request, read, reconcile, discover, renew, webhook } =
		def;
	if (pair !== undefined) out.pair = (input) => call(pair(input));
	if (unpair !== undefined) out.unpair = () => call(unpair());
	if (test !== undefined) out.test = (input) => call(test(input));
	if (send !== undefined)
		out.send = (message, signal, attachments) =>
			call(Effect.mapError(send(message, attachments), notTaken), signal);
	if (typing !== undefined) out.typing = (to, signal, on) => call(typing(to, on), signal);
	if (request !== undefined) out.request = (op, signal) => call(request(op), signal);
	if (read !== undefined)
		out.read = (sync, partition, cursor, signal) => call(read(sync, partition, cursor), signal);
	if (reconcile !== undefined)
		out.reconcile = (thread, since, signal) => call(reconcile(thread, since), signal);
	if (discover !== undefined) out.discover = () => call(discover());
	if (renew !== undefined) out.renew = () => call(renew());
	if (webhook !== undefined) out.webhook = (r) => call(webhook(r));
	return out;
}

/** `def` as the engine's `Provider`: `open` builds the link in a fresh scope, closed when opening fails or the link closes. */
const promised = (
	{ _tag, open, ...choice }: ProviderDef,
	run: Run,
	firstSyncs: Semaphore.Semaphore
): Provider => ({
	...choice,
	open: (ctx) =>
		run(
			Effect.gen(function* () {
				const scope = yield* Scope.make();
				const callbackRun = yield* FiberSet.makeRuntimePromise<never>().pipe(Scope.provide(scope));
				const def = yield* across(open(ctx)).pipe(
					Effect.provideService(ProviderRuntime, callbackRun),
					Effect.provideService(FirstSyncs, firstSyncs),
					Scope.provide(scope),
					Effect.onError(() => Scope.close(scope, Exit.void))
				);
				return link(def, scope, run);
			}),
			{ signal: ctx.signal }
		)
});

/** The providers a host registers, as the engine calls them; `run` is the host's runner. */
export const to_drivers = (
	defs: readonly ProviderDef[],
	run: Run
): Effect.Effect<readonly Provider[]> =>
	Semaphore.make(2).pipe(Effect.map((firstSyncs) => defs.map((d) => promised(d, run, firstSyncs))));
