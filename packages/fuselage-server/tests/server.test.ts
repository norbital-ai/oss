// fuselage-server serves a built release through HOST_API: a fixture workspace's kit release checkpoint on the oss
// checkout's own (`build/host-api.js`), and on modules that speak each version a host still serves.
import { existsSync, symlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from '@effect/vitest';
import * as NodeServices from '@effect/platform-node/NodeServices';
import {
	Context,
	Deferred,
	Effect,
	Fiber,
	FiberSet,
	FileSystem,
	Layer,
	Path,
	Schedule,
	Schema,
	Scope
} from 'effect';
import { conformance, HOST_API_VERSION, SUPPORTED_HOST_API_VERSIONS } from '@norbital-ai/host-api';
import {
	artifact_port,
	host_api_v6,
	keys_port,
	PgliteDb,
	Pristine,
	tenant_db_port
} from '@norbital-ai/host-api/node';
import { release } from '../../fuselage-cli/src/test/release.ts';
import { Server, ServerLive } from '../src/server.ts';

const FUSELAGE = fileURLToPath(new URL('../../fuselage', import.meta.url));
const EXAMPLE = fileURLToPath(new URL('../example/norbital.host.ts', import.meta.url));

/** A workspace over the oss checkout's Fuselage with one HTTP integration (the instance the kit administers), built. */
const fixture = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem,
		path = yield* Path.Path;
	const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-server-release-' });
	const workspace = path.join(dir, 'workspace');
	yield* fs.makeDirectory(path.join(workspace, 'src', 'integration', 'erp'), { recursive: true });
	yield* fs.makeDirectory(path.join(workspace, 'node_modules', '@norbital-ai'), {
		recursive: true
	});
	symlinkSync(FUSELAGE, path.join(workspace, 'node_modules', '@norbital-ai', 'fuselage'), 'dir');
	yield* fs.writeFileString(
		path.join(workspace, 'norbital.template.json'),
		JSON.stringify({
			schema_version: 1,
			key: 'norbital-release-fixture',
			name: 'Release fixture',
			industry: 'Operations',
			description: 'A workspace served through its release',
			visibility: 'public',
			counts: { models: 0, apps: 0, automations: 0 },
			tags: []
		})
	);
	yield* fs.writeFileString(
		path.join(workspace, 'src', '+workspace.ts'),
		"import { workspace } from '@norbital-ai/fuselage';\nexport default workspace({ tz: 'UTC', locale: 'en' });\n"
	);
	yield* fs.writeFileString(
		path.join(workspace, 'src', 'integration', 'erp', '+integration.ts'),
		`import { integration } from '@norbital-ai/fuselage';
export default integration('erp', {
	description: 'The ERP.',
	driver: 'http',
	credential: { secret: { kind: 'text' } },
	http: { base_url: 'https://erp.example/api', auth: { header: { name: 'x-api-key', value: 'secret' } } }
});
`
	);
	yield* fs.writeFileString(
		path.join(workspace, 'package.json'),
		JSON.stringify({ private: true, dependencies: { '@norbital-ai/fuselage': 'workspace:*' } })
	);
	return { dir, workspace, built: yield* release(workspace) };
});

/** The example host file's settings for a local host under `dir`, the process env restored when the scope closes. */
const hostEnv = (dir: string) =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const saved = { ...process.env };
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				process.env = saved;
			})
		);
		Object.assign(process.env, {
			FUSELAGE_PUBLIC_URL: 'http://localhost:3100',
			FUSELAGE_PGLITE_DIR: path.join(dir, 'db'),
			FUSELAGE_AUDIT_DIR: path.join(dir, 'audit'),
			FUSELAGE_MASTER_KEY: randomBytes(32).toString('hex'),
			FUSELAGE_FILES_PROVIDER: 'local',
			FUSELAGE_FILES_ENDPOINT: path.join(dir, 'files'),
			FUSELAGE_TRANSACTIONAL_EMAIL: 'log'
		});
	});

