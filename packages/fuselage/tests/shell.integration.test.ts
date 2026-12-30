// The shell's host half over HTTP on PGlite: sign-in and sign-out, the boot,
// settings as an administrator only, preview-as, the PWA manifest, and a visitor applying through the
// public careers page with a Turnstile token, composed by the native workspace host.
import { describe, expect, it, layer } from '@effect/vitest';
import { Context, Effect, FiberSet, Layer, Result, Schema } from 'effect';
import { Validator } from '@cfworker/json-schema';
import type { Json } from '../src/decl/values.ts';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { shell_api } from '../src/shell/runtime.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { founder_bootstrap } from '../src/engine/identity/session.ts';
import { HostIdentity } from '../src/engine/services.ts';
import type { StudioInspectInput, StudioOp, StudioPort, StudioState } from '@norbital-ai/host-api';
import { FuselageError } from '../src/protocol/errors.ts';
import { HEADERS, PATHS } from '../src/protocol/wire.ts';
import { SHELL, type ShellBoot } from '../src/shell/nav.ts';
import { KitInvalid, TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = {
	Sales: { policies: ['rep'] },
	Finance: { name: 'Finance desk', policies: [] },
	Proposer: { policies: ['proposer'] }
};

const OPEN = '0199a000-0000-4000-8000-00000000000a';
const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: {
			tz: 'UTC',
			locale: 'en',
			apps: ['sales'],
			signup: { via: ['email'], policies: ['applicant'], challenge: true }
		},
		models: {
			openings: {
				description: 'Roles',
				record_label: 'record.title',
				fields: { title: { kind: 'text' }, status: { kind: 'enum', values: ['open', 'closed'] } }
			},
			applications: {
				description: 'Applications',
				record_label: 'record.name',
				fields: { name: { kind: 'text' } }
			}
		},
		relationships: { 'applications.opening': { to: 'openings', inverse: 'applications' } },
		exposures: {
			// what a visitor or kiosk reads of a role: its title
			openings: {
				queries: {
					default: { openings: { fields: 'all' } },
					public: { openings: { fields: ['title'] } }
				}
			},
			applications: {
				queries: { default: { applications: { fields: 'all' } } },
				create: { columns: { applications: ['opening', 'name'] } }
			}
		},
		integrations: {},
		policies: {
			applicant: {
				audience: 'member',
				description: 'Apply',
				grants: {
					openings: { queries: { public: { scopes: { openings: { status: { eq: 'open' } } } } } },
					applications: { create: { verdict: true } }
				}
			},
			lobby: {
				audience: 'member',
				description: 'Lobby kiosk',
				grants: {
					openings: { queries: { public: { scopes: { openings: { status: { eq: 'open' } } } } } },
					applications: {
						create: { columns: { applications: ['opening', 'name'] }, verdict: true }
					}
				}
			},
			rep: {
				audience: 'member',
				description: 'Rep',
				grants: { openings: { queries: { default: {} } } }
			},
			proposer: {
				audience: 'member',
				description: 'Propose an application',
				grants: {
					openings: { queries: { default: {} } },
					applications: { create: { verdict: true } }
				}
			}
		},
		apps: {
			sales: {
				title: 'Sales',
				description: 'd',
				icon: 'i',
				policies: ['rep'],
				pages: { deals: { title: 'Deals' } }
			},
			careers: {
				title: 'Careers',
				description: 'Jobs',
				icon: 'i',
				audience: { public: ['applicant'], challenge: true },
				pages: { apply: { title: 'Apply' } }
			},
			lobby: {
				title: 'Lobby',
				description: 'd',
				icon: 'i',
				shell: 'kiosk',
				audience: { public: ['lobby'] },
				pages: { welcome: { title: 'Welcome' } }
			},
			desk: {
				title: 'Desk',
				description: 'd',
				icon: 'i',
				shell: 'kiosk',
				audience: 'members',
				policies: ['lobby'],
				launchers: ['rep'],
				pages: { home: { title: 'Home' } }
			},
			vault: {
				title: 'Vault',
				description: 'd',
				icon: 'i',
				shell: 'kiosk',
				audience: 'members',
				policies: ['lobby'],
				pages: { home: { title: 'Home' } }
			}
		},
		automations: {},
		custom_fields: {},
		agent: { internal: 'You help.', skills: {} }
	})
);

