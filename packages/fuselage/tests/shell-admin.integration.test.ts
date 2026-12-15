import { with_envoys } from './support/envoys.ts';
// The shell host's administration surface over HTTP on PGlite: the environment badge and host notice in the boot,
// `access.explain`, member handles, invitation resend, API keys and team membership.
import { expect, layer } from '@effect/vitest';
import { Context, Effect, FiberSet, Layer, Result, Schema } from 'effect';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { shell_api } from '../src/shell/runtime.ts';
import { founder_bootstrap } from '../src/engine/identity/session.ts';
import { HostIdentity } from '../src/engine/services.ts';
import { KitInvalid, TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import type { Json } from '../src/decl/values.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = { sales: { name: 'Sales', policies: ['rep'] } };

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: {
			tz: 'UTC',
			locale: 'en',
			apps: ['sales'],
			connections: [
				{
					type: 'whatsapp',
					title: 'Sales WhatsApp',
					description: 'Syncs customer WhatsApp chats.'
				},
				{
					type: 'email',
					title: 'Sales Inbox',
					description: 'Syncs customer emails.'
				}
			]
		},
		models: {
			openings: {
				description: 'Roles',
				record_label: 'record.title',
				fields: { title: { kind: 'text' } }
			}
		},
		relationships: {},
		exposures: { openings: { outputs: { default: { openings: { fields: 'all' } } } } },
		integrations: {
			erp: { description: 'ERP webhook', driver: 'http' }
		},
		policies: {
			rep: {
				description: 'Rep',
				capabilities: { apps: ['sales'] },
				grants: { openings: { outputs: { default: {} } } }
			}
		},
		apps: {
			sales: { title: 'Sales', description: 'd', icon: 'i', pages: { deals: { title: 'Deals' } } }
		},
		automations: {},

		mcp: {},
		custom_fields: {},
		agent: { skills: {} }
	})
);
const serviceEnvoy = '0199a000-0000-7000-8000-0000000000e1';
const runtimeEnvoys = [
	{
		id: serviceEnvoy,
		name: 'Source desk',
		audience: 'private',
		policies: ['rep'],
		task: 'Answer about openings.'
	}
] as const;

const ORIGIN = 'https://acme.example';
type Jar = Map<string, string>;
const cookieOf = (j: Jar) => [...j].map(([k, v]) => `${k}=${v}`).join('; ');
const readText = (res: Response) =>
	Effect.tryPromise({
		try: () => res.text(),
		catch: (error) => new KitInvalid({ message: String(error) })
	});
const Reply = Schema.Struct({
	value: Schema.optionalKey(Schema.Unknown),
	error: Schema.optionalKey(Schema.Struct({ code: Schema.String }))
});
const call = (j: Jar, method: string, path: string, body?: unknown) =>
	Effect.gen(function* () {
		const t = yield* TestWorkspace;
		yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
		const cookie = cookieOf(j);
		const res = yield* t.handle(
			new Request(`${ORIGIN}${path}`, {
				method,
				headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
				...(body === undefined ? {} : { body: JSON.stringify(body) })
			}),
			{ address: '203.0.113.9' }
		);
		for (const c of res.headers.getSetCookie()) {
			const pair = c.split(';')[0];
			if (pair === undefined) throw new Error('Set-Cookie has no name');
			const eq = pair.indexOf('='),
				k = pair.slice(0, eq),
				v = pair.slice(eq + 1);
			if (eq < 1) throw new Error('Set-Cookie has no value');
			if (/Max-Age=0/.test(c)) j.delete(k);
			else j.set(k, v);
		}
		const text = yield* readText(res);
		return {
			status: res.status,
			body:
				text === '' ? null : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Reply))(text)
		};
	});
const signIn = (email: string) =>
	Effect.gen(function* () {
		const j: Jar = new Map();
		yield* call(j, 'POST', '/__fuselage/session/code', { address: email });
		expect(
			(yield* call(j, 'POST', '/__fuselage/session/verify', { address: email, code: '123456' }))
				.status
		).toBe(200);
		return j;
	});
const op = (j: Jar, name: string, input: unknown) =>
	call(j, 'POST', '/__fuselage/shell/settings', { op: name, input });
const api = (j: Jar) =>
	Effect.gen(function* () {
		const t = yield* TestWorkspace,
			run = yield* FiberSet.makeRuntimePromise<never>();
		const fetch: typeof globalThis.fetch = (input, init) => {
			const request = new Request(
				input instanceof Request ? input : new URL(String(input), ORIGIN),
				init
			);
			request.headers.set('cookie', cookieOf(j));
			return run(t.handle(request, { address: '203.0.113.9' }), { signal: request.signal });
		};
		return shell_api(fetch, { base: ORIGIN });
	});
