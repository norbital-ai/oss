// fuselage-server serves a built release through the release's own cell: a fixture workspace's kit release checkpoint, its
// Fuselage the oss checkout's built package (`build/cell.js`). The cell passes the host-api conformance kit over this host's
// own adapters (its `vm_cell`, PGlite and keys), serves the shell manifest over the example host file, and a cell
// speaking another HOST_API, above or below this host's, is refused.
import { symlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from '@effect/vitest';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { Context, Effect, FiberSet, FileSystem, Layer, Path, Schedule, Schema, Scope } from 'effect';
import { conformance, HOST_API_VERSION, SUPPORTED_HOST_API_VERSIONS } from '@norbital-ai/host-api';
import {
	artifact_port,
	esm_api,
	keys_port,
	PgliteDb,
	Pristine,
	tenant_db_port,
	vm_cell
} from '@norbital-ai/host-api/node';
import { release } from '../../fuselage-cli/src/test/release.ts';
import { Server, ServerLive } from '../src/server.ts';

const FUSELAGE = fileURLToPath(new URL('../../fuselage', import.meta.url));
const EXAMPLE = fileURLToPath(new URL('../example/norbital.host.ts', import.meta.url));

/** A workspace over the oss checkout's Fuselage with one HTTP integration (the instance the kit administers), built. */
const fixture = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem,
		path = yield* Path.Path;
	const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-server-cell-' });
	const workspace = path.join(dir, 'workspace');
	yield* fs.makeDirectory(path.join(workspace, 'src', 'integration', 'erp'), { recursive: true });
	yield* fs.makeDirectory(path.join(workspace, 'node_modules', '@norbital-ai'), { recursive: true });
	symlinkSync(FUSELAGE, path.join(workspace, 'node_modules', '@norbital-ai', 'fuselage'), 'dir');
	yield* fs.writeFileString(
		path.join(workspace, 'norbital.template.json'),
		JSON.stringify({
			schema_version: 1,
			key: 'norbital-cell-fixture',
			name: 'Cell fixture',
			industry: 'Operations',
			description: 'A workspace served through its cell',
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

/** `cell` (a release's `build/cell.js`) whose `open` answers HOST_API `version`: the same release on another protocol. */
const speaking = (cell: string, version: number) => `${cell}
;(() => {
	const cell = globalThis.__fuselage_cell;
	Object.defineProperty(globalThis, '__fuselage_cell', {
		value: { ...cell, open: (kernel) => {
			const end = cell.open(kernel);
			return { ...end, api: { ...end.api, fields: { ...end.api.fields, version: ${version} } } };
		} },
		configurable: true
	});
})();
`;

describe('a release served through its cell', () => {
	it.live(
		"passes the host-api conformance kit over this host's cell, PGlite databases and keys",
		() =>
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
				const cell = yield* Effect.acquireRelease(
					fs
						.readFileString(path.join(FUSELAGE, 'build', 'cell.js'))
						.pipe(Effect.map((source) => vm_cell(source, () => {}))),
					(cell) => Effect.sync(() => cell.close())
				);
				expect(cell.api.version).toBe(1);
				const mod: unknown = yield* Effect.promise(
					() => import(pathToFileURL(path.join(FUSELAGE, 'build', 'host-api.js')).href)
				);
				const esm = esm_api(
					typeof mod === 'object' && mod !== null && 'HOST_API' in mod ? mod.HOST_API : mod
				);
				expect(esm.version).toBe(2);
				const scope = yield* Scope.Scope;
				const run = yield* FiberSet.makeRuntimePromise<Pristine>();
				for (const api of [cell.api, esm]) {
					for (const check of conformance({
						api,
						release: { id: `kit-v${api.version}`, artifact: artifact_port(bundle, docs) },
						tampered: { id: `kit-tampered-v${api.version}`, artifact: artifact_port(tampered, docs) },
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
							catch: (cause) => new Error(`[v${api.version}] ${check.name}: ${String(cause)}`)
						});
				}
			}).pipe(Effect.scoped, Effect.provide([NodeServices.layer, Pristine.layer]))
	);

	it.live('opens v2 native ESM and v1 cell releases, migrates and answers the shell manifest', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem,
				path = yield* Path.Path;
			const { dir, workspace, built } = yield* fixture;
			yield* hostEnv(dir);
			// v2 native ESM (`build/host-api.js`)
			const v2Server = Context.get(
				yield* Layer.build(
					ServerLive({
						workspace,
						artifact: path.join(built, 'bundle'),
						hostFile: EXAMPLE,
						host: '127.0.0.1',
						port: 0,
						trustProxy: [],
						log: () => {}
					})
				),
				Server
			);
			const v2Response = yield* Effect.promise(() => fetch(`${v2Server.url}/manifest.webmanifest`));
			expect(v2Response.status).toBe(200);
			const v2Manifest = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }))(
				yield* Effect.promise(() => v2Response.json())
			);
			expect(v2Manifest.name).toBe('Cell fixture');

			// v1 cell (`build/cell.js`, no `build/host-api.js`)
			const v1Workspace = path.join(dir, 'v1-workspace'),
				v1Build = path.join(v1Workspace, 'node_modules', '@norbital-ai', 'fuselage', 'build');
			yield* fs.makeDirectory(v1Build, { recursive: true });
			yield* fs.copyFile(path.join(FUSELAGE, 'build', 'cell.js'), path.join(v1Build, 'cell.js'));
			yield* fs.copy(path.join(FUSELAGE, 'build', 'docs'), path.join(v1Build, 'docs'));
			symlinkSync(path.join(FUSELAGE, 'build', 'node'), path.join(v1Build, 'node'), 'dir');
			symlinkSync(path.join(FUSELAGE, 'build', 'engine'), path.join(v1Build, 'engine'), 'dir');
			yield* fs.copyFile(EXAMPLE, path.join(v1Workspace, 'norbital.host.ts'));
			for (const name of [
				'@norbital-ai/fuselage-server',
				'@norbital-ai/host-api',
				'@effect/platform-node',
				'effect',
				'pg',
				'typescript'
			]) {
				const target = path.join(v1Workspace, 'node_modules', name);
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
			yield* hostEnv(v1Workspace);
			const v1Server = Context.get(
				yield* Layer.build(
					ServerLive({
						workspace: v1Workspace,
						artifact: path.join(built, 'bundle'),
						host: '127.0.0.1',
						port: 0,
						trustProxy: [],
						log: () => {}
					})
				),
				Server
			);
			const v1Response = yield* Effect.promise(() => fetch(`${v1Server.url}/manifest.webmanifest`));
			expect(v1Response.status).toBe(200);
			const v1Manifest = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }))(
				yield* Effect.promise(() => v1Response.json())
			);
			expect(v1Manifest.name).toBe('Cell fixture');
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
	);

	it.live('refuses a release whose cell or ESM host-api speaks an unsupported HOST_API version', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem,
				path = yield* Path.Path;
			const { dir, built } = yield* fixture;
			const cell = yield* fs.readFileString(path.join(FUSELAGE, 'build', 'cell.js'));
			const supported = SUPPORTED_HOST_API_VERSIONS.join(', ');
			const linkServerDeps = (workspace: string) =>
				Effect.gen(function* () {
					yield* fs.copyFile(EXAMPLE, path.join(workspace, 'norbital.host.ts'));
					for (const name of [
						'@norbital-ai/fuselage-server',
						'@norbital-ai/host-api',
						'@effect/platform-node',
						'effect',
						'pg'
					]) {
						const target = path.join(workspace, 'node_modules', name);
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
				});

			for (const version of [0, HOST_API_VERSION + 1]) {
				// v1 cell speaking unsupported version
				const cellWorkspace = path.join(dir, `cell-speaks-${version}`),
					cellBuild = path.join(cellWorkspace, 'node_modules', '@norbital-ai', 'fuselage', 'build');
				yield* fs.makeDirectory(cellBuild, { recursive: true });
				yield* fs.writeFileString(path.join(cellBuild, 'cell.js'), speaking(cell, version));
				yield* linkServerDeps(cellWorkspace);
				yield* hostEnv(cellWorkspace);
				const cellRefusal = yield* Effect.flip(
					Layer.build(
						ServerLive({
							workspace: cellWorkspace,
							artifact: path.join(built, 'bundle'),
							host: '127.0.0.1',
							port: 0,
							trustProxy: [],
							log: () => {}
						})
					)
				);
				expect(cellRefusal).toMatchObject({
					_tag: 'ServerError',
					code: 'invalid_spec',
					message: `The release speaks HOST_API ${version}; this server serves HOST_API ${supported}`
				});

				// v2 native ESM speaking unsupported version
				const esmWorkspace = path.join(dir, `esm-speaks-${version}`),
					esmPkg = path.join(esmWorkspace, 'node_modules', '@norbital-ai', 'fuselage'),
					esmBuild = path.join(esmPkg, 'build');
				yield* fs.makeDirectory(esmBuild, { recursive: true });
				yield* fs.writeFileString(path.join(esmPkg, 'package.json'), JSON.stringify({ type: 'module' }));
				yield* fs.writeFileString(
					path.join(esmBuild, 'host-api.js'),
					`export const HOST_API = { version: ${version} };\n`
				);
				yield* linkServerDeps(esmWorkspace);
				yield* hostEnv(esmWorkspace);
				const esmRefusal = yield* Effect.flip(
					Layer.build(
						ServerLive({
							workspace: esmWorkspace,
							artifact: path.join(built, 'bundle'),
							host: '127.0.0.1',
							port: 0,
							trustProxy: [],
							log: () => {}
						})
					)
				);
				expect(esmRefusal).toMatchObject({
					_tag: 'ServerError',
					code: 'invalid_spec',
					message: `The release speaks HOST_API ${version}; this server serves HOST_API ${supported}`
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
			yield* fs.makeDirectory(path.join(workspace, 'src', 'data', 'model', 'ping'), { recursive: true });
			yield* fs.makeDirectory(path.join(workspace, 'src', 'data', 'model', 'fired'), { recursive: true });
			yield* fs.makeDirectory(path.join(workspace, 'src', 'access_control', 'policy'), { recursive: true });
			yield* fs.makeDirectory(path.join(workspace, 'src', 'automation'), { recursive: true });
			yield* fs.makeDirectory(path.join(workspace, 'seed', 'public'), { recursive: true });
			yield* fs.makeDirectory(path.join(workspace, 'node_modules', '@norbital-ai'), { recursive: true });
			symlinkSync(FUSELAGE, path.join(workspace, 'node_modules', '@norbital-ai', 'fuselage'), 'dir');
			yield* fs.writeFileString(
				path.join(workspace, 'seed', 'public', 'ping.json'),
				JSON.stringify([{ id: '00000000-0000-4000-8000-000000000001', title: 'Scheduled', due_at: '2099-01-01T00:00:00.000Z' }])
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
						"log: (line) => console.log(`[host] ${line}`)",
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
					const [armed] = yield* db.read([{ text: `SELECT count(*)::int AS n FROM "fus_timer"`, params: [] }]);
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
					yield* fs
						.exists(settledFlag)
						.pipe(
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