// a host's Studio: one workbench head; a save over a stale head is refused
const sources = [
	'src/data/model/openings/+model.ts',
	'src/data/model/applications/+model.ts',
	'src/access_control/policy/+proposer.policy.ts',
	'src/access_control/policy/+applicant.policy.ts',
	'src/access_control/policy/+lobby.policy.ts',
	'src/access_control/policy/+rep.policy.ts',
	'src/app/sales/+app.ts',
	'src/app/careers/+app.ts',
	'src/app/lobby/+app.ts',
	'src/app/desk/+app.ts',
	'src/app/vault/+app.ts'
];
const studioState: StudioState = {
	commit: 'c2',
	files: { 'src/a.ts': { bytes: 1 }, ...Object.fromEntries(sources.map((p) => [p, { bytes: 0 }])) },
	changes: [],
	manifest,
	log: [],
	preview: null,
	releases: [
		{
			commit: 'c2',
			at: '2026-09-25T00:00:00Z',
			message: 'two',
			current: true,
			origin: { kind: 'release' },
			restore: { state: 'unavailable' }
		},
		{
			commit: 'c1',
			at: '2026-09-24T00:00:00Z',
			message: 'one',
			current: false,
			origin: { kind: 'release' },
			restore: { state: 'unavailable' }
		}
	]
};
const studioOps: StudioOp[] = [];
const inspectionScopes: StudioInspectInput[] = [];
// the host's branding port: what an administrator wrote
const branded: { logo: string | null }[] = [];
/** What waits on an administrator on the host's own surface, and who the host was asked about. */
let waitingFixes = 2;
const surfaceReads: boolean[] = [];
const studio: StudioPort = {
	state: async () => studioState,
	surfaces: async (auth) => {
		surfaceReads.push(auth.admin);
		return auth.admin
			? [
					{
						key: 'fixes',
						label: 'Fixes',
						icon: 'lucide:wrench',
						segment: 'fixes',
						badge: waitingFixes
					}
				]
			: [];
	},
	bundle: async () => '/__host/studio.js',
	run: async (_auth, op) => {
		if (op.op === 'save' && op.expected !== studioState.commit)
			throw FuselageError.make('conflict', 'decode', 'The workbench moved; reload it.');
		studioOps.push(op);
		return studioState;
	},
	file: async (_auth, commit, path) =>
		commit !== studioState.commit
			? null
			: path === 'src/a.ts'
				? { text: 'x' }
				: path in studioState.files
					? { text: '' }
					: null,
	watch: (_auth, send) => {
		send({ kind: 'log', line: { at: 't', level: 'info', message: 'build started' } });
		return () => {};
	},
	inspect: async (_auth, input) => {
		inspectionScopes.push(input);
		return {
			can_inspect: true,
			as_of: '2026-10-26T08:00:00.000Z',
			usage: [
				{
					title: 'Memory held',
					unit: 'MiB',
					utilization: null,
					lines: [
						{
							label: 'Memory',
							bound: false,
							points: [
								{ at: 0, value: null },
								{ at: 1, value: 512 }
							]
						}
					]
				}
			],
			members: [],
			studio: null,
			logs: [],
			bundles: null,
			cache: null,
			errors: null,
			filters: {
				level: input.level ?? null,
				text: input.text ?? '',
				run: input.run ?? '',
				build: input.build ?? null
			},
			activity: null
		};
	}
};
const ORIGIN = 'https://acme.example';
type Jar = Map<string, string>;
const jar = (): Jar => new Map();
const cookieOf = (j: Jar) => [...j].map(([k, v]) => `${k}=${v}`).join('; ');
const remember = (j: Jar, res: Response) => {
	for (const c of res.headers.getSetCookie()) {
		if (c.startsWith('__Host-')) {
			expect(c).toContain('; Path=/;');
			expect(c).toContain('; Secure');
			expect(c).toContain('; HttpOnly');
			expect(c).not.toMatch(/;\s*Domain=/i);
		}
		const pair = c.split(';')[0];
		if (pair === undefined) throw new Error('Set-Cookie has no name');
		const eq = pair.indexOf('='),
			k = pair.slice(0, eq),
			v = pair.slice(eq + 1);
		if (eq < 1) throw new Error('Set-Cookie has no value');
		if (/Max-Age=0/.test(c)) j.delete(k);
		else j.set(k, v);
	}
};
const responseJson = (res: Response) =>
	Effect.tryPromise({
		try: () => res.json(),
		catch: (error) => new KitInvalid({ message: String(error) })
	});
const readText = (res: Response) =>
	Effect.tryPromise({
		try: () => res.text(),
		catch: (error) => new KitInvalid({ message: String(error) })
	});
const Reply = Schema.Struct({
	value: Schema.optionalKey(Schema.Unknown),
	outcome: Schema.optionalKey(Schema.Unknown),
	answers: Schema.optionalKey(Schema.Array(Schema.Unknown)),
	error: Schema.optionalKey(
		Schema.Struct({
			code: Schema.String,
			message: Schema.optionalKey(Schema.String),
			workspace: Schema.optionalKey(Schema.Unknown)
		})
	),
	openapi: Schema.optionalKey(Schema.String),
	paths: Schema.optionalKey(Schema.Unknown)
});
const handle = (r: Request) =>
	Effect.flatMap(TestWorkspace, (t) => t.handle(r, { address: '203.0.113.9' }));
const call = (
	j: Jar,
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {}
) =>
	Effect.gen(function* () {
		const cookie = cookieOf(j),
			res = yield* handle(
				new Request(`${ORIGIN}${path}`, {
					method,
					headers: {
						'content-type': 'application/json',
						...(cookie ? { cookie } : {}),
						...headers
					},
					...(body === undefined ? {} : { body: JSON.stringify(body) })
				})
			);
		remember(j, res);
		const text = yield* readText(res);
		return {
			status: res.status,
			body:
				text === '' ? null : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Reply))(text),
			headers: res.headers
		};
	});
const signIn = (email: string) =>
	Effect.gen(function* () {
		const j = jar();
		expect((yield* call(j, 'POST', '/__fuselage/session/code', { address: email })).status).toBe(
			200
		);
		const v = yield* call(j, 'POST', '/__fuselage/session/verify', {
			address: email,
			code: '123456'
		});
		expect(v.status).toBe(200);
		expect(j.has('__Host-fuselage-session')).toBe(true);
		return j;
	});
const api = (j: Jar) =>
	Effect.gen(function* () {
		const t = yield* TestWorkspace,
			run = yield* FiberSet.makeRuntimePromise<never>();
		yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
		const fetch: typeof globalThis.fetch = (input, init) => {
			const headers = new Headers(init?.headers);
			headers.set('cookie', cookieOf(j));
			const request = new Request(new URL(String(input), ORIGIN), { ...init, headers });
			return run(t.handle(request, { address: '203.0.113.9' }), { signal: request.signal }).then(
				(res) => {
					remember(j, res);
					return res;
				}
			);
		};
		return shell_api(fetch, { base: ORIGIN });
	});
