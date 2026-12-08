import { Context, Effect, Fiber, FiberSet, Layer, Option, Record, Ref } from 'effect';
import type * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { TenantDb } from '../engine/db/tenant-db.ts';
import { Activation, Outbound, Agents, Runs } from '../engine/services.ts';
import { NOT_IN_PREVIEW, ShellConfig, ShellHandler } from '../shell/host.ts';
import { FuselageError } from './errors.ts';
import { AgentCallTable, AgentTurns, fuselage_routes, RateLimits } from './http.ts';
import { files_routes } from './files.ts';
import { ImagePreviewsLive } from './image-previews.ts';
import { hook_routes, integration_routes } from './integrations.ts';

export type Handler<R = never> = (
	request: HttpServerRequest.HttpServerRequest
) => Effect.Effect<Option.Option<HttpServerResponse.HttpServerResponse>, never, R>;
type RouteRequirements =
	| Effect.Services<ReturnType<typeof fuselage_routes>>
	| Effect.Services<ReturnType<typeof files_routes>>
	| Effect.Services<ReturnType<typeof integration_routes>>
	| Effect.Services<ReturnType<typeof hook_routes>>;
export const ORDER = ['hooks', 'shell', 'integrations', 'files', 'fuselage'] as const;
export class FuselageHost extends Context.Service<
	FuselageHost,
	{
		readonly handle: Handler;
		readonly settled: Effect.Effect<void>;
	}
>()('fuselage/FuselageHost') {}

/** Norbius belongs to the live workspace: in a preview environment (`ShellConfig.live`) every agent callable refuses. */
const AgentCalls = Layer.effect(
	AgentCallTable,
	Effect.gen(function* () {
		const table = yield* AgentCallTable;
		if ((yield* ShellConfig).live === undefined) return table;
		const refusal = Effect.fail(FuselageError.make('forbidden', 'admission', NOT_IN_PREVIEW));
		return Record.map(table, (call) => ({ input: call.input, run: () => refusal }));
	})
).pipe(Layer.provide(AgentCallTable.layer));

/** All route state and started turns belong to the activation's scope. */
export const FuselageHostLive = Layer.effect(
	FuselageHost,
	Effect.gen(function* () {
		const shell = yield* ShellHandler;
		const turns = yield* AgentTurns;
		const requests = yield* FiberSet.make();
		const context = yield* Effect.context<RouteRequirements>();
		const open = yield* Ref.make(true);
		yield* Effect.addFinalizer(() => Ref.set(open, false));
		const outbound = yield* Outbound,
			runs = yield* Runs,
			agents = yield* Agents,
			{ overran, scope } = yield* Activation;
		// a cold start makes no trip to the database: this waits for the first thing that needs it
		(yield* TenantDb).owe(
			Effect.andThen(outbound.activate, runs.boot(overran, scope)).pipe(
				Effect.flatMap(agents.gaveUp),
				Effect.catch((error) => (error._tag === 'DbError' ? Effect.fail(error) : Effect.die(error)))
			)
		);
		const handlers: readonly Handler<RouteRequirements>[] = [
			hook_routes,
			shell.handle,
			integration_routes,
			files_routes,
			fuselage_routes
		];
		return {
			handle: (request) =>
				Effect.gen(function* () {
					if (!(yield* Ref.get(open)))
						return Option.some(
							HttpServerResponse.jsonUnsafe(
								{ error: { code: 'interrupted', message: 'The workspace generation is closed.' } },
								{ status: 500 }
							)
						);
					return yield* FiberSet.run(
						requests,
						Effect.gen(function* () {
							for (const handler of handlers) {
								const answer = yield* handler(request).pipe(Effect.provide(context));
								if (Option.isSome(answer)) return answer;
							}
							return Option.none();
						})
					).pipe(Effect.flatMap(Fiber.join));
				}),
			settled: turns.settled
		};
	})
).pipe(
	Layer.provideMerge(
		Layer.mergeAll(
			AgentCalls.pipe(Layer.provideMerge(AgentTurns.layer)),
			RateLimits.layer,
			ImagePreviewsLive
		)
	)
);
