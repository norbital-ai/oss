// fuselage-server serves a built release through HOST_API: a fixture workspace's kit release checkpoint on the oss
// checkout's v2 ESM host-api (`build/host-api.js`) plus a synthetic v1 cell fixture for `HOST_PROTOCOLS[1]`.
import { symlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from '@effect/vitest';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { Context, Effect, FiberSet, FileSystem, Layer, Path, Schedule, Schema, Scope } from 'effect';
import {
	CELL_ABI_VERSION,
	conformance,
	HOST_API_VERSION,
	SUPPORTED_HOST_API_VERSIONS
} from '@norbital-ai/host-api';
import {
	artifact_port,
	esm_api_v4,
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

/** Self-contained synthetic v1 cell bundle speaking `CELL_ABI_VERSION` and `HOST_API` `version`. */
const syntheticCell = (version: number, contract: string, manifestName = 'Cell fixture') => `
globalThis.__fuselage_cell = {
	abi: ${CELL_ABI_VERSION},
	open(kernel) {
		let nextId = 1;
		const fns = new Map();
		const exportFn = (fn) => {
			const id = nextId++;
			fns.set(id, fn);
			return { $fn: id };
		};
		const noop = () => undefined;
		const encoder = (text) => {
			const out = new Uint8Array(text.length);
			for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
			return out;
		};
		const manifestBody = encoder(JSON.stringify({ name: ${JSON.stringify(manifestName)} }));
		const branchHandle = {
			schema: { migrate: exportFn(() => ({ steps: [], duration_ms: 0 })) },
			packs: {
				load: exportFn(() => ({ step: exportFn(() => 'loaded') })),
				restore: exportFn(() => ({ step: exportFn(() => 'loaded') })),
				capture: exportFn(() => ({ model: '', rows: [], assets: [], next: null })),
				counts: exportFn(() => ({}))
			},
			identity: { founder: exportFn(() => ({ _tag: 'Founded', user: 'u1' })), capture: exportFn(() => ''), restore: exportFn(noop) },
			integrations: { unpair_sessions: exportFn(noop), status: exportFn(() => ({ state: 'not_found' })), configure: exportFn(() => ({ state: 'not_found' })), restore: exportFn(noop) }
		};
		const linksHandle = {
			port: { send: exportFn(noop), typing: exportFn(noop), request: exportFn(noop), read: exportFn(noop), changed: exportFn(noop) },
			credentials: { open: exportFn(noop), read: exportFn(noop), write: exportFn(noop) },
			resume: exportFn(noop),
			open: exportFn(() => 0),
			close: exportFn(noop),
			hook: exportFn(() => null),
			admin: exportFn(() => null)
		};
		const workspaceHandle = {
			handle: exportFn((req) => {
				const url = req && req.$request && req.$request.url ? String(req.$request.url) : '';
				if (url.endsWith('/manifest.webmanifest')) {
					return {
						$response: {
							status: 200,
							statusText: 'OK',
							headers: [['content-type', 'application/manifest+json']],
							body: manifestBody
						}
					};
				}
				return null;
			}),
			render: exportFn(() => null),
			wake: exportFn(noop),
			pulse: exportFn(() => false),
			crons: exportFn(() => []),
			fire: exportFn(() => ({ ran: false })),
			park: exportFn(noop),
			close: exportFn(noop),
			notify: exportFn(() => false),
			task: exportFn(() => 'conv-1'),
			identity: { authority: exportFn(() => null), mint: exportFn(() => null) }
		};
		const api = {
			$handle: 0,
			fields: {
				guest_execution: 'source',
				version: ${version},
				contract: ${JSON.stringify(contract)},
				cookies: { session: 'fuselage_session', preview: 'fuselage_preview' },
				cookie_site: ['SameSite=Lax', 'SameSite=Lax; Secure'],
				needs_guest: exportFn(() => false),
				verify: exportFn(noop),
				describe: exportFn(() => ({ zone: 'UTC', skills: [], pages: [], secrets: [], issues: [], studio: { workspace: {}, models: {}, apps: {}, policies: {}, automations: {} } })),
				frame_policy: exportFn(() => "frame-ancestors 'none'"),
				schema: {
					slice: exportFn(() => ({})),
					destructive: exportFn(() => []),
					carry: exportFn(() => [])
				},
				activate: exportFn(() => workspaceHandle),
				branch: exportFn(() => branchHandle),
				links: exportFn(() => linksHandle)
			}
		};
		return {
			api,
			receive(message) {
				if (!Array.isArray(message) || message[0] !== 'call') return undefined;
				const fn = fns.get(message[1]);
				if (!fn) return ['fail', { message: 'missing fn' }];
				const callId = message[3];
				Promise.resolve()
					.then(() => fn(...(message[2] ?? [])))
					.then(
						(value) => kernel.send(['resolve', callId, value]),
						(err) => kernel.send(['reject', callId, { message: String(err) }])
					);
				return undefined;
			},
			fire() {}
		};
	}
};
`;

describe('a release served through its runtime', () => {
	it.live(
		"passes the host-api conformance kit over this host's ESM runtime, PGlite databases and keys",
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
				const mod: unknown = yield* Effect.promise(
					() => import(pathToFileURL(path.join(FUSELAGE, 'build', 'host-api.js')).href)
				);
				const esm = esm_api_v4(
					typeof mod === 'object' && mod !== null && 'HOST_API' in mod ? mod.HOST_API : mod
				);
				expect(esm.version).toBe(4);
				expect(typeof esm.codeModeLinter).toBe('function');
				const cell = yield* Effect.acquireRelease(
					Effect.sync(() => vm_cell(syntheticCell(1, esm.contract), () => {})),
					(cell) => Effect.sync(() => cell.close())
				);
				expect(cell.api.version).toBe(1);
				expect(cell.api.codeModeLinter).toBeUndefined();
				const scope = yield* Scope.Scope;
				const run = yield* FiberSet.makeRuntimePromise<Pristine>();
				for (const check of conformance({
					api: esm,
					release: { id: 'kit-v2', artifact: artifact_port(bundle, docs) },
					tampered: { id: 'kit-tampered-v2', artifact: artifact_port(tampered, docs) },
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
						catch: (cause) => new Error(`[v2] ${check.name}: ${String(cause)}`)
					});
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

			// v1 cell (`build/cell.js`, no `build/host-api.js`) using a synthetic v1 cell fixture
			const header = Schema.decodeUnknownSync(
				Schema.fromJsonString(Schema.Struct({ contract: Schema.String }))
			)(yield* fs.readFileString(path.join(built, 'bundle', 'artifact.json')));
			const v1Workspace = path.join(dir, 'v1-workspace'),
				v1Build = path.join(v1Workspace, 'node_modules', '@norbital-ai', 'fuselage', 'build');
			yield* fs.makeDirectory(v1Build, { recursive: true });
			yield* fs.writeFileString(path.join(v1Build, 'cell.js'), syntheticCell(1, header.contract));
			yield* fs.copy(path.join(FUSELAGE, 'build', 'docs'), path.join(v1Build, 'docs'));
			yield* fs.copyFile(EXAMPLE, path.join(v1Workspace, 'norbital.host.ts'));
			for (const name of [
				'@norbital-ai/fuselage-server',
				'@norbital-ai/host-api',
				'@effect/platform-node',
				'effect',
				'pg'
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
			const header = Schema.decodeUnknownSync(
				Schema.fromJsonString(Schema.Struct({ contract: Schema.String }))
			)(yield* fs.readFileString(path.join(built, 'bundle', 'artifact.json')));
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
				yield* fs.writeFileString(path.join(cellBuild, 'cell.js'), syntheticCell(version, header.contract));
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
