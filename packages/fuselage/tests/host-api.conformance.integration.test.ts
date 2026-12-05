// HOST_API conformance: one black-box slice through HOST_API over `node_ports()` and a `Facilities` record — sign
// in, q, act, live register, a deadline wake, the host clock's crons and fire, close — over one PGlite; the needs
// check refuses a bundle whose need the host leaves `off`.
import { cpSync, existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { HOST_API_VERSION } from '@norbital-ai/host-api';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from '@effect/vitest';
import {
	Cause,
	Context,
	Effect,
	Exit,
	FileSystem,
	Layer,
	ManagedRuntime,
	Schema,
	Scope
} from 'effect';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { HttpServerResponse } from 'effect/http';
import {
	artifact_hash,
	CONTRACT,
	read_artifact,
	type Artifact
} from '../src/engine/artifact/read.ts';
import {
	conformance,
	type CronEntry,
	type CronFired,
	DbError,
	type DeadlinesPort,
	type Facilities,
	type FilesPort,
	HostFailure,
	type HostPorts,
	off,
	tree_hash,
	type TransportPort
} from '@norbital-ai/host-api';
import { PgliteDb, Pristine, type PgliteClient, artifact_port, tenant_db_port, keys_port, module_hash } from '@norbital-ai/host-api/node';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { DOCS_DIR } from '../src/node/docs.ts';
import { FuselageError } from '../src/protocol/errors.ts';
import { Interrupted } from '../src/engine/errors.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { fingerprint, schema_slice } from '../src/engine/schema/plan.ts';
import { sha256_hex } from '@norbital-ai/store';
import { HOST_API } from '../src/protocol/host-api.ts';
import { memory_audit } from '../../fuselage-cli/src/test/audit.ts';
import { Frame } from '../src/protocol/schema.ts';
import { response_error } from '../src/protocol/http.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { prepare_migrations } from '../../fuselage-cli/src/compiler/migrations.ts';
import { node_ports, type NodePorts } from '../src/node/ports.ts';
import { guests } from './support/guests.ts';
import { callbacks, guest } from './engine-fixture.ts';
import { CHECKPOINTS } from '../../fuselage-cli/src/test/checkpoint.ts';
import { client_contract } from '../src/engine/access/operation-outputs.ts';
import { seed_accounts } from './support/accounts.ts';

const ORIGIN = 'https://acme.example',
	PUBLIC_URL = `${ORIGIN}/acme`,
	SCOPE = 'acme/live',
	ADDRESS = '203.0.113.9',
	EMAIL = 'ada@acme.example';
const RELEASE_ID = 'conformance';
const signal = new AbortController().signal;
const files: FilesPort = {
	put: async (bytes, meta) => ({ key: 'k', bytes: bytes.length, sha256: '', mime: meta.mime }),
	get: async () => new Uint8Array(),
	url: async (key) => `${ORIGIN}/files/${key}`,
	remove: async () => undefined,
	download: () => Promise.reject(new Error('this host downloads nothing'))
};
/** Every deadline call, so both sides' scheduling compares too. */
const deadlines = (calls: string[]): DeadlinesPort => ({
	announce: async (scope, at) => void calls.push(`announce ${scope} ${at}`),
	settle: async (scope, next) => void calls.push(`settle ${scope} ${next}`),
	teardown: async (scope) => void calls.push(`teardown ${scope}`)
});

/** The fixture workspace's artifact: the descriptor, the manifest and the guest, digests recorded. */
const dir = mkdtempSync(join(tmpdir(), 'fuselage-host-api-')),
	needsDir = mkdtempSync(join(tmpdir(), 'fuselage-host-api-needs-'));
const databases: { dispose(): Promise<void> }[] = [];
const native = ManagedRuntime.make(NodeServices.layer);
const hosts = Effect.runSync(Scope.make());
afterAll(async () => {
	for (const database of databases) await database.dispose();
	await Effect.runPromise(Scope.close(hosts, Exit.void));
	await native.dispose();
	rmSync(dir, { recursive: true, force: true });
	rmSync(needsDir, { recursive: true, force: true });
});
/** The same-graph host's ports (guest isolates, http, images, mcp), built once and alive until the suite ends. */
let ports: Promise<NodePorts> | undefined;
const hostPorts = (): Promise<NodePorts> =>
	(ports ??= Effect.runPromise(node_ports().pipe(Scope.provide(hosts))));
class NativeDatabase extends Context.Service<NativeDatabase, PgliteClient>()(
	'test/HostApiPglite'
) {}
/** A raw PGlite, owned by this graph and closed after the suite. */
const freshClient = async (): Promise<PgliteClient> => {
	const runtime = ManagedRuntime.make(
		Layer.effect(NativeDatabase, PgliteDb.open()).pipe(Layer.provide(Pristine.layer))
	);
	databases.push(runtime);
	return runtime.runPromise(NativeDatabase);
};
/** The slice's workspace: the engine fixture's callbacks plus three crons; `stray` sends an act its decoder refuses. */
const sliceManifest = {
	...callbacks,
	policies: {
		...callbacks.policies,
		ops: { description: 'Ops', grants: { customers: { outputs: { default: {} }, create: {} } } }
	},
	automations: {
		stamp: { description: 'Files a customer', on: [{ cron: '*/15 * * * *' }], policies: ['ops'] },
		stray: { description: 'Files a customer without a batch', on: [{ cron: '*/15 * * * *' }], policies: ['ops'] },
		peek: { description: 'Counts customers', on: [{ cron: '0 6 * * *' }], output: { kind: 'int' }, policies: ['ops'] }
	}
} satisfies EngineManifest;
const sliceSource = guest.source.replace(
	'export default {',
	`export default { automation: {
	stamp: { body: function* (input, ctx) { yield* ctx.act({ 'customers.create': [{ name: 'stamp' }] }); } },
	stray: { body: function* (input, ctx) { yield* ctx.act({ 'customers.create': { name: 'stray' } }); } },
	peek: { body: function* (input, ctx) { return (yield* ctx.query({ customers: {} })).customers.rows.length; } }
},`
);
/** The kit's release: the slice plus an integration whose unowned instance the kit seeds and administers. */
const kitManifest = {
	...sliceManifest,
	integrations: {
		erp: {
			description: 'The ERP',
			driver: 'http',
			credential: { secret: { kind: 'text' } },
			http: {
				base_url: 'https://erp.example/api',
				auth: { header: { name: 'x-api-key', value: 'secret' } }
			}
		}
	}
} satisfies EngineManifest;
const compiledSlice = native.runPromise(program(sliceSource));
/** The schema's generated history, a checkpoint like the kit's: generated (and replay-proven) once per machine and migration generator. */
const history = async (m: EngineManifest): Promise<string> => {
	const at = join(
		CHECKPOINTS,
		'host-api',
		sha256_hex(
			JSON.stringify([
				await native.runPromise(
					// the generator reaches the engine's own objects by package import, which its closure does not follow
					module_hash(
						fileURLToPath(new URL('../../fuselage-cli/src/compiler/migrations.ts', import.meta.url)),
						fileURLToPath(new URL('../src/engine/schema/engine.ts', import.meta.url))
					)
				),
				schema_slice(m)
			])
		)
	);
	if (
		existsSync(join(at, 'migrations', 'snapshot.json')) &&
		existsSync(join(at, 'migrations', 'migrations.lock.json'))
	)
		return at;
	if (existsSync(at)) rmSync(at, { recursive: true, force: true });
	const scratch = mkdtempSync(join(tmpdir(), 'fuselage-host-api-history-'));
	await native.runPromise(
		prepare_migrations(scratch, m, { kind: 'generate' }).pipe(Effect.provide(Pristine.layer))
	);
	// written whole, then renamed: a parallel process never reads half a history
	const temporary = `${at}.${randomUUID()}`;
	cpSync(join(scratch, 'migrations'), join(temporary, 'migrations'), { recursive: true });
	rmSync(scratch, { recursive: true, force: true });
	try {
		renameSync(temporary, at);
	} catch {
		rmSync(temporary, { recursive: true, force: true }); // another process kept the same history first
	}
	return at;
};
/** `migrations` from a built directory with the same schema (the machine's checkpoint unless given). */
const built = async (at: string, m: EngineManifest, migrations?: string): Promise<Artifact> => {
	const manifestText = JSON.stringify(m);
	// admission reads the release's committed history, exactly as it would for a built workspace
	cpSync(join(migrations ?? (await history(m)), 'migrations'), join(at, 'migrations'), {
		recursive: true
	});
	const compiled = await compiledSlice;
	writeFileSync(join(at, 'manifest.json'), manifestText);
	writeFileSync(join(at, 'guest.mjs'), compiled.source);
	if (compiled.source_map !== undefined)
		writeFileSync(join(at, 'guest.mjs.map'), compiled.source_map);
	const body = {
		format: 1 as const,
		contract: CONTRACT,
		host_api: HOST_API_VERSION,
		handle: 'acme',
		name: 'Acme',
		schema: fingerprint(schema_slice(m)),
		client: { entry: 'index.js', css: [] },
		pages: {},
		hashes: {
			manifest: sha256_hex(manifestText),
			guest: sha256_hex(compiled.source),
			client: await native.runPromise(tree_hash(join(at, 'client'))),
			server: await native.runPromise(tree_hash(join(at, 'server')))
		}
	};
	writeFileSync(
		join(at, 'artifact.json'),
		JSON.stringify({ ...body, hash: await native.runPromise(artifact_hash(at, body)) })
	);
	return await native.runPromise(read_artifact(at));
};

type Side = {
	handle(r: Request): Promise<Response>;
	wake(): Promise<void>;
	park(automations_ms: number): Promise<void>;
	crons(): Promise<readonly CronEntry[]>;
	fire(id: string, slot: string): Promise<CronFired>;
	close(): Promise<void>;
	calls: string[];
	/** Each mail the host sent, as its ABI body. */
	sent: string[];
};

/** The host's facilities: mail records each message (the sign-in code is read from it), every optional member `off`. */
const facilitiesOf = (database: Facilities['storage']['database'], sent: string[]): Facilities => {
	const mail: TransportPort = {
		send: async (_kind, message) => {
			sent.push(JSON.stringify(message));
			return { provider_id: `mail:${sent.length}` };
		}
	};
	return {
		storage: { database, files },
		logs: { runtime: { write: () => {}, query: async () => [] }, audit: memory_audit().port },
		transactional: { mail, sms: off, phone: off, push: off, challenge: off, fixed_codes: false },
		intelligence: { system1: off, system2: off, embed: off },
		ports: { webhooks: off, outbound: off },
		keys: keys_port(randomBytes(32))
	};
};
/** Everything around the facilities this host serves: the release, its scope and URL, the kernel ports, the rest `off`. */
const portsOf = (
	facilities: Facilities,
	release: HostPorts['release'],
	host: NodePorts,
	calls: string[]
): HostPorts => ({
	facilities,
	scope: SCOPE,
	release,
	public_url: PUBLIC_URL,
	guests,
	deadlines: deadlines(calls),
	images: host.images,
	bundler: off,
	convert: off,
	render: off,
	geocoder: off,
	web: off,
	browser: off,
	mcp: host.mcp,
	links: off,
	shell: { workspace: () => ({ name: 'Acme', handle: 'acme' }), ai: false },
	agent: {}
});

/** A branch of the release migrated and founded, then activated through HOST_API. */
const viaHostApi = async (client: PgliteClient, at: string, id = RELEASE_ID): Promise<Side> => {
	const calls: string[] = [],
		sent: string[] = [];
	const host = await hostPorts();
	const release = { id, artifact: artifact_port(at, fileURLToPath(DOCS_DIR)) };
	const database = tenant_db_port(TenantDb.typed(PgliteDb.make(client)));
	const facilities = facilitiesOf(database, sent);
	const branch = await HOST_API.branch(
		{ release, database, audit: facilities.logs.audit },
		{ signal }
	);
	await branch.schema.migrate({ signal });
	const founder = await branch.identity.founder(EMAIL, { at: new Date().toISOString(), signal });
	if (founder._tag !== 'Founded') throw new Error('The fixture founder was not created.');
	const workspace = await HOST_API.activate(portsOf(facilities, release, host, calls), { signal });
	// Preview handoffs use the activated host's identity, outside the shell's sign-in handler.
	expect((await workspace.identity.mint(founder.user, { signal }))?.user).toBe(founder.user);
	return {
		calls,
		sent,
		handle: async (r) => {
			const response = await workspace.handle(r, { address: ADDRESS }).catch((error: unknown) => {
				const failure = Schema.decodeUnknownSync(HostFailure)(error);
				if (failure.code !== 'interrupted') throw error;
				expect(failure).toEqual({
					_tag: 'HostFailure',
					code: 'interrupted',
					phase: 'admission',
					message: 'The workspace generation is closed.'
				});
				return HttpServerResponse.toWeb(response_error(new Interrupted()));
			});
			return response ?? new Response(null, { status: 404 });
		},
		wake: () => workspace.wake({ signal }),
		park: (automations_ms: number) => workspace.park({ signal, automations_ms }),
		crons: () => workspace.crons(),
		fire: (id, slot) => workspace.fire(id, slot, { signal }),
		close: () => workspace.close()
	};
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const INSTANT = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const blank = (text: string) => text.replace(UUID, '<id>').replace(INSTANT, '<at>');

/** One request per side with that side's session cookie; the answer as status, the session cookie's name, and the body. */
const call = async (
	side: Side,
	cookie: string,
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {}
) => {
	const r = await side.handle(
		new Request(`${ORIGIN}${path}`, {
			method,
			headers: {
				'content-type': 'application/json',
				...(cookie === '' ? {} : { cookie }),
				...headers
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) })
		})
	);
	const set = r.headers.getSetCookie().map((c) => c.split('=')[0]);
	return {
		status: r.status,
		set,
		body: blank(await r.text()),
		cookie: r.headers
			.getSetCookie()
			.map((c) => c.split(';')[0])
			.join('; ')
	};
};
/** The live stream's frames until `done` holds; at most 20 chunks. */
const frames = async (
	reader: ReadableStreamDefaultReader<Uint8Array>,
	done: (frames: readonly string[]) => boolean
): Promise<string[]> => {
	const out: string[] = [];
	for (let i = 0; i < 20 && !done(out); i++) {
		const { value } = await reader.read();
		if (value === undefined) break;
		out.push(
			...new TextDecoder()
				.decode(value)
				.split('\n')
				.filter((l) => l.startsWith('data: '))
				.map((l) => l.slice('data: '.length))
		);
	}
	return out;
};