const boot = (j: Jar, app?: string, kiosk?: string) =>
	Effect.gen(function* () {
		const result = yield* (yield* api(j)).boot(app, kiosk).pipe(Effect.result);
		return result._tag === 'Success'
			? { status: 200, boot: result.success }
			: { status: result.failure.status, boot: null };
	});
const bootValue = (j: Jar, app?: string, kiosk?: string) =>
	boot(j, app, kiosk).pipe(
		Effect.map((reply) => {
			if (reply.boot === null) throw new Error(`boot refused ${reply.status}`);
			return reply.boot;
		})
	);
const workspace = Layer.effectContext(
	Effect.gen(function* () {
		const context = yield* Layer.build(
			TestWorkspace.layer({
				manifest,
				// applicant and lobby apply to open roles only (one read over the batch); a proposer's application waits for review
				guest: yield* program(`function* toOpen(rows, ctx) {
					const openings = yield* ctx.query.openings({ name: 'default', where: { id: { in: rows.map((r) => r.after.opening) } }, });
					const open = new Set(openings.rows.filter((o) => o.status === 'open').map((o) => o.id));
					const row = rows.findIndex((r) => !open.has(r.after.opening));
					return row >= 0 ? yield* ctx.refuse('That role is closed.', { row, field: 'opening' }) : ctx.allow();
				}
				export default { policy: {
					applicant: { grants: { applications: { create: { verdict: toOpen } } } },
					lobby: { grants: { applications: { create: { verdict: toOpen } } } },
					proposer: { grants: { applications: {
						create: { verdict: function* (rows, ctx) {
							return ctx.approve({ steps: [rows.some((r) => r.after.name === 'Sales proposal')
								? { name: 'Sales review', teams: ['Sales'] }
								: { name: 'Finance review', teams: ['Finance'] }] });
						} }
					} } }
				} };`),
				seed: { openings: [{ id: OPEN, title: 'Engineer', status: 'open' }] },
				host: {
					public_url: ORIGIN,
					workspace: () => ({ name: 'Acme', handle: 'acme' }),
					studio,
					ai: false,
					apex: 'https://example.test/pick',
					recovery: 'https://example.test/acme/recovery',
					billing: '/billing',
					organization: {
						write: async (_auth, b) => {
							branded.push(b);
						}
					}
				}
			})
		);
		yield* founder_bootstrap(Context.get(context, HostIdentity), 'boss@acme.example');
		return context;
	})
);