const settings = (j: Jar) => api(j).pipe(Effect.flatMap((host) => host.settings()));
const boot = (j: Jar) => api(j).pipe(Effect.flatMap((host) => host.boot()));
const workspace = Layer.effectContext(
	Effect.gen(function* () {
		const context = yield* Layer.build(
			with_envoys(
				TestWorkspace.layer({
					manifest,
					host: {
						public_url: ORIGIN,
						workspace: () => ({ name: 'Acme', handle: 'acme' }),
						environment: 'staging',
						notice: async (a) =>
							a.admin
								? {
										text: 'Your trial ends in 3 days.',
										tone: 'warning',
										link: { href: '/billing', action: 'Upgrade' }
									}
								: null
					}
				}),
				runtimeEnvoys
			)
		);
		yield* founder_bootstrap(Context.get(context, HostIdentity), 'boss@acme.example');
		return context;
	})
);

layer(workspace)('shell administration', (it) => {
	let admin: Jar = new Map(),
		rep: Jar = new Map(),
		repId = '';
	const teamId = 'sales';

	it.effect('the boot carries the environment badge and the host notice for whom it applies', () =>
		Effect.gen(function* () {
			admin = yield* signIn('boss@acme.example');
			const b = yield* boot(admin);
			expect(b.workspace.environment).toBe('staging');
			expect(b.notice).toEqual({
				text: 'Your trial ends in 3 days.',
				tone: 'warning',
				link: { href: '/billing', action: 'Upgrade' }
			});
			yield* op(admin, 'invite', { email: 'rep@acme.example', team: teamId });
			rep = yield* signIn('rep@acme.example');
			expect((yield* boot(rep)).notice).toBeUndefined();
		})
	);

	it.effect(
		'explain answers the caller’s own grants; another member’s or team’s only for an administrator',
		() =>
			Effect.gen(function* () {
				const own = yield* Schema.decodeUnknownEffect(
					Schema.Struct({
						policies: Schema.Array(Schema.String),
						admin: Schema.Boolean,
						models: Schema.Record(Schema.String, Schema.Unknown),
						capabilities: Schema.Unknown,
						key: Schema.optionalKey(Schema.String)
					})
				)((yield* call(rep, 'GET', '/__fuselage/shell/explain')).body?.value);
				expect(own).toMatchObject({
					policies: ['rep'],
					admin: false,
					capabilities: { apps: ['sales'] }
				});
				expect(own.models).toHaveProperty('openings');
				expect(own.key).toBeUndefined();
				expect((yield* call(rep, 'GET', `/__fuselage/shell/explain?team=${teamId}`)).status).toBe(
					403
				);
				expect(
					(yield* call(admin, 'GET', `/__fuselage/shell/explain?team=${teamId}`)).body?.value
				).toMatchObject({ policies: ['rep'], admin: false });
				expect((yield* call(admin, 'GET', '/__fuselage/shell/explain?team=nope')).status).toBe(404);
			})
	);

	it.effect(
		"an administrator sets a member's mobile number (international form) and Telegram handle; audited; nobody else may",
		() =>
			Effect.gen(function* () {
				const id = (yield* settings(admin)).members.find(
					(u) => u['email'] === 'rep@acme.example'
				)?.['id'];
				if (typeof id !== 'string') throw new Error('representative member missing');
				repId = id;
				expect((yield* op(rep, 'setHandles', { id, phone: '+6581234567' })).status).toBe(403);
				expect((yield* op(admin, 'setHandles', { id, phone: '81234567' })).body?.error?.code).toBe(
					'check'
				);
				expect(
					(yield* op(admin, 'setHandles', { id, phone: '+65 8123 4567', telegram: '@Rep_Tg' }))
						.status
				).toBe(200);
				const s = yield* settings(admin);
				expect(s.members.find((u) => u['id'] === id)).toMatchObject({
					phone: '+6581234567',
					telegram: 'Rep_Tg'
				});
				const history = yield* (yield* TestWorkspace).db.read([
					{
						text: "SELECT collection AS model, record::text AS record, op FROM fus_history WHERE collection = 'sys_user'",
						params: []
					}
				]);
				expect(history[0]?.rows).toContainEqual(
					expect.objectContaining({ model: 'sys_user', record: id, op: 'update' })
				);
				const boss = s.members.find((u) => u['email'] === 'boss@acme.example')?.['id'];
				if (typeof boss !== 'string') throw new Error('founder member missing');
				expect(
					(yield* op(admin, 'setHandles', { id: boss, phone: '+6581234567' })).body?.error?.code
				).toBe('check'); // another member's number
				expect((yield* op(admin, 'setHandles', { id, telegram: null })).status).toBe(200); // a key left out keeps its value
				expect((yield* settings(admin)).members.find((u) => u['id'] === id)).toMatchObject({
					phone: '+6581234567',
					telegram: null
				});
				// Slack and Discord ids: a direct message's address, checked for their shape
				expect((yield* op(admin, 'setHandles', { id, slack: 'not an id' })).body?.error?.code).toBe(
					'check'
				);
				expect((yield* op(admin, 'setHandles', { id, discord: '@rep' })).body?.error?.code).toBe(
					'check'
				);
				expect(
					(yield* op(admin, 'setHandles', {
						id,
						slack: '@u07abc123',
						discord: '123456789012345678'
					})).status
				).toBe(200);
				expect((yield* settings(admin)).members.find((u) => u['id'] === id)).toMatchObject({
					telegram: null,
					slack: 'U07ABC123',
					discord: '123456789012345678'
				});
			})
	);

	it.effect('an invitation resends to its address', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace;
			const inv = yield* op(admin, 'invite', { email: 'later@acme.example' });
			const invId = (yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(
				inv.body?.value
			)).id;
			const sent = t.fakes.sent.length;
			expect((yield* op(admin, 'resendInvitation', { id: invId })).status).toBe(200);
			expect(t.fakes.sent.slice(sent)).toMatchObject([{ to: 'later@acme.example' }]);
		})
	);

	it.effect('a request an API key signs shows as its last use', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace;
			const issued = yield* op(admin, 'issueKey', { name: 'Used', team: teamId });
			const { id, key } = yield* Schema.decodeUnknownEffect(
				Schema.Struct({ id: Schema.String, key: Schema.String })
			)(issued.body?.value);
			const used = settings(admin).pipe(
				Effect.map(({ keys }) => keys.find((one) => one['id'] === id)?.['last_used_at'] ?? null)
			);
			expect(yield* used).toBeNull();
			const answer = yield* t.handle(
				new Request(`${ORIGIN}/__fuselage/q`, {
					method: 'POST',
					headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
					body: JSON.stringify({ reads: [] })
				})
			);
			expect(answer.status).toBe(200);
			// the record follows the answer
			expect(yield* used.pipe(Effect.repeat({ until: (at) => at !== null, times: 100 }))).toEqual(
				expect.any(String)
			);
		})
	);

	it.effect('an API key selects a team and rejects one that is not on file', () =>
		Effect.gen(function* () {
			expect(
				(yield* op(admin, 'issueKey', { name: 'Bad', team: 'undeclared' })).body?.error?.code
			).toBe('not_found');
			expect(
				(yield* op(admin, 'issueKey', { name: 'Forged', policies: ['rep'] })).body?.error?.code
			).toBe('invalid');
			expect((yield* op(admin, 'issueKey', { name: 'CI', team: teamId })).status).toBe(200);
			expect((yield* settings(admin)).keys).toContainEqual(
				expect.objectContaining({ name: 'CI', team: teamId })
			);
		})
	);

	it.effect(
		'administrators change member membership only among authored teams; access follows the current source assignment',
		() =>
			Effect.gen(function* () {
				const id = repId;
				expect((yield* op(rep, 'assign_team', { id, team: null })).status).toBe(403);
				expect(
					(yield* op(admin, 'assign_team', { id, team: 'undeclared' })).body?.error?.code
				).toBe('not_found');
				expect((yield* op(admin, 'assign_team', { id, team: null })).status).toBe(200);
				expect((yield* boot(rep)).nav).toEqual([]);
				expect((yield* op(admin, 'assign_team', { id, team: teamId })).status).toBe(200);
				expect((yield* boot(rep)).nav.map((node) => node.name)).toEqual(['sales']);
			})
	);

	it.effect(
		'an administrator lists teams, creates one and changes its policies; a member is refused the write',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const teams = settings(admin).pipe(Effect.map((s) => s.teams));
				expect(yield* teams).toContainEqual({
					id: teamId,
					name: 'Sales',
					parent: null,
					policies: ['rep']
				});
				const boss = yield* t.as(yield* t.sign_in('boss@acme.example'));
				// the generic acts, as the Teams form sends them
				const create: Readonly<Record<string, Json>> = {
					'sys_team.create': [{ name: 'Field', parent: teamId, policies: [] }]
				};
				const [made] = (yield* boss.act(create)).records;
				if (made === undefined) throw new Error('expected one team');
				const update: Readonly<Record<string, Json>> = {
					'sys_team.update': [
						{ target: { id: made.id, revision: made.revision }, set: { policies: ['rep'] } }
					]
				};
				yield* boss.act(update);
				expect(yield* teams).toContainEqual({
					id: made.id,
					name: 'Field',
					parent: teamId,
					policies: ['rep']
				});
				const member = yield* t.as(yield* t.sign_in('rep@acme.example'));
				const refused = yield* Effect.exit(member.act({ 'sys_team.create': [{ name: 'Mine' }] }));
				expect(refused._tag).toBe('Failure');
				expect((yield* teams).map((team) => team.name)).not.toContain('Mine');
			})
	);

	it.effect(
		'settings marks only workspace-declared connections and custom definitions as declared',
		() =>
			Effect.gen(function* () {
				const s = yield* settings(admin);
				expect(s.integrations.filter((d) => d.declared).map((d) => d.name)).toEqual([
					'email',
					'erp',
					'whatsapp'
				]);
				expect(s.integrations.find((d) => d.name === 'erp')).toMatchObject({
					custom: true,
					declared: true
				});
				expect(s.integrations.find((d) => d.name === 'whatsapp')).toMatchObject({
					custom: false,
					declared: true
				});
				expect(s.integrations.find((d) => d.name === 'slack')).toMatchObject({
					custom: false,
					declared: false
				});
			})
	);

	it.effect(
		'an administrator changes member kind (guarding last_admin) and verifies member email changes via emailed link',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const before = yield* settings(admin);
				const boss = before.members.find((m) => m.email === 'boss@acme.example');
				const rep = before.members.find((m) => m.email === 'rep@acme.example');
				if (!boss || !rep) throw new Error('expected boss and rep members');

				// Sole active administrator cannot become external
				const blocked = yield* op(admin, 'setKind', { id: boss.id, kind: 'external' });
				expect(blocked.status).toBe(409);
				expect(blocked.body?.error?.code).toBe('last_admin');

				// Switching a staff member to external and back works; switching an admin to external clears admin
				expect((yield* op(admin, 'setAdmin', { id: rep.id, admin: true })).status).toBe(200);
				expect((yield* op(admin, 'setKind', { id: rep.id, kind: 'external' })).status).toBe(200);
				const asExternal = (yield* settings(admin)).members.find((m) => m.id === rep.id);
				expect(asExternal).toMatchObject({ kind: 'external', admin: false });
				expect((yield* op(admin, 'setKind', { id: rep.id, kind: 'staff' })).status).toBe(200);
				expect((yield* settings(admin)).members.find((m) => m.id === rep.id)).toMatchObject({
					kind: 'staff',
					admin: false
				});

				// Requesting an email change records pending state and sends a /verify-email/<token> link
				const sentBefore = t.fakes.sent.length;
				expect(
					(yield* op(admin, 'requestEmailChange', { id: rep.id, email: 'rep-new@acme.example' }))
						.status
				).toBe(200);
				const pending = (yield* settings(admin)).members.find((m) => m.id === rep.id);
				expect(pending?.email).toBe('rep@acme.example');
				expect(pending?.pending_email?.email).toBe('rep-new@acme.example');
				const delivered = t.fakes.sent.slice(sentBefore).at(-1);
				const link =
					delivered && 'link' in delivered && typeof delivered.link === 'string'
						? delivered.link
						: undefined;
				const match = link?.match(/\/verify-email\/([^/?#]+)/);
				if (!match?.[1]) throw new Error('expected verification link in delivered email');
				const token = decodeURIComponent(match[1]);

				// Inspecting does not consume the token
				const inspected = yield* call(
					new Map(),
					'GET',
					`/__fuselage/session/email-change/${encodeURIComponent(token)}`
				);
				expect(inspected.status).toBe(200);
				expect(inspected.body?.value).toMatchObject({
					email: 'rep-new@acme.example',
					status: 'open'
				});

				// Confirming applies the new email and clears the pending entry
				const confirmed = yield* call(new Map(), 'POST', '/__fuselage/session/email-change', {
					token
				});
				expect(confirmed.status).toBe(200);
				expect(confirmed.body?.value).toEqual({ email: 'rep-new@acme.example' });
				const updated = (yield* settings(admin)).members.find((m) => m.id === rep.id);
				expect(updated?.email).toBe('rep-new@acme.example');
				expect(updated?.pending_email).toBeUndefined();

				// Token cannot be reused
				const replay = yield* call(new Map(), 'POST', '/__fuselage/session/email-change', {
					token
				});
				expect(replay.status).toBe(404);

				// Canceling a pending email change clears it
				expect(
					(yield* op(admin, 'requestEmailChange', { id: rep.id, email: 'rep-cancel@acme.example' }))
						.status
				).toBe(200);
				expect(
					(yield* settings(admin)).members.find((m) => m.id === rep.id)?.pending_email?.email
				).toBe('rep-cancel@acme.example');
				expect((yield* op(admin, 'cancelEmailChange', { id: rep.id })).status).toBe(200);
				expect(
					(yield* settings(admin)).members.find((m) => m.id === rep.id)?.pending_email
				).toBeUndefined();
			})
	);
});