describe('HOST_API conformance (D10a)', () => {
	it.live(
		'initializes a persistent PGlite directory from a dump, keeps its writes across a reopen, and keeps a close failure a defect',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-pglite-bridge-' });
					const owner = yield* Effect.acquireRelease(Scope.make(), (scope) =>
						Scope.close(scope, Exit.void)
					);
					// the pristine image is a `dumpDataDir` dump: the directory starts from it
					const first = yield* PgliteDb.open({ dataDir, loadDataDir: yield* yield* Pristine }).pipe(
						Scope.provide(owner)
					);
					const firstDb = TenantDb.typed(PgliteDb.make(first));
					expect(
						yield* firstDb.value(Schema.String, {
							text: "SELECT current_setting('TimeZone')",
							params: []
						})
					).toBe('UTC');
					yield* firstDb.write({
						text: 'CREATE TABLE pglite_boundary_probe (n integer PRIMARY KEY, at timestamptz NOT NULL)',
						params: []
					});
					yield* firstDb.write({
						text: "INSERT INTO pglite_boundary_probe VALUES (7, '2026-10-16T00:00:00.123456Z')",
						params: []
					});
					yield* Scope.close(owner, Exit.void);
					expect(first.closed).toBe(true);
					const again = yield* Effect.acquireRelease(Scope.make(), (scope) =>
						Scope.close(scope, Exit.void)
					);
					const reopened = yield* PgliteDb.open({ dataDir }).pipe(Scope.provide(again));
					expect(
						(yield* TenantDb.typed(PgliteDb.make(reopened)).read([
							{ text: 'SELECT n, at FROM pglite_boundary_probe', params: [] }
						]))[0]?.rows
					).toEqual([{ n: 7, at: '2026-10-16T00:00:00.123456Z' }]);
					// a native close failure is a canonical defect once the close settles
					const close = reopened.close.bind(reopened);
					reopened.close = async () => {
						await close();
						throw Object.assign(new Error('native close reported uncertain storage'), {
							code: '58030'
						});
					};
					const exit = yield* Effect.exit(Scope.close(again, Exit.void));
					expect(reopened.closed).toBe(true);
					expect(Exit.isFailure(exit)).toBe(true);
					if (Exit.isFailure(exit)) {
						const defect = Cause.squash(exit.cause);
						expect(defect).toBeInstanceOf(DbError);
						expect(defect).toMatchObject({ sqlstate: '58030' });
					}
				})
			).pipe(Effect.provide(Pristine.layer), Effect.provide(NodeServices.layer))
	);

	it.live('passes the host-api conformance kit, its branch operator and recovery storage checks included, and refuses a release whose guest changed after its build', () =>
		Effect.tryPromise({
			try: async () => {
				const at = mkdtempSync(join(tmpdir(), 'fuselage-host-api-kit-')),
					tampered = mkdtempSync(join(tmpdir(), 'fuselage-host-api-kit-tampered-'));
				try {
					await built(at, kitManifest);
					cpSync(at, tampered, { recursive: true });
					writeFileSync(join(tampered, 'guest.mjs'), '// changed after the build\n', { flag: 'a' });
					for (const check of conformance({
						api: HOST_API,
						release: { id: 'kit', artifact: artifact_port(at, fileURLToPath(DOCS_DIR)) },
						tampered: { id: 'kit-tampered', artifact: artifact_port(tampered, fileURLToPath(DOCS_DIR)) },
						branches: {
							database: async () => {
								const raw = PgliteDb.make(await freshClient());
								return { raw, port: tenant_db_port(TenantDb.typed(raw)) };
							},
							keys: keys_port(randomBytes(32)),
							instance: { integration: 'erp', configuration: {} }
						}
					}))
						await check.run().catch((error: unknown) => {
							throw new Error(`${check.name}: ${String(error)}`);
						});
				} finally {
					rmSync(at, { recursive: true, force: true });
					rmSync(tampered, { recursive: true, force: true });
				}
			},
			catch: (error) => error
		})
	);
	it.live("an operator's integration configure on a branch reaches the serving generation's open pages", () =>
		Effect.tryPromise({
			try: async () => {
				const at = mkdtempSync(join(tmpdir(), 'fuselage-host-api-operator-'));
				try {
					await built(at, kitManifest);
					const client = await freshClient();
					const id = `${RELEASE_ID}-operator`;
					const side = await viaHostApi(client, at, id);
					const tenant = TenantDb.typed(PgliteDb.make(client));
					await Effect.runPromise(seed_accounts(tenant, [{ id: 'erp1', integration: 'erp' }]));
					expect((await call(side, '', 'POST', '/__fuselage/session/code', { address: EMAIL })).status).toBe(200);
					const code = /\b\d{6}\b/.exec(side.sent.at(-1) ?? '')?.[0] ?? '';
					const { cookie } = await call(side, '', 'POST', '/__fuselage/session/verify', { address: EMAIL, code });
					// a page watching the instances, as the settings page does
					const r = await side.handle(new Request(`${ORIGIN}/__fuselage/live`, { headers: { cookie } }));
					const reader = (r.body ?? new ReadableStream<Uint8Array>()).getReader();
					const hello = Schema.decodeUnknownSync(Schema.fromJsonString(Frame))(
						(await frames(reader, (f) => f.some((x) => x.includes('"hello"')))).find((x) =>
							x.includes('"hello"')
						) ?? '{}'
					);
					if (hello.t !== 'hello') throw new Error('The live stream did not greet its connection');
					const read = { m: 'query', a: [{ sys_integration: { fields: ['active', 'revision'] } }] };
					expect(
						(
							await call(side, cookie, 'POST', '/__fuselage/live', {
								conn: hello.conn,
								add: [{ view: 'instances', read }]
							})
						).status
					).toBe(200);
					expect(
						(await frames(reader, (f) => f.some((x) => x.includes('"answer"')))).find((x) =>
							x.includes('"answer"')
						)
					).toContain('"revision":1');
					// the host's operator pauses the instance on a branch of its own, outside the generation
					const branch = await HOST_API.branch(
						{
							release: { id, artifact: artifact_port(at, fileURLToPath(DOCS_DIR)) },
							database: tenant_db_port(tenant),
							scope: SCOPE
						},
						{ signal }
					);
					const status = await branch.integrations.status('erp1', { signal });
					expect(
						await branch.integrations.configure(
							'erp1',
							{ active: false, revision: status.revision },
							{ signal }
						)
					).toMatchObject({ active: false, revision: status.revision + 1 });
					const heard = await frames(reader, (f) =>
						f.some((x) => x.includes('"view":"instances"') && x.includes(`"revision":${status.revision + 1}`))
					);
					await reader.cancel();
					expect(
						heard.find((x) => x.includes('"view":"instances"') && x.includes(`"revision":${status.revision + 1}`))
					).toContain('"active":false');
					await side.close();
				} finally {
					rmSync(at, { recursive: true, force: true });
				}
			},
			catch: (error) => error
		})
	);
	it.live('answers sign in, q, act, live, a wake, crons and fire, and close', () =>
		Effect.tryPromise({
			try: async () => {
				const artifact = await built(dir, sliceManifest);
				const client = await freshClient();
				const side = await viaHostApi(client, dir);
				const issuedAt = new Date().toISOString();
				// the page states its client contract: the operations and outputs it was built against
				const contract = client_contract(artifact.manifest);

				// sign in: the emailed code, then the session cookie
				expect(
					(await call(side, '', 'POST', '/__fuselage/session/code', { address: EMAIL })).status
				).toBe(200);
				const code = /\b\d{6}\b/.exec(side.sent.at(-1) ?? '')?.[0] ?? '';
				const verify = await call(side, '', 'POST', '/__fuselage/session/verify', {
					address: EMAIL,
					code
				});
				expect(verify).toMatchObject({ status: 200, set: ['__Secure-fuselage-session'] });
				const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
					call(side, verify.cookie, 'POST', path, body, headers);

				// q
				const read = { m: 'query', a: [{ customers: {} }] };
				expect((await post('/__fuselage/q', { reads: [read] })).status).toBe(200);
				// act: a create under the booted contract commits; a retired one is refused release_changed
				const create = { acts: { 'customers.create': [{ name: 'Acme' }] }, issued_at: issuedAt };
				expect(
					(
						await post('/__fuselage/act', create, {
							'Idempotency-Key': 'k1',
							'Fuselage-Contract': contract
						})
					).status
				).toBe(200);
				expect(
					(
						await post('/__fuselage/act', create, {
							'Idempotency-Key': 'k2',
							'Fuselage-Contract': 'retired'
						})
					).status
				).toBe(409);
				expect((await post('/__fuselage/q', { reads: [read] })).body).toContain('"Acme"');
				// Native SQLSTATE 23505 crosses as the unique refusal, not a DbError defect.
				const duplicate = await post('/__fuselage/act', create, {
					'Idempotency-Key': 'duplicate-customer',
					'Fuselage-Contract': contract
				});
				expect(duplicate.status).toBeLessThan(500);
				expect(duplicate.body).toContain('"code":"unique"');

				// live: the stream's hello names the connection; registering a view answers it on the stream
				const r = await side.handle(
					new Request(`${ORIGIN}/__fuselage/live`, { headers: { cookie: verify.cookie } })
				);
				expect(r.headers.get('content-type')).toContain('text/event-stream');
				const reader = (r.body ?? new ReadableStream<Uint8Array>()).getReader();
				const hello = await frames(reader, (f) => f.some((x) => x.includes('"hello"')));
				const frame = Schema.decodeUnknownSync(Schema.fromJsonString(Frame))(
					hello.find((x) => x.includes('"hello"')) ?? '{}'
				);
				if (frame.t !== 'hello') throw new Error('The live stream did not greet its connection');
				const conn = frame.conn;
				expect(
					(await post('/__fuselage/live', { conn, add: [{ view: 'customers', read }] })).status
				).toBe(200);
				const answered = await frames(reader, (f) => f.some((x) => x.includes('"answer"')));
				await reader.cancel();
				expect(answered.find((x) => x.includes('"answer"'))).toContain('"Acme"');

				// a deadline wake: every due run, then the settle
				await side.wake();
				expect(side.calls.some((c) => c.startsWith(`settle ${SCOPE}`))).toBe(true);

				// the host clock's crons: a slot runs once; a run that only reads writes nothing and answers ran: false.
				// `ran` says the slot ran, not that its work succeeded: the run row and the rows it wrote say that.
				expect(await side.crons()).toEqual([
					{ id: 'stamp', cron: '*/15 * * * *', zone: 'UTC' },
					{ id: 'stray', cron: '*/15 * * * *', zone: 'UTC' },
					{ id: 'peek', cron: '0 6 * * *', zone: 'UTC' }
				]);
				const slot = '2026-09-25T10:15:00.000Z';
				expect([
					await side.fire('stamp', slot),
					await side.fire('stamp', slot),
					await side.fire('stray', slot),
					await side.fire('peek', slot)
				]).toEqual([{ ran: true }, { ran: false }, { ran: true }, { ran: false }]);
				const tenant = TenantDb.typed(PgliteDb.make(client));
				expect(
					await Effect.runPromise(
						tenant.rows(Schema.Struct({ automation: Schema.String, state: Schema.String }), {
							text: "SELECT automation, state FROM sys_run WHERE automation IN ('stamp', 'stray') ORDER BY automation",
							params: []
						})
					)
				).toEqual([
					{ automation: 'stamp', state: 'succeeded' },
					{ automation: 'stray', state: 'failed' }
				]);
				expect(
					await Effect.runPromise(
						tenant.rows(Schema.Struct({ name: Schema.String }), {
							text: "SELECT name FROM customers WHERE name IN ('stamp', 'stray')",
							params: []
						})
					)
				).toEqual([{ name: 'stamp' }]);

				// a planned close: nothing runs, so it answers at once, and a wake only asks again for the next generation
				await side.park(0);
				const parked = side.calls.length;
				await side.wake();
				expect(
					side.calls.slice(parked).filter((c) => c.startsWith(`settle ${SCOPE}`))
				).toHaveLength(1);

				// close: the generation's guest bodies are interrupted (an order's transform runs one)
				await side.close();
				const order = {
					acts: { 'orders.create': [{ title: 'desk', region: 'north' }] },
					issued_at: issuedAt
				};
				expect(
					(await post('/__fuselage/act', order, { 'Idempotency-Key': 'k3', 'Fuselage-Contract': contract }))
						.status
				).not.toBe(200);

				// the needs check refuses a bundle whose need the host leaves off, before it reads the database
				await built(needsDir, { ...sliceManifest, needs: ['outbound'] }, dir);
				// a release id names its contents: this bundle differs, so it is its own release
				const release = { id: `${RELEASE_ID}-needs`, artifact: artifact_port(needsDir, fileURLToPath(DOCS_DIR)) };
				const database = tenant_db_port(TenantDb.typed(PgliteDb.make(client)));
				const refused = await HOST_API.activate(
					portsOf(facilitiesOf(database, []), release, await hostPorts(), []),
					{ signal }
				).then(
					() => null,
					(e: unknown) => e
				);
				expect(refused).toEqual({
					_tag: 'HostFailure',
					code: 'unavailable',
					phase: 'admission',
					message: 'the bundle needs outbound, which this host leaves off'
				});

				// a cell reads a release once, however many static calls arrive together (each page load makes one)
				const files = artifact_port(needsDir, fileURLToPath(DOCS_DIR));
				let reads = 0;
				const counted = {
					id: `${RELEASE_ID}-counted`,
					artifact: {
						...files,
						read: (path: string, signal: AbortSignal) => {
							if (path === 'artifact.json') reads++;
							return files.read(path, signal);
						}
					}
				};
				await Promise.all([
					HOST_API.frame_policy(counted, '/', { signal }),
					HOST_API.frame_policy(counted, '/app', { signal }),
					HOST_API.schema.slice(counted, { signal })
				]);
				await HOST_API.verify(counted, { signal });
				expect(reads).toBe(1);

				// failures cross as encoded data, never this release's class
				const missing = await HOST_API.verify(
					{ id: 'x', artifact: artifact_port(join(dir, 'missing'), fileURLToPath(DOCS_DIR)) },
					{ signal }
				).then(
					() => null,
					(e: unknown) => e
				);
				expect(missing).toEqual({
					_tag: 'HostFailure',
					code: 'not_found',
					phase: 'admission',
					message: expect.stringContaining('artifact.json')
				});
				expect(missing).not.toBeInstanceOf(Error);
			},
			catch: (cause) => FuselageError.make('internal', 'admission', String(cause), cause)
		})
	);
});