layer(workspace)('shell routes', (it) => {
	// one founder and one member session for the file: every test below reuses them
	let admin: Jar = jar(),
		rep: Jar = jar(),
		repId = '';
	describe('shell host', () => {
		it.effect('refuses a stranger who has not passed the check before sending a sign-in code', () =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const before = t.fakes.sent.length;
				const reply = yield* call(jar(), 'POST', '/__fuselage/session/code', {
					address: 'stranger@acme.example'
				});
				expect(reply).toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } });
				expect(t.fakes.sent.length).toBe(before);
			})
		);

		it.effect(
			'signs the founder in with an emailed code; the boot shows every app and the settings',
			() =>
				Effect.gen(function* () {
					const t = yield* TestWorkspace;
					admin = yield* signIn('boss@acme.example');
					expect(t.fakes.sent.at(-1)).toMatchObject({ to: 'boss@acme.example' });
					const { status, boot: b } = yield* boot(admin);
					if (b === null) throw new Error('admin boot refused');
					expect(status).toBe(200);
					expect(b).toMatchObject({
						admin: true,
						name: 'Boss',
						surfaces: { inbox: true, runs: true, settings: true, agent: true, studio: true },
						studio_bundle: '/__host/studio.js',
						visitor: null
					});
					expect(b.nav.map((n) => n.name)).toEqual(['sales', 'careers']);
					expect(b.ai_unconfigured).toBe(true); // the host binds no AI: the agent panel says so
					// ui's forms read the caller's exposure from the boot
					expect(b.catalog['applications']).toEqual({
						label: ['name'],
						record_label: 'record.name',
						label_paths: ['name'],
						search: ['$label'],
						description: 'Applications',
						fields: { name: { kind: 'text' } },
						relations: { opening: { targets: ['openings'], inverse: 'applications' } },
						create: { columns: ['opening', 'name'] },
						grants: { create: 'allow', update: 'unsupported', delete: 'unsupported' }
					});
					const refused = yield* call(jar(), 'GET', '/__fuselage/shell');
					expect(refused).toMatchObject({
						status: 401,
						// a refused boot still names its workspace and recovery: the access pages and the failure card show them
						body: {
							error: {
								workspace: { handle: 'acme', recovery: 'https://example.test/acme/recovery' }
							}
						}
					});
					expect(b.workspace).toMatchObject({
						name: 'Acme',
						handle: 'acme',
						apex: 'https://example.test/pick',
						recovery: 'https://example.test/acme/recovery',
						billing: '/billing',
						organization: true
					});
				})
		);

		it.effect(
			'a member boot reads its name, workspace, envoys and inbox in one database trip',
			() =>
				Effect.gen(function* () {
					const t = yield* TestWorkspace;
					// the session and the member row are remembered from here on
					yield* call(admin, 'GET', '/__fuselage/shell');
					t.count.reset();
					expect((yield* call(admin, 'GET', '/__fuselage/shell')).status).toBe(200);
					expect(t.count).toMatchObject({ reads: 1, writes: 0 });
				})
		);

		it.effect(
			'serves GET /__fuselage/openapi.json: OpenAPI 3.1 of the callables the caller may invoke',
			() =>
				Effect.gen(function* () {
					const r = yield* call(admin, 'GET', '/__fuselage/openapi.json');
					expect(r.status).toBe(200);
					const post = Schema.Struct({
						requestBody: Schema.Struct({
							content: Schema.Struct({
								'application/json': Schema.Struct({
									schema: Schema.Struct({ oneOf: Schema.Array(Schema.Json) })
								})
							})
						})
					});
					const doc = yield* Schema.decodeUnknownEffect(
						Schema.Struct({
							openapi: Schema.String,
							paths: Schema.Struct({ '/__fuselage/act': Schema.Struct({ post }) })
						})
					)(r.body);
					expect(doc.openapi).toBe('3.1.0');
					const actPath = doc.paths['/__fuselage/act'];
					if (actPath === undefined) throw new Error('OpenAPI has no act path');
					const alternatives = actPath.post.requestBody.content['application/json'].schema.oneOf;
					const write = alternatives.find((alternative) =>
						Schema.is(
							Schema.Struct({
								properties: Schema.Struct({ acts: Schema.Json })
							})
						)(alternative)
					);
					const writes = yield* Schema.decodeUnknownEffect(
						Schema.Struct({
							properties: Schema.Struct({
								acts: Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Json) })
							})
						})
					)(write);
					const callables = Object.keys(writes.properties.acts.properties);
					expect(callables).toContain('applications.create');
					expect(callables).not.toContain('openings.create'); // openings declares no create
					const schema = yield* Schema.decodeUnknownEffect(
						Schema.Record(Schema.String, Schema.Json)
					)(write);
					const validator = new Validator(schema, '2020-12', false);
					const t = yield* TestWorkspace;
					expect(
						validator.validate({
							acts: { 'applications.create': [{ opening: OPEN, name: 'Ada' }] },
							issued_at: t.clock.now()
						}).valid
					).toBe(true);
					expect(
						validator.validate({
							callable: 'applications.create',
							input: [{ opening: OPEN, name: 'Ada' }],
							issued_at: t.clock.now()
						}).valid
					).toBe(false);
					expect(
						validator.validate({
							acts: { 'applications.create': [{ opening: OPEN, name: 42 }] },
							issued_at: t.clock.now()
						}).valid
					).toBe(false);
					// a read it describes is one the workspace answers, and a read it refuses is not
					const described = yield* Schema.decodeUnknownEffect(
						Schema.Struct({
							paths: Schema.Struct({
								'/__fuselage/q': Schema.Struct({
									post: Schema.Struct({
										requestBody: Schema.Struct({
											content: Schema.Struct({
												'application/json': Schema.Struct({
													schema: Schema.Record(Schema.String, Schema.Json)
												})
											})
										})
									})
								})
							})
						})
					)(r.body);
					const q = new Validator(
						described.paths['/__fuselage/q'].post.requestBody.content['application/json'].schema,
						'2020-12',
						false
					);
					for (const [read, answers] of [
						[{ m: 'query', a: ['openings', { name: 'default' }] }, true],
						[
							{
								m: 'query',
								a: ['applications', { name: 'default', where: { name: { eq: 'Ada' } }, limit: 5 }]
							},
							true
						],
						[{ m: 'query', a: ['openings', { name: 'public' }] }, true],
						[{ m: 'aggregate', a: ['openings', { count: true }] }, true],
						[{ m: 'history', a: ['openings', OPEN] }, true],
						[{ m: 'query', a: ['openings'] }, false],
						[{ m: 'query', a: ['ghosts', { name: 'default' }] }, false],
						[{ m: 'query', a: ['openings', { name: 'secret' }] }, false],
						[{ m: 'query', a: ['openings', { name: 'default', omit: 'title' }] }, false],
						[{ m: 'query', a: ['openings', { name: 'default', limit: 0 }] }, false]
					] as const) {
						expect([read, q.validate({ reads: [read] }).valid]).toEqual([read, answers]);
						const answered = yield* call(admin, 'POST', '/__fuselage/q', { reads: [read] });
						expect([read, answered.status === 200]).toEqual([read, answers]);
					}
					expect((yield* call(jar(), 'GET', '/__fuselage/openapi.json')).status).toBe(401);
				})
		);

		it.effect(
			'an administrator invites a member into a team; the invitee signs in and sees only their apps, no settings',
			() =>
				Effect.gen(function* () {
					const teamId = 'Sales';
					expect(
						(yield* call(admin, 'POST', '/__fuselage/shell/settings', {
							op: 'invite',
							input: { email: 'rep@acme.example', team: teamId }
						})).status
					).toBe(200);
					expect(
						(yield* call(admin, 'POST', '/__fuselage/shell/settings', {
							op: 'invite',
							input: { email: 42 }
						})).body?.error?.code
					).toBe('invalid');
					const s = yield* (yield* api(admin)).settings();
					expect(s.invitations).toMatchObject([{ email: 'rep@acme.example', status: 'open' }]);
					rep = yield* signIn('rep@acme.example');
					const b = yield* bootValue(rep);
					if (b.actor === null || b.actor.kind !== 'member')
						throw new Error('representative boot has no member');
					repId = b.actor.id;
					expect(b).toMatchObject({
						admin: false,
						surfaces: { settings: false, inbox: true, studio: true }
					});
					expect(b.nav.map((n) => n.name)).toEqual(['sales']);
					expect(Object.keys(b.catalog).sort()).toEqual([
						'openings',
						'sys_team',
						'sys_user',
						'sys_workspace'
					]); // the kernel directories + workspace display name
					expect((yield* call(rep, 'GET', '/__fuselage/shell/settings')).status).toBe(403);
					expect(
						(yield* call(rep, 'POST', '/__fuselage/shell/settings', {
							op: 'setSignup',
							input: { open: false }
						})).status
					).toBe(403);
				})
		);

		it.effect(
			'a shell showing host surfaces refreshes their counts with its metadata; no other asks the host',
			() =>
				Effect.gen(function* () {
					const shell = yield* api(admin);
					const surface = { key: 'fixes', label: 'Fixes', icon: 'lucide:wrench', segment: 'fixes' };
					expect((yield* shell.boot()).host_surfaces).toEqual([{ ...surface, badge: 2 }]);
					surfaceReads.length = 0;
					expect((yield* shell.meta()).host_surfaces).toBeUndefined();
					expect((yield* (yield* api(jar())).meta(true)).host_surfaces).toBeUndefined();
					expect(surfaceReads).toEqual([]);
					waitingFixes = 1;
					expect((yield* shell.meta(true)).host_surfaces).toEqual([{ ...surface, badge: 1 }]);
					expect((yield* (yield* api(rep)).boot()).host_surfaces).toBeUndefined();
				})
		);

		it.effect('a shell write states the booted contract and the act accepts it', () =>
			Effect.gen(function* () {
				const shell = yield* api(admin);
				yield* shell.boot();
				expect(yield* shell.mark_all_notices_read()).toMatchObject({ kind: 'committed' });
			})
		);

		it.effect('preview-as is admin-only and clears the administrator flag', () =>
			Effect.gen(function* () {
				expect(
					(yield* call(rep, 'POST', '/__fuselage/shell/preview', { user: repId })).status
				).toBe(403);
				expect(
					(yield* call(admin, 'POST', '/__fuselage/shell/preview', { user: repId })).status
				).toBe(204);
				const b = yield* bootValue(admin);
				expect(b).toMatchObject({
					admin: false,
					preview: { user: repId },
					surfaces: { settings: false }
				});
				expect((yield* call(admin, 'GET', '/__fuselage/shell/settings')).status).toBe(403);
				expect(
					(yield* call(admin, 'POST', '/__fuselage/shell/preview', { user: null })).status
				).toBe(204);
				expect(yield* bootValue(admin)).toMatchObject({ admin: true, preview: null });
			})
		);

		it.effect(
			'direct impersonation retains the target grants and can only start from a real admin',
			() =>
				Effect.gen(function* () {
					const own = yield* bootValue(admin);
					if (own.actor?.kind !== 'member') throw new Error('Missing admin member');
					expect(
						(yield* call(rep, 'POST', '/__fuselage/shell/preview', {
							user: own.actor.id,
							impersonate: true
						})).status
					).toBe(403);
					expect(
						(yield* call(admin, 'POST', '/__fuselage/shell/preview', {
							user: own.actor.id,
							impersonate: true
						})).status
					).toBe(204);
					expect(yield* bootValue(admin)).toMatchObject({
						admin: true,
						preview: { user: own.actor.id, by: own.actor.id, impersonate: true }
					});
					expect(
						(yield* call(admin, 'POST', '/__fuselage/shell/preview', {
							user: repId,
							impersonate: true
						})).status
					).toBe(204);
					expect(yield* bootValue(admin)).toMatchObject({
						admin: false,
						preview: { user: repId, by: own.actor.id, impersonate: true }
					});
					expect(
						(yield* call(admin, 'POST', '/__fuselage/shell/preview', { user: null })).status
					).toBe(204);
					expect(yield* bootValue(admin)).toMatchObject({ admin: true, preview: null });
				})
		);

		it.effect('a team preview names the team by its declared name for the banner', () =>
			Effect.gen(function* () {
				expect(
					(yield* call(admin, 'POST', '/__fuselage/shell/preview', { team: 'Finance' })).status
				).toBe(204);
				expect(yield* bootValue(admin)).toMatchObject({
					preview: { team: 'Finance', name: 'Finance desk' }
				});
				expect(
					(yield* call(admin, 'POST', '/__fuselage/shell/preview', { team: null })).status
				).toBe(204);
			})
		);

		it.effect(
			'the workspace log reads the host log through its query; admin-only; a malformed bound is refused',
			() =>
				Effect.gen(function* () {
					const t = yield* TestWorkspace;
					t.fakes.logs.splice(0);
					for (const [i, severity] of (['info', 'error'] as const).entries())
						t.fakes.logs.push({
							id: String(i + 1),
							at: `2026-09-25T00:00:0${i}.000Z`,
							severity,
							event: 'act.settled',
							invocation: `i${i}`,
							run: null,
							conversation: null,
							turn: null,
							attributes: { n: i }
						});
					const ns = (q: Json) =>
						call(admin, 'POST', '/__fuselage/shell/logs/query', q).pipe(
							Effect.flatMap((reply) =>
								Schema.decodeUnknownEffect(
									Schema.Struct({
										rows: Schema.Array(
											Schema.Struct({ attributes: Schema.Struct({ n: Schema.Number }) })
										)
									})
								)(reply.body?.value)
							),
							Effect.map(({ rows }) => rows.map((r) => r.attributes.n))
						);
					expect(yield* ns({})).toEqual([1, 0]);
					expect(yield* ns({ level: 'error' })).toEqual([1]);
					expect(
						(yield* call(admin, 'POST', '/__fuselage/shell/logs/query', { since: 'soon' })).status
					).toBe(400);
					expect((yield* call(rep, 'POST', '/__fuselage/shell/logs/query', {})).status).toBe(403);
				})
		);

		it.effect(
			'Studio runs over the host port for staff members; ops are checked at the boundary',
			() =>
				Effect.gen(function* () {
					expect(
						(yield* call(admin, 'POST', '/__fuselage/shell/studio', {
							op: { op: 'rollback', commit: 'c1' }
						})).status
					).toBe(200);
					expect(studioOps).toEqual([{ op: 'rollback', commit: 'c1' }]);
					expect(
						(yield* call(admin, 'POST', '/__fuselage/shell/studio', {
							op: { op: 'save', expected: 'c2', files: { '../../etc': 'x' } }
						})).status
					).toBe(422);
					const stale = yield* call(admin, 'POST', '/__fuselage/shell/studio', {
						op: { op: 'save', expected: 'c1', files: { 'src/a.ts': 'y' } }
					});
					expect([stale.status, stale.body?.error?.code]).toEqual([409, 'conflict']);
					// a staff member opens Studio too; the host's metering is an administrator's
					expect((yield* call(rep, 'GET', '/__fuselage/shell/studio')).status).toBe(200);
					expect(
						(yield* call(rep, 'GET', '/__fuselage/shell/studio/inspect?range=24h&view=telemetry'))
							.status
					).toBe(403);
					const inspected = yield* call(
						admin,
						'GET',
						'/__fuselage/shell/studio/inspect?range=24h&view=telemetry'
					);
					expect(inspected.status).toBe(200);
					expect(inspected.body?.value).toMatchObject({
						usage: [
							{
								title: 'Memory held',
								lines: [
									{
										label: 'Memory',
										points: [
											{ at: 0, value: null },
											{ at: 1, value: 512 }
										]
									}
								]
							}
						]
					});
					expect(inspectionScopes).toEqual([{ range: '24h', view: 'telemetry' }]);
					expect(
						(yield* call(admin, 'GET', '/__fuselage/shell/studio/inspect?range=forever')).status
					).toBe(422);
				})
		);

		it.effect(
			'an administrator edits the branding through the host port; a member cannot, and a malformed body is refused (L-COL-199)',
			() =>
				Effect.gen(function* () {
					const logo = 'data:image/png;base64,iVBORw0KGgo=';
					const setRes = yield* call(admin, 'POST', '/__fuselage/shell/organization', { logo });
					expect(setRes.status).toBe(200);
					expect(setRes.body?.value).toEqual({ logo });
					const clearRes = yield* call(admin, 'POST', '/__fuselage/shell/organization', {
						logo: null
					});
					expect(clearRes.status).toBe(200);
					expect(clearRes.body?.value).toEqual({ logo: null });
					expect(branded).toEqual([{ logo }, { logo: null }]);
					expect(
						(yield* call(admin, 'POST', '/__fuselage/shell/organization', { logo: 7 })).status
					).toBe(400);
					expect(
						(yield* call(rep, 'POST', '/__fuselage/shell/organization', { logo: null })).status
					).toBe(403);
					expect(branded).toHaveLength(2);
				})
		);

		it.effect('answers a repeated or trailing slash with one 308 to the canonical path', () =>
			Effect.gen(function* () {
				for (const [path, canonical] of [
					['/inbox/', '/inbox'],
					['//inbox', '/inbox'],
					['/sign-in/?next=%2F', '/sign-in?next=%2F'],
					['/__fuselage/session/methods/', '/__fuselage/session/methods'],
					['/app//hr/', '/app/hr']
				] as const) {
					const res = yield* handle(new Request(`${ORIGIN}${path}`));
					expect(res.status).toBe(308);
					expect(res.headers.get('location')).toBe(`${ORIGIN}${canonical}`);
				}
				for (const path of ['/', '/inbox', '/manifest.webmanifest'])
					expect((yield* handle(new Request(`${ORIGIN}${path}`))).status).not.toBe(308);
			})
		);
		it.effect('serves the PWA manifest from the configured origin, never the Host header', () =>
			Effect.gen(function* () {
				const res = yield* handle(
					new Request('https://evil.example/manifest.webmanifest', {
						headers: { host: 'evil.example' }
					})
				);
				expect(yield* responseJson(res)).toMatchObject({
					id: 'acme',
					name: 'Acme',
					scope: `${ORIGIN}/`,
					start_url: `${ORIGIN}/`
				});
			})
		);
	});

	describe('visitor pages', () => {
		const V = { 'Fuselage-App': 'careers' };

		it.effect(
			'mints the visitor cookie, boots only the public app, and runs every request as its visitor',
			() =>
				Effect.gen(function* () {
					const j = jar();
					const b = yield* bootValue(j, 'careers');
					expect(j.has('__Host-fuselage-visitor')).toBe(true);
					expect(b).toMatchObject({
						actor: { kind: 'visitor', app: 'careers' },
						visitor: { app: 'careers', site_key: 'dev' },
						surfaces: { inbox: false, agent: false }
					});
					// the views read the query the visitor holds: its fields
					expect(b.catalog['openings']?.fields).toEqual({ title: { kind: 'text' } });
					expect(b.catalog['openings']?.query).toBe('public');
					expect(b.catalog['applications']?.create).toEqual({ columns: ['opening', 'name'] });
					expect(b.nav.map((n) => n.name)).toEqual(['careers']);
					// the query's grant scopes the rows; the query fixes the fields
					const request = yield* call(
						j,
						'POST',
						'/__fuselage/q',
						{ reads: [{ m: 'view', a: [{ openings: { query: 'public', fields: ['title'] } }] }] },
						V
					);
					expect(request.status).toBe(200);
					expect(
						(yield* Schema.decodeUnknownEffect(
							Schema.Struct({
								openings: Schema.Struct({
									rows: Schema.Array(Schema.Struct({ title: Schema.String }))
								})
							})
						)(request.body?.answers?.[0])).openings.rows.map((r) => r.title)
					).toEqual(['Engineer']);
					expect(
						(yield* call(
							j,
							'POST',
							'/__fuselage/q',
							{ reads: [{ m: 'view', a: [{ openings: {}, applications: {} }] }] },
							V
						)).status
					).toBe(403);
					expect(
						(yield* call(
							j,
							'POST',
							'/__fuselage/q',
							{ reads: [{ m: 'aggregate', a: ['openings', { count: true }] }] },
							V
						)).status
					).toBe(403);
					expect(
						(yield* call(
							j,
							'POST',
							'/__fuselage/q',
							{ reads: [{ m: 'view', a: [{ applications: {} }] }] },
							V
						)).status
					).toBe(403);
					expect((yield* call(j, 'GET', '/__fuselage/live', undefined, V)).status).toBe(403);
					expect((yield* call(j, 'GET', '/__fuselage/shell/inbox', undefined, V)).status).toBe(403);
				})
		);

		it.effect('a signed-in admin on a public page is still the visitor', () =>
			Effect.gen(function* () {
				expect(
					(yield* call(
						admin,
						'POST',
						'/__fuselage/q',
						{ reads: [{ m: 'view', a: [{ applications: {} }] }] },
						V
					)).status
				).toBe(403);
			})
		);

		it.effect(
			'a stranger’s code needs the check, wherever the request claims to come from; a member’s does not',
			() =>
				Effect.gen(function* () {
					const code = (address: string, token?: string) =>
						call(
							jar(),
							'POST',
							'/__fuselage/session/code',
							{ address },
							token === undefined ? {} : { 'Fuselage-Challenge': token }
						);
					expect((yield* code('stranger@acme.example')).status).toBe(403);
					expect((yield* code('stranger@acme.example', 'forged')).status).toBe(403);
					expect((yield* code('stranger@acme.example', 'dev-pass')).status).toBe(200);
					expect((yield* code('boss@acme.example')).status).toBe(200);
					expect(
						(yield* call(jar(), 'GET', '/__fuselage/session/methods')).body?.['value']
					).toMatchObject({ signup: [] });
				})
		);
		it.effect(
			'applies with a fresh Turnstile token; without one, or with a bad one, the act is refused before decode',
			() =>
				Effect.gen(function* () {
					const t = yield* TestWorkspace;
					const j = jar();
					yield* boot(j, 'careers');
					const apply = (token?: string) =>
						call(
							j,
							'POST',
							'/__fuselage/act',
							{
								acts: { 'applications.create': [{ opening: OPEN, name: 'Ada' }] },
								issued_at: t.clock.now()
							},
							{
								...V,
								'Idempotency-Key': crypto.randomUUID(),
								...(token === undefined ? {} : { 'Fuselage-Challenge': token })
							}
						);
					expect((yield* apply()).status).toBe(403);
					expect((yield* apply('forged')).status).toBe(403);
					const ok = yield* apply('dev-pass');
					expect(ok.status).toBe(200);
					expect(ok.body?.['outcome']).toMatchObject({ kind: 'committed' });
					expect(
						(yield* call(
							j,
							'POST',
							'/__fuselage/act',
							{
								acts: { 'openings.update': [{ target: { id: OPEN, revision: 1 }, set: {} }] },
								issued_at: t.clock.now()
							},
							{ ...V, 'Idempotency-Key': crypto.randomUUID(), 'Fuselage-Challenge': 'dev-pass' }
						)).status
					).toBe(403);
				})
		);
	});

	describe('kiosks (standalone surfaces running as their assigned policies)', () => {
		const K = (kiosk: string) => ({ 'Fuselage-Kiosk': kiosk });
		const read = (j: Jar, model: string, headers: Record<string, string> = {}, query?: string) =>
			call(
				j,
				'POST',
				'/__fuselage/q',
				{ reads: [{ m: 'view', a: [{ [model]: query === undefined ? {} : { query } }] }] },
				headers
			);
		const act = (
			j: Jar,
			acts: Readonly<Record<string, Json>>,
			headers: Record<string, string> = {}
		) =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				return yield* call(
					j,
					'POST',
					'/__fuselage/act',
					{ acts, issued_at: t.clock.now() },
					{ 'Idempotency-Key': crypto.randomUUID(), ...headers }
				);
			});

		it.effect(
			'boots a public kiosk without sign-in; members kiosks need sign-in, unknown ones 404',
			() =>
				Effect.gen(function* () {
					const j = jar();
					const { status, boot: b } = yield* boot(j, undefined, 'lobby');
					if (b === null) throw new Error('lobby boot refused');
					expect(status).toBe(200);
					expect(j.has('__Host-fuselage-visitor')).toBe(true);
					expect(b).toMatchObject({
						actor: { kind: 'visitor', app: 'lobby' },
						admin: false,
						visitor: { app: 'lobby', site_key: 'dev' }
					});
					expect(b.catalog['openings']?.fields).toEqual({ title: { kind: 'text' } });
					expect(b.kiosks.map((k) => k.name)).toContain('lobby');
					expect((yield* boot(jar(), undefined, 'desk')).status).toBe(401);
					expect((yield* boot(jar(), undefined, 'nope')).status).toBe(404);
					expect((yield* boot(rep, undefined, 'vault')).status).toBe(403);
					// the member boot catalog is cut to what the kiosk may read (plus the member and team directories and workspace display name)
					expect(Object.keys((yield* bootValue(rep, undefined, 'desk')).catalog).sort()).toEqual([
						'applications',
						'openings',
						'sys_team',
						'sys_user',
						'sys_workspace'
					]);
				})
		);

		it.effect(
			'runs every kiosk request as the assigned policies, never the caller — public or admin alike',
			() =>
				Effect.gen(function* () {
					const j = jar();
					yield* boot(j, undefined, 'lobby');
					// no sign-in, no requestor policy: the kiosk policy answers
					const rows = (jj: Jar, headers: Record<string, string>, query?: string) =>
						read(jj, 'openings', headers, query).pipe(
							Effect.flatMap((reply) =>
								Schema.decodeUnknownEffect(
									Schema.Struct({
										openings: Schema.Struct({
											rows: Schema.Array(Schema.Record(Schema.String, Schema.Json))
										})
									})
								)(reply.body?.answers?.[0])
							),
							Effect.map((answer) => answer.openings.rows)
						);
					expect((yield* read(jar(), 'openings')).status).toBe(401);
					expect((yield* read(j, 'openings', K('nope'))).status).toBe(403);
					expect(yield* rows(j, K('lobby'), 'public')).toEqual([
						expect.objectContaining({ title: 'Engineer' })
					]);
					expect((yield* rows(j, K('lobby'), 'public'))[0]).not.toHaveProperty('status');
					// the kiosk holds no `default` grant
					expect((yield* read(j, 'openings', K('lobby'))).status).toBe(403);
					// the kiosk creates through its own grant, and nothing beyond it
					expect(
						(yield* act(j, { 'applications.create': [{ opening: OPEN, name: 'Kay' }] }, K('lobby')))
							.body?.['outcome']
					).toMatchObject({ kind: 'committed' });
					expect(
						(yield* act(j, { 'openings.create': [{ title: 'Nope' }] }, K('lobby'))).status
					).toBe(403);
					// a member's broader grants are replaced inside, not joined — and no admin bypass applies
					expect((yield* rows(rep, {})).map((r) => r['status'])).toEqual(['open']);
					const desk = (yield* rows(rep, K('desk'), 'public'))[0];
					expect(desk).toMatchObject({ title: 'Engineer' });
					expect(desk).not.toHaveProperty('status');
					expect((yield* rows(admin, K('desk'), 'public'))[0]).not.toHaveProperty('status');
					expect((yield* read(rep, 'openings', K('desk'))).status).toBe(403);
					expect((yield* read(admin, 'openings', K('desk'))).status).toBe(403);
					expect((yield* read(rep, 'openings', K('vault'))).status).toBe(403);
				})
		);

		it.effect('a kiosk visitor streams live reads but registers nothing beyond them', () =>
			Effect.gen(function* () {
				const j = jar();
				yield* boot(j, undefined, 'lobby');
				const cookie = [...j].map(([k, v]) => `${k}=${v}`).join('; ');
				const stream = yield* handle(
					new Request(`${ORIGIN}/__fuselage/live?kiosk=lobby`, { headers: { cookie } })
				);
				expect(stream.headers.get('content-type')).toBe('text/event-stream');
				if (stream.body === null) throw new Error('live stream has no body');
				const reader = stream.body.getReader();
				expect(
					new TextDecoder().decode(
						(yield* Effect.tryPromise({
							try: () => reader.read(),
							catch: (error) => new KitInvalid({ message: String(error) })
						})).value
					)
				).toContain('"hello"');
				yield* Effect.tryPromise({
					try: () => reader.cancel(),
					catch: (error) => new KitInvalid({ message: String(error) })
				});
				// an app visitor's stream stays shut
				const v = jar();
				yield* boot(v, 'careers');
				expect(
					(yield* call(v, 'GET', '/__fuselage/live', undefined, { 'Fuselage-App': 'careers' }))
						.status
				).toBe(403);
			})
		);

		it.effect('signs out: the session row goes and the cookie is cleared', () =>
			Effect.gen(function* () {
				expect((yield* call(rep, 'POST', '/__fuselage/session/signout')).status).toBe(204);
				expect(rep.has('__Host-fuselage-session')).toBe(false);
				expect((yield* boot(rep)).status).toBe(401);
			})
		);
	});
});

