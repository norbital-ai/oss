// Bun preloader for test commands, including Vitest forks. A caught transport error still fails the owning run.
// No Vitest import here: the runner, config loader and background SDKs can connect before a suite is collected.
import { createHash } from 'node:crypto';
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const installed = Symbol.for('norbital.test.offline');
if (!process[installed]) {
	process[installed] = true;
	// Preserve native AbortController/AbortSignal on `process` before happy-dom replaces `globalThis`.
	process[Symbol.for('norbital.test.nativeAbort')] ??= {
		AbortController: globalThis.AbortController,
		AbortSignal: globalThis.AbortSignal
	};
	install();
}

function install() {
	const parent = process.env.NORBITAL_TEST_RUN;
	const run = parent ?? mkdtempSync(join(tmpdir(), 'norbital-test-'));
	const reached = process.env.REALM_TEST_REACHED ?? join(run, 'attempts');
	if (!parent) {
		process.env.NORBITAL_TEST_RUN = run;
		// the type service of this run, which ends when the run's folder is gone
		process.env.NORBITAL_TYPES = run;
		process.once('exit', () => {
			if (existsSync(reached)) {
				if (!process.env.REALM_TEST_REACHED) process.stderr.write(readFileSync(reached));
				process.exitCode = 1;
			}
			rmSync(run, { recursive: true, force: true });
		});
	}

	// Ports belong to the run only between listening and close. Unix sockets use their full path, or lie in the run's folder.
	const marker = (name) => join(run, createHash('sha256').update(String(name)).digest('hex'));
	const listen = Server.prototype.listen;
	Server.prototype.listen = function (...args) {
		this.prependOnceListener('listening', () => {
			const bound = this.address();
			if (bound === null) return;
			const path = marker(typeof bound === 'string' ? bound : bound.port);
			writeFileSync(path, '');
			this.once('close', () => rmSync(path, { force: true }));
		});
		return listen.apply(this, args);
	};
	if (typeof globalThis.Bun?.serve === 'function') {
		const bunServe = globalThis.Bun.serve.bind(globalThis.Bun);
		globalThis.Bun.serve = function (options, ...rest) {
			const srv = bunServe(options, ...rest);
			const key = typeof options?.unix === 'string' ? options.unix : srv.port;
			if (key !== undefined && key !== null) {
				const path = marker(key);
				writeFileSync(path, '');
				const origStop = srv.stop.bind(srv);
				srv.stop = (...stopArgs) => {
					rmSync(path, { force: true });
					return origStop(...stopArgs);
				};
			}
			return srv;
		};
	}

	const loopback = /^(?:localhost|127(?:\.\d+){3}|::1|::ffff:127(?:\.\d+){3}|0\.0\.0\.0|::)$/i;
	const connect = Socket.prototype.connect;
	Socket.prototype.connect = function (...args) {
		const [target, hostOrCallback] = Array.isArray(args[0]) ? args[0] : args;
		const options = typeof target === 'object' && target !== null ? target : undefined;
		// Bun's `node:child_process` wraps inherited stdio / IPC pipe FDs with `new Socket({ fd })`; an existing OS FD cannot dial out.
		if (typeof options?.fd === 'number') return connect.apply(this, args);
		const path =
			options?.path ??
			(typeof target === 'string' && !Number.isFinite(Number(target)) ? target : undefined);
		const host =
			options?.host ?? (typeof hostOrCallback === 'string' ? hostOrCallback : 'localhost');
		const port = options?.port ?? target;
		const owned = path?.startsWith(`${run}/`) || existsSync(marker(path ?? port));
		const refuse = () => {
			const worker = globalThis.__vitest_worker__;
			const test =
				[worker?.filepath, worker?.current?.name].filter(Boolean).join(' › ') ||
				process.argv[1] ||
				process.title;
			const error = Object.assign(
				new Error(`A test tried to reach ${path ?? `${host}:${port}`} (${test})`),
				{ code: 'ECONNREFUSED' }
			);
			appendFileSync(reached, `${error.stack}\n\n`);
			return error;
		};
		if (owned && path !== undefined) return connect.apply(this, args);
		// A fake DNS answer must also resolve to loopback. Never send a real lookup for a fixture name.
		if (owned && typeof options?.lookup === 'function') {
			const lookup = options.lookup;
			options.lookup = (name, settings, answer) =>
				lookup(name, settings, (error, result, family) => {
					const addresses = Array.isArray(result) ? result.map((entry) => entry.address) : [result];
					if (error || addresses.every((address) => loopback.test(address)))
						answer(error, result, family);
					else answer(refuse());
				});
			return connect.apply(this, args);
		}
		if (owned && loopback.test(host)) return connect.apply(this, args);
		const error = refuse();
		process.nextTick(() => this.destroy(error));
		return this;
	};
}
