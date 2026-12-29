/// <reference types="node" />
// The type service as whoever asks it has it. On a server it listens at a known socket. Anywhere else the first question
// starts it for this machine's user, who then has one for everything, and it ends when nobody has asked for a while.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { openSync, closeSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as BunSocket from '@effect/platform-bun/BunSocket';
import { Cause, Data, Effect, Layer, Predicate, Schedule, Scope } from 'effect';
import { RpcClient, type RpcClientError } from 'effect/rpc';
import type { ScriptCheckInput, TypeDescribeInput } from '../../typing.ts';
import { localStore } from './folder.ts';
import { answers, typingFailed, TypingError } from './process.ts';
import {
	Questions,
	type Base,
	type LangPosition,
	type ScriptWorkspace,
	wire
} from './questions.ts';

/** A workspace's files as someone has them. */
export type Source = {
	/** The workspace: questions of one wait in one line, and it pays for them. */
	readonly id: string;
	/** A name for the files and packages `read` gives, never another's. */
	readonly base: string;
	/** Read where the service does not hold them open. */
	readonly read: Effect.Effect<Base, TypingError>;
	/** What differs from them, `null` for a file that is gone. */
	readonly changed: ReadonlyMap<string, string | null>;
};

const IDLE_MINUTES = 10;
const program = () => fileURLToPath(import.meta.resolve('@norbital-ai/host-api/node/typing/serve'));
/** This user's service, of this store, this version of its program and the compiler it pins: another has its own. */
const localFolder = () => {
	const hash = createHash('sha256').update(process.version).update(localStore()),
		from = dirname(program()),
		own = readdirSync(from).filter((name) => name.endsWith('.js'));
	for (const name of [...own.sort(), '../../typing.js', '../../../package.json'])
		hash.update(readFileSync(join(from, name)));
	return join(
		process.env['NORBITAL_TYPES'] ?? tmpdir(),
		// (short: a socket's path may not be over some hundred characters)
		`types-${userInfo().uid}-${hash.digest('hex').slice(0, 12)}`
	);
};
/** The local service, started where it does not answer. */
const started = (folder: string) => {
	const socket = join(folder, 'socket'),
		log = join(folder, 'log');
	return Effect.gen(function* () {
		if (yield* answers(socket)) return;
		yield* Effect.try({
			try: () => {
				mkdirSync(folder, { recursive: true, mode: 0o700 });
				const out = openSync(log, 'w');
				// whoever starts it does not own it: it outlives them, and takes none of their settings
				const { NODE_OPTIONS: _, ...env } = process.env;
				spawn(
					process.execPath,
					[
						program(),
						`--socket=${socket}`,
						`--store=${localStore()}`,
						`--idle=${IDLE_MINUTES}`,
						...(process.env['TYPES_MB'] === undefined
							? []
							: [`--memory=${process.env['TYPES_MB']}`])
					],
					{ detached: true, stdio: ['ignore', out, out], env }
				).unref();
				closeSync(out);
			},
			catch: typingFailed
		});
		yield* answers(socket).pipe(
			Effect.repeat({ until: (there) => there, schedule: Schedule.spaced('20 millis') }),
			Effect.timeoutOrElse({
				duration: '20 seconds',
				orElse: () =>
					Effect.fail(
						typingFailed(
							`the type service did not start: ${readFileSync(log, 'utf8').slice(-2000)}`
						)
					)
			})
		);
	});
};

/**
 * How long a question waits for a service that is away, as in a deploy, which starts it afresh. A question that ends the
 * compiler ends a child of the service, never the service: asking again repeats no harm.
 */
const AWAY = Schedule.spaced('250 millis').pipe(Schedule.upTo({ duration: '30 seconds' }));
/** The service gives up what it holds when it holds too much, and a long check may outlast that several times. */
const OPENINGS = 50;
/** The service went while it was asked, or before. */
class Away extends Data.TaggedError('Away')<{ readonly message: string }> {}

