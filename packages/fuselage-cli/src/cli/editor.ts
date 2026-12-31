/// <reference types="node" />
// What an editor reads a workspace with. TypeScript 7.1 starts this program for the files of `.norbital/tsconfig.json` that
// it cannot read itself (`contentMappers`) and asks it over stdin and stdout, in JSON-RPC. A component goes to the
// reader every check uses. `.norbital/names.fuselage` is the names index, evaluated again whenever a file it may be made
// of is saved; while the models cannot be evaluated, it stays as it last was.
import { spawn } from 'node:child_process';
import { dirname, extname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import * as BunRuntime from '@effect/platform-bun/BunRuntime';
import * as BunServices from '@effect/platform-bun/BunServices';
import * as BunStream from '@effect/platform-bun/BunStream';
import { sha256_hex } from '@norbital-ai/store';
import {
	mapperEnv,
	mapperProgram,
	NO_COMPONENTS,
	SHIMS
} from '@norbital-ai/host-api/node/typing/process';
import {
	Deferred,
	Effect,
	Fiber,
	FileSystem,
	Logger,
	RcMap,
	Schema,
	Semaphore,
	Stream
} from 'effect';
import { names } from '../compiler/check/index.ts';
import { keptAnswers } from '../compiler/check/kept.ts';
import { EDITOR_NAMES } from '../compiler/names.ts';

class ReaderFailed extends Schema.TaggedError<ReaderFailed>()('ReaderFailed', {
	message: Schema.String
}) {}
const failed = (cause: unknown) =>
	new ReaderFailed({ message: cause instanceof Error ? cause.message : String(cause) });

const Id = Schema.Union([Schema.String, Schema.Number]);
const Asked = Schema.fromJsonString(
	Schema.Struct({ id: Id, method: Schema.String, params: Schema.Unknown })
);
const Answered = Schema.fromJsonString(
	Schema.Struct({
		id: Id,
		result: Schema.optionalKey(Schema.Unknown),
		error: Schema.optionalKey(Schema.Struct({ message: Schema.String }))
	})
);
const Project = Schema.Struct({ configFileName: Schema.String, projectHandle: Schema.String });
const File = Schema.Struct({ fileName: Schema.String, projectHandle: Schema.String });

/** The texts a stream carries, each after a head that says how long it is. */
const texts = (from: Readable) =>
	BunStream.fromReadable<Buffer, ReaderFailed>({ evaluate: () => from, onError: failed }).pipe(
		Stream.mapAccum(
			() => Buffer.alloc(0),
			(before, bytes) => {
				let left = Buffer.concat([before, bytes]);
				const whole: string[] = [];
				for (;;) {
					const head = left.indexOf('\r\n\r\n'),
						length = Number(/\d+/.exec(left.toString('latin1', 0, Math.max(head, 0)))?.[0]);
					if (head < 0 || left.length < head + 4 + length) return [left, whole];
					whole.push(left.toString('utf8', head + 4, head + 4 + length));
					left = left.subarray(head + 4 + length);
				}
			}
		)
	);
const text = (message: object) => {
	const body = JSON.stringify({ jsonrpc: '2.0', ...message });
	return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
};

/** The reader of components over one workspace. */
const components = Effect.fnUntraced(function* (root: string) {
	const program = mapperProgram();
	if (program === undefined) return yield* failed(NO_COMPONENTS);
	const child = yield* Effect.acquireRelease(
		Effect.sync(() =>
			spawn(program, ['--content-mapper'], {
				stdio: ['pipe', 'pipe', 'inherit'],
				env: { ...process.env, ...mapperEnv(root, SHIMS) }
			})
		),
		(child) => Effect.sync(() => child.kill())
	);
	const waiting = new Map<string | number, Deferred.Deferred<unknown, ReaderFailed>>();
	const reading = yield* texts(child.stdout).pipe(
		Stream.mapEffect((answer) => Schema.decodeUnknownEffect(Answered)(answer)),
		Stream.runForEach(({ id, result, error }) => {
			const asked = waiting.get(id);
			waiting.delete(id);
			if (asked === undefined) return Effect.void;
			return error === undefined
				? Deferred.succeed(asked, result)
				: Deferred.fail(asked, failed(error.message));
		}),
		Effect.forkScoped
	);
	let last = 0;
	const ask = Effect.fnUntraced(function* (method: string, params: unknown) {
		const answer = yield* Deferred.make<unknown, ReaderFailed>();
		waiting.set(++last, answer);
		child.stdin.write(text({ id: last, method, params }));
		return yield* Effect.raceFirst(
			Deferred.await(answer),
			Effect.andThen(Fiber.await(reading), Effect.fail(failed('The reader of components stopped.')))
		);
	});
	yield* ask('initialize', { positionEncodings: ['utf-8'] });
	return ask;
});

/** The names of one workspace, as they last could be evaluated, and the files they may be made of. */
const index = Effect.fnUntraced(function* (root: string) {
	const fs = yield* FileSystem.FileSystem;
	const { kept } = yield* keptAnswers(root);
	const alone = yield* Semaphore.make(1);
	let last = '';
	const read = Effect.gen(function* () {
		// a file that went away while it was read is asked for again with the next save
		const now = yield* names(root, kept).pipe(
			Effect.tapError(Effect.logWarning),
			Effect.orElseSucceed(() => undefined)
		);
		if (now !== undefined) last = now;
		return {
			// none is refused
			configIdentity: sha256_hex(last),
			// sorted: a directory lists in no fixed order, and the same tree must give the same answer
			watchedFiles: (yield* fs.readDirectory(join(root, 'src'), { recursive: true }))
				.filter((name) => !name.endsWith('.svelte'))
				.map((name) => join(root, 'src', name))
				.toSorted()
		};
	});
	return { read: alone.withPermits(1)(read), text: () => last };
});

/** Answers what is asked over `from` on `to`, until `from` ends. */
export const editor = Effect.fnUntraced(function* (from: Readable, to: Writable) {
	const readers = yield* RcMap.make({ lookup: components, idleTimeToLive: 'Infinity' }),
		indexes = yield* RcMap.make({ lookup: index, idleTimeToLive: 'Infinity' });
	const roots = new Map<string, string>();
	const rootOf = (handle: string) =>
		Effect.fromNullishOr(roots.get(handle)).pipe(
			Effect.mapError(() => failed(`No project ${handle} is open.`))
		);
	const answer = Effect.fnUntraced(function* (method: string, params: unknown) {
		switch (method) {
			case 'initialize':
				return { positionEncoding: 'utf-8', diagnosticSource: 'svelte' };
			case 'openProject': {
				const { configFileName, projectHandle } =
					yield* Schema.decodeUnknownEffect(Project)(params);
				const root = dirname(configFileName);
				roots.set(projectHandle, root);
				return yield* (yield* RcMap.get(indexes, root)).read;
			}
			case 'closeProject':
				return null;
			case 'transform': {
				const { fileName, projectHandle } = yield* Schema.decodeUnknownEffect(File)(params);
				const root = yield* rootOf(projectHandle);
				return extname(fileName) === extname(EDITOR_NAMES)
					? { text: (yield* RcMap.get(indexes, root)).text(), extension: '.ts' }
					: yield* (yield* RcMap.get(readers, root))(method, params);
			}
			default:
				return yield* failed(`${method} is not known here.`);
		}
	}, Effect.scoped);
	yield* texts(from).pipe(
		Stream.mapEffect((asked) => Schema.decodeUnknownEffect(Asked)(asked)),
		Stream.runForEach(({ id, method, params }) =>
			answer(method, params).pipe(
				Effect.match({
					onSuccess: (result) => ({ id, result }),
					onFailure: (error) => ({ id, error: { code: -32_603, message: error.message } })
				}),
				Effect.flatMap((message) => Effect.sync(() => to.write(text(message)))),
				Effect.forkScoped
			)
		)
	);
}, Effect.scoped);

if (import.meta.main)
	editor(process.stdin, process.stdout).pipe(
		// (stdout is the editor's)
		Effect.provide([
			BunServices.layer,
			Logger.layer([Logger.withConsoleError(Logger.formatLogFmt)])
		]),
		BunRuntime.runMain
	);