/** A workspace under `dir` whose installed Fuselage's host-api module is `source`, with the server's own dependencies. */
const workspaceOn = (dir: string, name: string, source: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem,
			path = yield* Path.Path;
		const workspace = path.join(dir, name),
			fuselage = path.join(workspace, 'node_modules', '@norbital-ai', 'fuselage');
		yield* fs.makeDirectory(path.join(fuselage, 'build'), { recursive: true });
		yield* fs.writeFileString(
			path.join(fuselage, 'package.json'),
			JSON.stringify({ version: '0.0.0', type: 'module' })
		);
		yield* fs.writeFileString(path.join(fuselage, 'build', 'host-api.js'), source);
		symlinkSync(path.join(FUSELAGE, 'build', 'docs'), path.join(fuselage, 'build', 'docs'), 'dir');
		yield* fs.copyFile(EXAMPLE, path.join(workspace, 'norbital.host.ts'));
		for (const dependency of [
			'@norbital-ai/fuselage-server',
			'@norbital-ai/host-api',
			'@effect/platform-node',
			'effect',
			'pg'
		]) {
			const target = path.join(workspace, 'node_modules', dependency);
			yield* fs.makeDirectory(path.dirname(target), { recursive: true });
			symlinkSync(
				fileURLToPath(
					new URL(
						dependency === '@norbital-ai/fuselage-server' ? '../' : `../node_modules/${dependency}`,
						import.meta.url
					)
				),
				target,
				'dir'
			);
		}
		yield* hostEnv(workspace);
		return workspace;
	});
/**
 * This Fuselage's HOST_API as a release before v4 speaks it: it starts only where its host hands its linter back, and
 * sends its branch no `scope`.
 */
const before_v4 = (version: 2 | 3) => `
import { HOST_API as current } from ${JSON.stringify(pathToFileURL(`${FUSELAGE}/build/host-api.js`).href)};
const codeModeLinter = () => ({ ok: true, js: '', warnings: [] });
const expect = (ok, message) => ok ? undefined : Promise.reject({ _tag: 'HostDefect', message });
export const HOST_API = {
	...current,
	version: ${version},
	guest_execution: 'source',
	codeModeLinter,
	activate: (ports, options) =>
		expect(!('typing' in ports), 'a typing port came to pre-v5') ??
		expect(ports.agent.codeModeLinter === codeModeLinter, 'no linter came back') ??
		expect(ports.mcp?._tag === 'Off', 'no MCP port came to pre-v6') ??
		expect((typeof ports.bundler.bundle === 'function') === ${process.platform === 'darwin' ? existsSync('/usr/bin/sandbox-exec') : process.platform === 'linux' && existsSync('/usr/bin/bwrap')}, 'unexpected file-run capability') ??
		current.activate({ ...ports, typing: { _tag: 'Off' } }, options),
	branch: (ports, options) =>
		expect(!('scope' in ports), 'a scope came') ?? current.branch({ ...ports, scope: 'start' }, options)
};
`;
const as_v4 = () => `
import { HOST_API as current } from ${JSON.stringify(pathToFileURL(`${FUSELAGE}/build/host-api.js`).href)};
const expect = (ok, message) => ok ? undefined : Promise.reject({ _tag: 'HostDefect', message });
export const HOST_API = {
	...current,
	version: 4,
	activate: (ports, options) =>
		expect(!('typing' in ports), 'a typing port came to v4') ??
		expect(ports.mcp?._tag === 'Off', 'no MCP port came to v4') ??
		current.activate({ ...ports, typing: { _tag: 'Off' } }, options),
	branch: (ports, options) =>
		expect('scope' in ports, 'no scope came to v4') ?? current.branch(ports, options)
};
`;
const as_v5 = () => `
import { HOST_API as current } from ${JSON.stringify(pathToFileURL(`${FUSELAGE}/build/host-api.js`).href)};
const expect = (ok, message) => ok ? undefined : Promise.reject({ _tag: 'HostDefect', message });
export const HOST_API = {
	...current,
	version: 5,
	activate: (ports, options) =>
		expect('typing' in ports, 'no typing port came to v5') ??
		expect(ports.mcp?._tag === 'Off', 'no MCP port came to v5') ??
		current.activate(ports, options)
};
`;