it.effect('shell_api.act states the contract the shell booted against in Fuselage-Contract', () =>
	Effect.gen(function* () {
		const stated: (string | null)[] = [];
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const request = new Request(
				input instanceof Request ? input : new URL(String(input), ORIGIN),
				init
			);
			const path = new URL(request.url).pathname;
			if (path === SHELL)
				return Response.json({
					value: {
						workspace: { name: 'Acme', locale: 'en', tz: 'UTC' },
						actor: null,
						policies: [],
						name: null,
						admin: false,
						preview: null,
						nav: [],
						surfaces: { inbox: false, runs: false, settings: false, agent: false, studio: false },
						kiosks: [],
						startable: [],
						envoys: {},
						search: [],
						push: null,
						visitor: null,
						catalog: {},
						automations: {},
						read_catalog: { models: {}, queries: {} },
						operation_outputs: { automations: {} },
						contract: 'booted'
					} satisfies ShellBoot
				});
			if (path === PATHS.act) stated.push(request.headers.get(HEADERS.contract));
			return Response.json({ outcome: { kind: 'committed', output: null, records: [] }, v: 0 });
		};
		const api = shell_api(fetch, { base: ORIGIN });
		yield* api.boot();
		expect(yield* api.mark_all_notices_read()).toMatchObject({ kind: 'committed' });
		expect(stated).toEqual(['booted']);
	})
);
