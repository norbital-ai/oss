// `fuselage dev --host`'s in-process host: one release served over a host file's facilities through this
// release's own HOST_API: integration links, activation, deadline wakes and the cron clock. fuselage-server makes the same
// calls on the release a workspace pins.
import { Deferred, Effect, FiberSet, Option, Result, Schema } from 'effect';
import {
	type ActiveWorkspace,
	type Facilities,
	type GuestIsolatesPort,
	HostApiFailure,
	is_off,
	off,
	type Release,
	scope_deadlines,
	type Serving,
	type TypingPort,
	type WorkspaceLinks
} from '@norbital-ai/host-api';
import { FuselageError, CODES, PHASES } from '../protocol/errors.ts';
import { HOST_API } from '../protocol/host-api.ts';
import { cron_clock, images_port, local_bundler, public_fetch } from '@norbital-ai/host-api/node';

const isCode = Schema.is(Schema.Literals(CODES)),
	isPhase = Schema.is(Schema.Literals(PHASES));
/** A HOST_API rejection (an encoded `HostApiFailure`) as the FuselageError it names. */
const refused = (cause: unknown): FuselageError =>
	Option.match(Schema.decodeUnknownOption(HostApiFailure)(cause), {
		onNone: () => FuselageError.make('internal', 'facility', String(cause), cause),
		onSome: (failure) =>
			failure._tag === 'HostFailure' && isCode(failure.code) && isPhase(failure.phase)
				? FuselageError.make(failure.code, failure.phase, failure.message)
				: FuselageError.make('internal', 'facility', failure.message)
	});
/** One HOST_API call, its rejection decoded. */
export const call = <A>(work: (signal: AbortSignal) => Promise<A>) =>
	Effect.tryPromise({ try: work, catch: refused });

export type ServeOptions = {
	/** The deadlines scope and the log key. */
	readonly scope: string;
	readonly release: Release;
	readonly public_url: string;
	readonly facilities: Facilities;
	readonly serving: Serving;
	/** The host's guest runner (`node_guests` from `@norbital-ai/host-api/node` for `fuselage dev`). */
	readonly guests: GuestIsolatesPort;
	/** The shell's workspace name and handle. */
	readonly workspace: { readonly name: string; readonly handle: string };
	/** Runs guest work under the host's compute envelope: link ingress, deadline wakes and cron fires. */
	readonly admit: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E | FuselageError>;
	/** What checks the scripts of its Norbius: a release is not served without it. */
	readonly typing: TypingPort;
	readonly log: (line: string) => void;
};
export type Generation = { readonly workspace: ActiveWorkspace; readonly links: WorkspaceLinks };

/** One release served until the scope closes: its links, the activation, deadline wakes and crons. */
export const serve_release = Effect.fn('fuselage.serve_release')(function* (options: ServeOptions) {
	const { facilities, serving, release, public_url } = options;
	const generation = yield* Deferred.make<ActiveWorkspace>();
	const runtime = yield* FiberSet.makeRuntimePromise<never>();
	const run = <A, E>(effect: Effect.Effect<A, E>) =>
		runtime(Effect.result(effect)).then(Result.getOrThrow);
	const links = yield* Effect.acquireRelease(
		call((signal) =>
			HOST_API.links(
				{
					release,
					database: facilities.storage.database,
					keys: facilities.keys,
					public_url,
					providers: serving.providers ?? [],
					...(serving.oauth === undefined ? {} : { oauth: serving.oauth }),
					enter: (work) => run(Deferred.await(generation)).then(work),
					admit: (work) =>
						run(
							Deferred.await(generation).pipe(
								Effect.flatMap((workspace) => options.admit(Effect.promise(() => work(workspace))))
							)
						),
					fetch: is_off(facilities.ports.outbound)
						? Object.assign(
								(): Promise<Response> =>
									Promise.reject(
										FuselageError.make(
											'unavailable',
											'facility',
											'This host serves no outbound network.'
										)
									),
								{ preconnect: () => {} }
							)
						: public_fetch((effect, opts) => Effect.runPromise(effect, opts), {
								max_bytes: 32 * 1024 * 1024 + 64
							}),
					tcp: is_off(facilities.ports.outbound)
						? {
								connect: () =>
									Promise.reject(
										FuselageError.make(
											'unavailable',
											'facility',
											'This host serves no outbound network.'
										)
									)
							}
						: facilities.ports.outbound.tcp,
					log: options.log
				},
				{ signal }
			)
		),
		(links) =>
			Effect.tryPromise(() => links.close()).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
	);
	const deadlines = yield* scope_deadlines({
		wake: () =>
			Effect.gen(function* () {
				const current = yield* Deferred.await(generation);
				yield* options.admit(call((signal) => current.wake({ signal })));
			}),
		// The active wake owns compute admission; a pulse only transfers a due notification to it.
		pulse: () =>
			Deferred.await(generation).pipe(
				Effect.flatMap((current) => call((signal) => current.pulse({ signal })))
			)
	});
	const bundler = yield* local_bundler();
	const workspace = yield* Effect.acquireRelease(
		call((signal) =>
			HOST_API.activate(
				{
					facilities,
					scope: options.scope,
					// the host file's one database, which nothing here forks or restores
					epoch: '',
					release,
					public_url,
					guests: options.guests,
					deadlines: {
						announce: (scope, at) => run(deadlines.announce(scope, at)),
						settle: (scope, at) => run(deadlines.settle(scope, at)),
						teardown: (scope) => run(deadlines.teardown(scope))
					},
					images: images_port,
					bundler,
					typing: options.typing,
					convert: serving.convert ?? off,
					render: serving.render ?? off,
					geocoder: serving.geocoder ?? off,
					web: serving.web ?? off,
					browser: serving.browser ?? off,
					links: links.port,
					shell: { workspace: () => options.workspace, ...serving.shell },
					agent: serving.host_tools === undefined ? {} : { host_tools: serving.host_tools }
				},
				{ signal }
			)
		),
		(workspace) =>
			Effect.tryPromise(() => workspace.close()).pipe(
				Effect.tapCause(Effect.logWarning),
				Effect.ignore
			)
	);
	yield* Deferred.succeed(generation, workspace);
	yield* call((signal) => links.resume({ signal }));
	// Kick one startup wake so lazy `runs.boot` runs overdue `fus_timer`/`sys_run` rows and arms `scope_deadlines`.
	yield* Effect.forkScoped(
		options
			.admit(call((signal) => workspace.wake({ signal })))
			.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
	);
	const crons = yield* call(() => workspace.crons());
	yield* cron_clock({
		crons: Effect.succeed(crons),
		fire: (id, slot) => options.admit(call((signal) => workspace.fire(id, slot, { signal })))
	});
	const served: Generation = { workspace, links };
	return served;
});
