/// <reference types="node" />
// The type service's process: `serve.js --socket=<path> --store=<folder> [--memory=<MiB>] [--idle=<minutes>]`. Whoever
// reaches its socket shares it. It reads the store and its own program, and needs no network. It ends when it is idle that
// long, when its socket is gone, and when the folder it was started from is gone.
import {
	existsSync,
	linkSync,
	mkdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as BunRuntime from '@effect/platform-bun/BunRuntime';
import * as BunSocketServer from '@effect/platform-bun/BunSocketServer';
import { Deferred, Effect, Exit, Layer, Schedule } from 'effect';
import { RpcServer } from 'effect/rpc';
import { answers, compilerProgram, mapperProgram, SHIMS } from './process.ts';
import { Questions, wire } from './questions.ts';
import { goesOn } from './serve.kernel.ts';
import { makeService } from './service.ts';

const { socket, store, memory, idle } = parseArgs({
	options: {
		socket: { type: 'string' },
		store: { type: 'string' },
		memory: { type: 'string' },
		idle: { type: 'string' }
	}
}).values;
if (socket === undefined || store === undefined)
	throw new Error(
		'usage: serve --socket=<path> --store=<folder> [--memory=<MiB>] [--idle=<minutes>]'
	);
const idleMs = idle === undefined ? Infinity : Number(idle) * 60_000;
/** Its own name for its socket, which is taken away with it: the known one may by then be another's. */
const own = join(dirname(socket), String(process.pid));
if (Buffer.byteLength(socket) > 100 || Buffer.byteLength(own) > 100)
	throw new Error(
		`${socket} is too long for a socket's name: set NORBITAL_TYPES to a shorter folder.`
	);
const fileAt = (path: string) => statSync(path, { throwIfNoEntry: false })?.ino;
/**
 * What this process starts and reads after it began, found now while it is all there: its own program, its declarations
 * for components, the compiler and the reader of components. Whoever asked first started it from their own folder, and a
 * check of a copied workspace takes that folder away as it ends.
 */
const needed = [
	fileURLToPath(import.meta.url),
	...SHIMS,
	compilerProgram(),
	mapperProgram()
].flatMap((path) => (path === undefined ? [] : [path]));
const rooted = () => needed.every((path) => existsSync(path));
/** Whether the known name is ours now. Of several started at once one has it, and the others end. */
const taken = Effect.gen(function* () {
	const linked = yield* Effect.exit(Effect.try(() => linkSync(own, socket)));
	if (Exit.isSuccess(linked)) return true;
	if (yield* answers(socket)) return false;
	// one that was killed left it
	yield* Effect.sync(() => renameSync(own, socket));
	return true;
});

Effect.gen(function* () {
	mkdirSync(store, { recursive: true });
	const { idleMs: idleFor, ...questions } = yield* makeService({
		// the compiler finds nothing in a folder that is named through a link
		store: realpathSync(store),
		...(memory === undefined ? {} : { memoryMiB: Number(memory) })
	});
	const left = yield* Deferred.make<void>();
	/**
	 * A question that finds this process without its folder is left unanswered: the process ends, which the asker takes
	 * for a service that is away, and starts one from their own.
	 */
	const whileRooted =
		<I, A, E>(ask: (input: I) => Effect.Effect<A, E>) =>
		(input: I) =>
			Effect.suspend(() =>
				// a question is no idleness, and whoever sent it reached this process
				goesOn({ ours: true, rooted: rooted(), idleMs: 0, idleLimitMs: idleMs })
					? ask(input)
					: Effect.andThen(Deferred.succeed(left, undefined), Effect.never)
			);
	rmSync(own, { force: true });
	yield* RpcServer.layer(Questions, { disableFatalDefects: true }).pipe(
		Layer.provide(
			Questions.toLayer({
				open: whileRooted(questions.open),
				hover: whileRooted(questions.hover),
				definition: whileRooted(questions.definition),
				references: whileRooted(questions.references),
				completions: whileRooted(questions.completions),
				signature: whileRooted(questions.signature),
				outline: whileRooted(questions.outline),
				type: whileRooted(questions.type),
				diagnose: whileRooted(questions.diagnose),
				errors: whileRooted(questions.errors),
				check: whileRooted(questions.check),
				describe: whileRooted(questions.describe)
			})
		),
		Layer.provide(RpcServer.layerProtocolSocketServer),
		Layer.provide(BunSocketServer.layer({ path: own })),
		Layer.provide(wire),
		Layer.build
	);
	const mine = fileAt(own);
	if (!(yield* taken)) return;
	yield* Effect.addFinalizer(() =>
		Effect.sync(() => {
			if (fileAt(socket) === mine) rmSync(socket, { force: true });
		})
	);
	yield* Effect.sync(() =>
		goesOn({
			ours: fileAt(socket) === mine,
			rooted: rooted(),
			idleMs: idleFor(),
			idleLimitMs: idleMs
		})
	).pipe(
		Effect.repeat({ while: (on) => on, schedule: Schedule.spaced('5 seconds') }),
		Effect.raceFirst(Deferred.await(left))
	);
}).pipe(Effect.scoped, BunRuntime.runMain);