/** What may be asked. A client of `socket`, or of this machine's own service, which it starts when it is first asked. */
export const typesClient = Effect.fn('hostApi.types.client')(function* ({
	socket,
	onCpu
}: {
	readonly socket?: string;
	/** Told what a workspace's questions cost. */
	readonly onCpu?: (id: string, cpuMs: number) => void;
} = {}) {
	const scope = yield* Effect.scope,
		folder = socket === undefined ? localFolder() : undefined,
		present = folder === undefined ? Effect.void : started(folder);
	const [service, forget] = yield* Effect.gen(function* () {
		yield* present;
		const context = yield* Layer.build(
			RpcClient.layerProtocolSocket({ retryPolicy: Schedule.spaced('50 millis') }).pipe(
				Layer.provide(BunSocket.layerNet({ path: socket ?? join(folder ?? '', 'socket') })),
				Layer.provide(wire)
			)
		);
		return yield* RpcClient.make(Questions).pipe(Effect.provideContext(context));
	}).pipe(
		Effect.catchTag('SocketError', (error) => Effect.fail(typingFailed(error))),
		Effect.provideService(Scope.Scope, scope),
		Effect.cachedInvalidateWithTTL('Infinity')
	);
	type Client = Effect.Success<typeof service>;

	const asked = <A>(
		id: string,
		question: (
			of: Client
		) => Effect.Effect<
			{ readonly answer: A; readonly cpuMs: number },
			TypingError | RpcClientError.RpcClientError
		>
	): Effect.Effect<A, TypingError> =>
		service.pipe(
			Effect.tapError(() => forget),
			Effect.flatMap(question),
			Effect.catchTag('RpcClientError', ({ message }) => Effect.fail(new Away({ message }))),
			// a service that is told to stop interrupts what it was asked, which is not our asker's end
			Effect.catchCause((cause) =>
				Cause.hasInterruptsOnly(cause)
					? Effect.fail(new Away({ message: 'it was stopped' }))
					: Effect.failCause(cause)
			),
			Effect.tapErrorTag('Away', () => present),
			Effect.retry({ schedule: AWAY, while: Predicate.isTagged('Away') }),
			Effect.catchTag('Away', ({ message }) =>
				Effect.fail(
					new TypingError({
						reason: 'stopped',
						message: `The type service does not answer: ${message}`
					})
				)
			),
			Effect.map(({ answer, cpuMs }) => {
				onCpu?.(id, cpuMs);
				return answer;
			})
		);
	/** Asks of a copy, sending what it is opened from where the service does not hold it. */
	const of = <A>({ id, base, read, changed }: Source, question: Parameters<typeof asked<A>>[1]) => {
		const again = read.pipe(
			Effect.flatMap((files) =>
				asked(id, (service) => service.open({ id, name: base, base: files }))
			)
		);
		return asked(id, question).pipe(
			Effect.tapError(({ reason }) => (reason === 'unopened' ? again : Effect.void)),
			Effect.retry({
				schedule: Schedule.recurs(OPENINGS),
				while: ({ reason }) => reason === 'unopened'
			})
		);
	};
	const copyOf = ({ id, base, changed }: Source) => ({ id, base, changed });
	return {
		hover: (source: Source, at: LangPosition) =>
			of(source, (service) => service.hover({ copy: copyOf(source), at })),
		definition: (source: Source, at: LangPosition) =>
			of(source, (service) => service.definition({ copy: copyOf(source), at })),
		references: (source: Source, at: LangPosition) =>
			of(source, (service) => service.references({ copy: copyOf(source), at })),
		completions: (source: Source, at: LangPosition) =>
			of(source, (service) => service.completions({ copy: copyOf(source), at })),
		signature: (source: Source, at: LangPosition) =>
			of(source, (service) => service.signature({ copy: copyOf(source), at })),
		outline: (source: Source, path: string) =>
			of(source, (service) => service.outline({ copy: copyOf(source), path })),
		type: (source: Source, asks: { readonly imports: string; readonly type: string }) =>
			of(source, (service) => service.type({ copy: copyOf(source), ...asks })),
		diagnose: (source: Source, path: string) =>
			of(source, (service) => service.diagnose({ copy: copyOf(source), path })),
		errors: (source: Source, { every = false }: { readonly every?: boolean } = {}) =>
			of(source, (service) => service.errors({ copy: copyOf(source), every })),
		check: (workspace: ScriptWorkspace, input: ScriptCheckInput) =>
			asked(workspace.id, (service) => service.check({ workspace, input })),
		describe: (workspace: ScriptWorkspace, input: TypeDescribeInput) =>
			asked(workspace.id, (service) => service.describe({ workspace, input }))
	};
});
/** The type service, as `typesClient` answers for it. */
export type Types = Effect.Success<ReturnType<typeof typesClient>>;