describe('a release served through its runtime', () => {
	it.live("passes the host-api conformance kit over this host's PGlite databases and keys", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem,
				path = yield* Path.Path;
			const { dir, built } = yield* fixture;
			const bundle = path.join(built, 'bundle'),
				tampered = path.join(dir, 'tampered'),
				docs = path.join(FUSELAGE, 'build', 'docs');
			yield* fs.copy(bundle, tampered);
			yield* fs.writeFileString(path.join(tampered, 'guest.mjs'), '// changed after the build\n', {
				flag: 'a'
			});
			const mod: unknown = yield* Effect.promise(
				() => import(pathToFileURL(path.join(FUSELAGE, 'build', 'host-api.js')).href)
			);
			const api = host_api_v6(
				typeof mod === 'object' && mod !== null && 'HOST_API' in mod ? mod.HOST_API : mod
			);
			const scope = yield* Scope.Scope;
			const run = yield* FiberSet.makeRuntimePromise<Pristine>();
			for (const check of conformance({
				api,
				release: { id: 'kit', artifact: artifact_port(bundle, docs) },
				tampered: { id: 'kit-tampered', artifact: artifact_port(tampered, docs) },
				branches: {
					// the example host's tenant database: a PGlite over host-api's adapter, as the Host API port
					database: () =>
						run(
							PgliteDb.open().pipe(
								Scope.provide(scope),
								Effect.map((client) => {
									const raw = PgliteDb.make(client);
									return { raw, port: tenant_db_port(raw) };
								})
							)
						),
					keys: keys_port(randomBytes(32)),
					instance: { integration: 'erp', configuration: {} }
				}
			}))
				yield* Effect.tryPromise({
					try: check.run,
					catch: (cause) => new Error(`${check.name}: ${String(cause)}`)
				});
		}).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Pristine.layer]))
	);

	it.live(
		'opens a release of every HOST_API it serves, migrates and answers the shell manifest',
		() =>
			Effect.gen(function* () {
				const path = yield* Path.Path;
				const { dir, workspace, built } = yield* fixture;
				const name = (
					workspace: string,
					hostFile = path.join(workspace, 'norbital.host.ts'),
					ready?: Deferred.Deferred<string>
				) =>
					Effect.scoped(
						Effect.gen(function* () {
							const context = yield* Layer.build(
								ServerLive({
									workspace,
									artifact: path.join(built, 'bundle'),
									hostFile,
									host: '127.0.0.1',
									port: 0,
									trustProxy: [],
									log: () => {}
								})
							);
							const { url } = Context.get(context, Server);
							const response = yield* Effect.promise(() => fetch(`${url}/manifest.webmanifest`));
							expect(response.status).toBe(200);
							// who this server is to an MCP server's authorization server: one public document beside the callback
							const client = yield* Effect.promise(() =>
								fetch(`${url}/hooks/oauth/client.json`).then((answer) => answer.json())
							);
							expect(client).toMatchObject({
								client_name: 'Norbital',
								token_endpoint_auth_method: 'none'
							});
							const released = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }))(
								yield* Effect.promise(() => response.json())
							).name;
							if (ready) {
								yield* Deferred.succeed(ready, released);
								return yield* Effect.never;
							}
							return released;
						})
					);
				yield* hostEnv(dir);
				// Interrupt a running server. Reopening the same local store must not wait for an abandoned lock.
				const ready = yield* Deferred.make<string>();
				const serving = yield* name(workspace, EXAMPLE, ready).pipe(Effect.forkScoped);
				expect(yield* Effect.raceFirst(Deferred.await(ready), Fiber.join(serving))).toBe(
					'Release fixture'
				);
				yield* Fiber.interrupt(serving);
				expect(yield* name(workspace, EXAMPLE)).toBe('Release fixture');
				for (const version of [2, 3] as const)
					expect(
						yield* name(yield* workspaceOn(dir, `speaks-${version}`, before_v4(version)))
					).toBe('Release fixture');
				expect(yield* name(yield* workspaceOn(dir, 'speaks-4', as_v4()))).toBe('Release fixture');
				expect(yield* name(yield* workspaceOn(dir, 'speaks-5', as_v5()))).toBe('Release fixture');
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
	);

	it.live('refuses a release that speaks a HOST_API it does not serve', () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const { dir, built } = yield* fixture;
			for (const version of [0, 1, HOST_API_VERSION + 1]) {
				const workspace = yield* workspaceOn(
					dir,
					`speaks-${version}`,
					`export const HOST_API = { version: ${version} };\n`
				);
				expect(
					yield* Effect.flip(
						Layer.build(
							ServerLive({
								workspace,
								artifact: path.join(built, 'bundle'),
								host: '127.0.0.1',
								port: 0,
								trustProxy: [],
								log: () => {}
							})
						)
					)
				).toMatchObject({
					_tag: 'ServerError',
					code: 'invalid_spec',
					message: `The release speaks HOST_API ${version}; this server serves HOST_API ${SUPPORTED_HOST_API_VERSIONS.join(', ')}`
				});
			}
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
	);

	it.live('fires an overdue fus_timer on server startup without receiving any HTTP request', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem,
				path = yield* Path.Path;
			const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-server-timer-' });
			const workspace = path.join(dir, 'workspace');
			yield* fs.makeDirectory(path.join(workspace, 'src', 'data', 'model', 'ping'), {
				recursive: true
			});
			yield* fs.makeDirectory(path.join(workspace, 'src', 'data', 'model', 'fired'), {
				recursive: true
			});
			yield* fs.makeDirectory(path.join(workspace, 'src', 'access_control', 'policy'), {
				recursive: true
			});
			yield* fs.makeDirectory(path.join(workspace, 'src', 'automation'), { recursive: true });
			yield* fs.makeDirectory(path.join(workspace, 'seed', 'public'), { recursive: true });
			yield* fs.makeDirectory(path.join(workspace, 'node_modules', '@norbital-ai'), {
				recursive: true
			});
			symlinkSync(
				FUSELAGE,
				path.join(workspace, 'node_modules', '@norbital-ai', 'fuselage'),
				'dir'
			);
			yield* fs.writeFileString(
				path.join(workspace, 'seed', 'public', 'ping.json'),
				JSON.stringify([
					{
						id: '00000000-0000-4000-8000-000000000001',
						title: 'Scheduled',
						due_at: '2099-01-01T00:00:00.000Z'
					}
				])
			);
			yield* fs.writeFileString(
				path.join(workspace, 'norbital.template.json'),
				JSON.stringify({
					schema_version: 1,
					key: 'norbital-timer-fixture',
					name: 'Timer fixture',
					industry: 'Operations',
					description: 'Startup timer recovery fixture',
					visibility: 'public',
					counts: { models: 2, apps: 0, automations: 1 },
					tags: []
				})
			);
			yield* fs.writeFileString(
				path.join(workspace, 'src', '+workspace.ts'),
				"import { workspace } from '@norbital-ai/fuselage';\nexport default workspace({ tz: 'UTC', locale: 'en' });\n"
			);
			yield* fs.writeFileString(
				path.join(workspace, 'src', 'data', 'model', 'ping', '+model.ts'),
				`import { model } from '@norbital-ai/fuselage';
export default model('ping', {
	description: 'Scheduled ping',
	record_label: 'record.title',
	fields: { title: { kind: 'text' }, due_at: { kind: 'instant' } },
	outputs: { default: { fields: 'all' } },
	create: { fields: ['title', 'due_at'] }
});
`
			);
			yield* fs.writeFileString(
				path.join(workspace, 'src', 'data', 'model', 'fired', '+model.ts'),
				`import { model } from '@norbital-ai/fuselage';
export default model('fired', {
	description: 'Fired log',
	record_label: 'record.note',
	fields: { note: { kind: 'text' } },
	outputs: { default: { fields: 'all' } },
	create: { fields: ['note'] }
});
`
			);
			yield* fs.writeFileString(
				path.join(workspace, 'src', 'access_control', 'policy', '+ops.policy.ts'),
				`import { policy } from '@norbital-ai/fuselage';
export default policy({
	description: 'Ops',
	grants: {
		ping: { outputs: { default: {} }, create: {} },
		fired: { outputs: { default: {} }, create: {} }
	}
});
`
			);
			yield* fs.writeFileString(
				path.join(workspace, 'src', 'automation', '+on_ping.automation.ts'),
				`import { automation } from '@norbital-ai/fuselage';
export default automation({
	description: 'Fires when ping is due',
	policies: ['ops'],
	on: [{ model: 'ping', at: 'due_at' }],
	run: function* (_input, ctx) {
		yield* ctx.act({ 'fired.create': [{ note: 'recovered' }] });
	}
});
`
			);
			yield* fs.writeFileString(
				path.join(workspace, 'package.json'),
				JSON.stringify({ private: true, dependencies: { '@norbital-ai/fuselage': 'workspace:*' } })
			);
			const built = yield* release(workspace);
			yield* hostEnv(dir);
			const dbDir = path.join(dir, 'db');
			// Distinct host-file copies so Boot #1 and Boot #2 get independent module instances (simulating process restart).
			const host1 = path.join(dir, 'host-1.ts');
			const host2 = path.join(dir, 'host-2.ts');
			const settledFlag = path.join(dir, 'settled');
			const hostSource = yield* fs.readFileString(EXAMPLE);
			yield* fs.writeFileString(host1, hostSource);
			yield* fs.writeFileString(
				host2,
				`import { writeFileSync } from 'node:fs';\n` +
					hostSource.replace(
						'log: (line) => console.log(`[host] ${line}`)',
						`log: (line) => { if (line.includes('act.settled')) writeFileSync(${JSON.stringify(settledFlag)}, 'ok'); }`
					)
			);
			for (const name of [
				'@norbital-ai/fuselage-server',
				'@norbital-ai/host-api',
				'@effect/platform-node',
				'effect',
				'pg'
			]) {
				const target = path.join(dir, 'node_modules', name);
				yield* fs.makeDirectory(path.dirname(target), { recursive: true });
				symlinkSync(
					fileURLToPath(
						new URL(
							name === '@norbital-ai/fuselage-server' ? '../' : `../node_modules/${name}`,
							import.meta.url
						)
					),
					target,
					'dir'
				);
			}

			// Boot #1: migrate and seed a future ping (arms a real fus_timer in 2099), then shut down cleanly.
			yield* Effect.scoped(
				Layer.build(
					ServerLive({
						workspace,
						artifact: path.join(built, 'bundle'),
						hostFile: host1,
						host: '127.0.0.1',
						port: 0,
						trustProxy: [],
						seed: 'base',
						log: () => {}
					})
				)
			);

			// Backdate the armed timer while the server is offline (simulating process restart after due_at passed).
			yield* Effect.scoped(
				Effect.gen(function* () {
					const client = yield* PgliteDb.open(dbDir);
					const db = PgliteDb.make(client);
					const [armed] = yield* db.read([
						{ text: `SELECT count(*)::int AS n FROM "fus_timer"`, params: [] }
					]);
					expect(armed?.rows).toEqual([{ n: 1 }]);
					yield* db.write({
						text: `UPDATE "fus_timer" SET "due_at" = '2020-01-01T00:00:00.000Z'::timestamptz, "instant" = '2020-01-01T00:00:00.000Z'::timestamptz`,
						params: []
					});
				})
			);

			// Boot #2: start server and issue ZERO HTTP requests; wait until startup wake commits the fired row.
			yield* Effect.scoped(
				Effect.gen(function* () {
					yield* Layer.build(
						ServerLive({
							workspace,
							artifact: path.join(built, 'bundle'),
							hostFile: host2,
							host: '127.0.0.1',
							port: 0,
							trustProxy: [],
							log: () => {}
						})
					);
					yield* fs.exists(settledFlag).pipe(
						Effect.flatMap((ok) => (ok ? Effect.void : Effect.fail('waiting'))),
						Effect.retry({ schedule: Schedule.spaced('25 millis'), times: 200 })
					);
				})
			);

			// Verify the overdue timer fired and drained.
			yield* Effect.scoped(
				Effect.gen(function* () {
					const client = yield* PgliteDb.open(dbDir);
					const db = PgliteDb.make(client);
					const [firedRows, remainingTimers] = yield* db.read([
						{ text: `SELECT "note" FROM "fired"`, params: [] },
						{ text: `SELECT count(*)::int AS n FROM "fus_timer"`, params: [] }
					]);
					expect(firedRows?.rows).toEqual([{ note: 'recovered' }]);
					expect(remainingTimers?.rows).toEqual([{ n: 0 }]);
				})
			);
		}).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Pristine.layer]))
	);
});
