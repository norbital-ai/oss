import { expect, it } from '@effect/vitest';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { Effect, Stream } from 'effect';
import { ChildProcess } from 'effect/process';

// The nested process owns its own attempt log. Replace the transport before installing
// the guard so a regression cannot connect to anything, even while testing the failure path.
const probe = (attempt: string) =>
	Effect.scoped(
		Effect.gen(function* () {
			const program = `
		import { Server, Socket } from 'node:net';
		import { once } from 'node:events';
		let reached = 0;
		Socket.prototype.connect = function() {
			reached++;
			process.nextTick(() => this.emit('connect'));
			return this;
		};
		await import(${JSON.stringify(new URL('../test-offline.mjs', import.meta.url).href)});
		const server = new Server();
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const port = server.address().port;
		const tryConnect = async (host) => {
			const socket = new Socket();
			try {
				const connected = once(socket, 'connect');
				socket.connect(port, host);
				await connected;
			} catch (error) {
				if (error.code !== 'ECONNREFUSED') throw error;
			} finally {
				socket.destroy();
			}
		};
		await tryConnect('127.0.0.1');
		${attempt}
		if (server.listening) server.close();
		console.log(reached);
	`;
			const child = yield* ChildProcess.make(
				process.execPath,
				['--input-type=module', '-e', program],
				{
					extendEnv: false,
					env: {}
				}
			);
			const [out, err, status] = yield* Effect.all(
				[
					Stream.mkString(Stream.decodeText(child.stdout)),
					Stream.mkString(Stream.decodeText(child.stderr)),
					child.exitCode
				],
				{ concurrency: 3 }
			);
			return { out: out.trim(), err, status };
		})
	);

it.live(
	'a caught attempt still fails the run and only an active owned listener reaches transport',
	() =>
		Effect.gen(function* () {
			expect(yield* probe('')).toEqual({ out: '1', err: '', status: 0 });
			for (const attempt of [
				"await tryConnect('external.invalid');",
				"server.close(); await once(server, 'close'); await tryConnect('127.0.0.1');"
			]) {
				const refused = yield* probe(attempt);
				expect(refused.err).toContain('A test tried to reach');
				expect(refused.status).toBe(1);
				expect(refused.out).toBe('1');
			}
		}).pipe(Effect.provide(NodeServices.layer))
);
