/// <reference types="node" />
// The type service's process: `serve.js --socket=<path> --store=<folder> [--memory=<MiB>] [--idle=<minutes>]`. Whoever
// reaches its socket shares it. It reads the store and its own program, and needs no network. It ends when it is idle that
// long, and when its socket is gone.
import { linkSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import * as NodeRuntime from '@effect/platform-node/NodeRuntime';
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer';
import { Effect, Exit, Layer, Schedule } from 'effect';
import { RpcSerialization, RpcServer } from 'effect/rpc';
import { answers } from './process.ts';
import { Questions } from './questions.ts';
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
	throw new Error('usage: serve --socket=<path> --store=<folder> [--memory=<MiB>] [--idle=<minutes>]');
const idleMs = idle === undefined ? Infinity : Number(idle) * 60_000;
/** Its own name for its socket, which is taken away with it: the known one may by then be another's. */
const own = join(dirname(socket), String(process.pid));
if (Buffer.byteLength(socket) > 100 || Buffer.byteLength(own) > 100)
	throw new Error(`${socket} is too long for a socket's name: set NORBITAL_TYPES to a shorter folder.`);
const fileAt = (path: string) => statSync(path, { throwIfNoEntry: false })?.ino;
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
	const { compiler: _, idleMs: idleFor, ...questions } = yield* makeService({
		// the compiler finds nothing in a folder that is named through a link
		store: realpathSync(store),
		...(memory === undefined ? {} : { memoryMiB: Number(memory) })
	});
	rmSync(own, { force: true });
	yield* RpcServer.layer(Questions, { disableFatalDefects: true }).pipe(
		Layer.provide(Questions.toLayer(questions)),
		Layer.provide(RpcServer.layerProtocolSocketServer),
		Layer.provide(NodeSocketServer.layer({ path: own })),
		Layer.provide(RpcSerialization.layerNdjson),
		Layer.build
	);
	const mine = fileAt(own);
	if (!(yield* taken)) return;
	yield* Effect.addFinalizer(() =>
		Effect.sync(() => {
			if (fileAt(socket) === mine) rmSync(socket, { force: true });
		})
	);
	yield* Effect.sync(() => fileAt(socket) !== mine || idleFor() > idleMs).pipe(
		Effect.repeat({ until: (over) => over, schedule: Schedule.spaced('5 seconds') })
	);
}).pipe(Effect.scoped, NodeRuntime.runMain);
