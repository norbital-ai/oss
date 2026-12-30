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
		exposures: { openings: { queries: { default: { openings: { fields: 'all' } } } } },
		integrations: {
			erp: { description: 'ERP webhook', driver: 'http' }
		},
		policies: {
			rep: {
				audience: 'member',
				description: 'Rep',
				grants: { openings: { queries: { default: {} } } }
			},
			bg_worker: {
				audience: 'system',
				description: 'Background system policy',
				grants: { openings: { queries: { default: {} } } }
			}
		},
		apps: {
			sales: {
				title: 'Sales',
				description: 'd',
				icon: 'i',
				policies: ['rep'],
				pages: { deals: { title: 'Deals' } }
			}
		},
		automations: {},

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
				// RFC 0002: admin can explain any policy (including system policies)
				expect(
					(yield* call(admin, 'GET', '/__fuselage/shell/explain?policy=rep')).body?.value
				).toMatchObject({ policies: ['rep'], admin: false, capabilities: { apps: ['sales'] } });
				expect(
					(yield* call(admin, 'GET', '/__fuselage/shell/explain?policy=bg_worker')).body?.value
				).toMatchObject({ policies: ['bg_worker'], admin: false });
				expect((yield* call(rep, 'GET', '/__fuselage/shell/explain?policy=rep')).status).toBe(403);
				expect((yield* call(admin, 'GET', '/__fuselage/shell/explain?policy=nope')).status).toBe(
					404
				);
			})
	);

	it.effect(
		'admin policy preview runs with admin: false and exits unconditionally; non-admins and system policies are rejected',
		() =>
			Effect.gen(function* () {
				// Non-admin cannot preview a policy
				expect(
					(yield* call(rep, 'POST', '/__fuselage/shell/preview', { policy: 'rep' })).status
				).toBe(403);
				// System policy cannot be previewed as a UI session
				expect(
					(yield* call(admin, 'POST', '/__fuselage/shell/preview', { policy: 'bg_worker' })).status
				).toBe(403);
				// Admin previews `rep`: effective admin becomes false, preview badge names `rep`
				expect(
					(yield* call(admin, 'POST', '/__fuselage/shell/preview', { policy: 'rep' })).status
				).toBe(204);
				const previewed = yield* boot(admin);
				expect(previewed.preview).toMatchObject({ policy: 'rep' });
				expect(previewed.actor).toMatchObject({ kind: 'member', admin: false });
				expect(previewed.policies).toEqual(['rep']);
				expect(previewed.nav.map((n) => n.name)).toEqual(['sales']);
				// Admin exits policy preview unconditionally via { policy: null }
				expect(
					(yield* call(admin, 'POST', '/__fuselage/shell/preview', { policy: null })).status
				).toBe(204);
				const restored = yield* boot(admin);
				expect(restored.preview).toBeNull();
				expect(restored.actor).toMatchObject({ kind: 'member', admin: true });
			})
	);

	it.effect('sys_team enforces at most one policy of member or kiosk audience', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace;
			const bossSession = yield* t.as(yield* t.sign_in('boss@acme.example'));
			// Two policies on a single team is refused
			const twoPolicies = yield* Effect.flip(
				bossSession.wire_act({
					'sys_team.create': [{ id: 'multi', name: 'Multi', policies: ['rep', 'rep'] }]
				})
			);
			expect(twoPolicies._tag).toBe('ActRefused');
			// System audience policy on a team is refused
			const sysPolicy = yield* Effect.flip(
				bossSession.wire_act({
					'sys_team.create': [{ id: 'sys_t', name: 'Sys', policies: ['bg_worker'] }]
				})
			);
			expect(sysPolicy._tag).toBe('ActRefused');
		})
	);

	it.effect(
		"an administrator sets a member's mobile number (international form) and handles via sys_user.update; audited; nobody else may",
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const bossSession = yield* t.as(yield* t.sign_in('boss@acme.example'));
				const repSession = yield* t.as(yield* t.sign_in('rep@acme.example'));
				const updateUser = (
					actor: typeof bossSession,
					id: string,
					set: Readonly<Record<string, Json>>
				) =>
					Effect.gen(function* () {
						const member = (yield* settings(admin)).members.find((u) => u.id === id);
						if (!member) throw new Error(`member ${id} missing`);
						const act: Readonly<Record<string, Json>> = {
							'sys_user.update': [{ target: { id, revision: member.revision }, set }]
						};
						return yield* Effect.result(actor.wire_act(act));
					});
				const id = (yield* settings(admin)).members.find(
					(u) => u['email'] === 'rep@acme.example'
				)?.['id'];
				if (typeof id !== 'string') throw new Error('representative member missing');
				repId = id;
				expect((yield* updateUser(repSession, id, { phone: '+6581234567' }))._tag).toBe('Failure');
				expect(yield* updateUser(bossSession, id, { phone: '81234567' })).toMatchObject({
					_tag: 'Failure',
					failure: { code: 'check' }
				});
				expect(
					(yield* updateUser(bossSession, id, { phone: '+65 8123 4567', telegram: '@Rep_Tg' }))._tag
				).toBe('Success');
				const s = yield* settings(admin);
				expect(s.members.find((u) => u['id'] === id)).toMatchObject({
					phone: '+6581234567',
					telegram: 'Rep_Tg'
				});
				const history = yield* t.db.read([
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
				expect((yield* updateUser(bossSession, boss, { phone: '+6581234567' }))._tag).toBe(
					'Failure'
				); // another member's number
				expect((yield* updateUser(bossSession, id, { telegram: null }))._tag).toBe('Success'); // a key left out keeps its value
				expect((yield* settings(admin)).members.find((u) => u['id'] === id)).toMatchObject({
					phone: '+6581234567',
					telegram: null
				});
				// Slack and Discord ids: a direct message's address, checked for their shape
				expect(yield* updateUser(bossSession, id, { slack: 'not an id' })).toMatchObject({
					_tag: 'Failure',
					failure: { code: 'check' }
				});
				expect(yield* updateUser(bossSession, id, { discord: '@rep' })).toMatchObject({
					_tag: 'Failure',
					failure: { code: 'check' }
				});
				expect(
					(yield* updateUser(bossSession, id, {
						slack: '@u07abc123',
						discord: '123456789012345678'
					}))._tag
				).toBe('Success');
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
		'administrators change member membership only among authored teams via sys_user.update; access follows the current source assignment',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const bossSession = yield* t.as(yield* t.sign_in('boss@acme.example'));
				const repSession = yield* t.as(yield* t.sign_in('rep@acme.example'));
				const setTeam = (actor: typeof bossSession, team: string | null) =>
					Effect.gen(function* () {
						const member = (yield* settings(admin)).members.find((u) => u.id === repId);
						if (!member) throw new Error('rep missing');
						const act: Readonly<Record<string, Json>> = {
							'sys_user.update': [
								{ target: { id: repId, revision: member.revision }, set: { team } }
							]
						};
						return yield* Effect.result(actor.wire_act(act));
					});
				expect((yield* setTeam(repSession, null))._tag).toBe('Failure');
				expect((yield* setTeam(bossSession, 'undeclared'))._tag).toBe('Failure');
				expect((yield* setTeam(bossSession, null))._tag).toBe('Success');
				expect((yield* boot(rep)).nav).toEqual([]);
				expect((yield* setTeam(bossSession, teamId))._tag).toBe('Success');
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
				const [made] = (yield* boss.wire_act(create)).records;
				if (made === undefined) throw new Error('expected one team');
				const update: Readonly<Record<string, Json>> = {
					'sys_team.update': [
						{ target: { id: made.id, revision: made.revision }, set: { policies: ['rep'] } }
					]
				};
				yield* boss.wire_act(update);
				expect(yield* teams).toContainEqual({
					id: made.id,
					name: 'Field',
					parent: teamId,
					policies: ['rep']
				});
				const member = yield* t.as(yield* t.sign_in('rep@acme.example'));
				const refused = yield* Effect.exit(
					member.wire_act({ 'sys_team.create': [{ name: 'Mine' }] })
				);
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
		'an administrator updates member kind (guarding last_admin) and email (with automatic verification link) via sys_user.update',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const bossSession = yield* t.as(yield* t.sign_in('boss@acme.example'));
				const updateUser = (id: string, set: Readonly<Record<string, Json>>) =>
					Effect.gen(function* () {
						const member = (yield* settings(admin)).members.find((u) => u.id === id);
						if (!member) throw new Error(`member ${id} missing`);
						const act: Readonly<Record<string, Json>> = {
							'sys_user.update': [{ target: { id, revision: member.revision }, set }]
						};
						return yield* Effect.result(bossSession.wire_act(act));
					});
				const before = yield* settings(admin);
				const boss = before.members.find((m) => m.email === 'boss@acme.example');
				const rep = before.members.find((m) => m.email === 'rep@acme.example');
				if (!boss || !rep) throw new Error('expected boss and rep members');

				// Sole active administrator cannot become external or be deactivated
				expect(yield* updateUser(boss.id, { kind: 'external' })).toMatchObject({
					_tag: 'Failure',
					failure: { code: 'check' }
				});
				expect(yield* updateUser(boss.id, { active: false })).toMatchObject({
					_tag: 'Failure',
					failure: { code: 'check' }
				});

				// Switching a staff member to external and back works; switching an admin to external clears admin
				expect((yield* updateUser(rep.id, { admin: true }))._tag).toBe('Success');
				expect((yield* updateUser(rep.id, { kind: 'external' }))._tag).toBe('Success');
				const asExternal = (yield* settings(admin)).members.find((m) => m.id === rep.id);
				expect(asExternal).toMatchObject({ kind: 'external', admin: false });
				expect((yield* updateUser(rep.id, { kind: 'staff', name: 'Rep Renamed' }))._tag).toBe(
					'Success'
				);
				expect((yield* settings(admin)).members.find((m) => m.id === rep.id)).toMatchObject({
					kind: 'staff',
					admin: false,
					name: 'Rep Renamed'
				});

				// Updating email via sys_user.update records pending state and automatically sends /verify-email/<token>
				const sentBefore = t.fakes.sent.length;
				expect((yield* updateUser(rep.id, { email: 'rep-new@acme.example' }))._tag).toBe('Success');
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

				// Canceling a pending email change via `email: null` clears it
				expect((yield* updateUser(rep.id, { email: 'rep-cancel@acme.example' }))._tag).toBe(
					'Success'
				);
				expect(
					(yield* settings(admin)).members.find((m) => m.id === rep.id)?.pending_email?.email
				).toBe('rep-cancel@acme.example');
				expect((yield* updateUser(rep.id, { email: null }))._tag).toBe('Success');
				expect(
					(yield* settings(admin)).members.find((m) => m.id === rep.id)?.pending_email
				).toBeUndefined();
			})
	);

	it.effect(
		'two administrators deactivated at once leave one; the other loses every session and its push notices',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const boss = yield* t.as(yield* t.sign_in('boss@acme.example'));
				yield* t.sign_in('rep-new@acme.example');
				yield* t.db.write({
					text: 'UPDATE sys_user SET admin = true WHERE id = $1',
					params: [repId]
				});
				yield* t.db.write({
					text: `INSERT INTO fus_push_subscriptions (id, "user", endpoint, keys) SELECT id, id, 'https://push/' || id, '{}' FROM sys_user WHERE admin AND active`,
					params: []
				});
				const admins = (yield* settings(admin)).members.filter((member) => member.admin);
				expect(admins).toHaveLength(2);
				const ended = yield* Effect.forEach(
					admins,
					({ id, revision }) => {
						const act: Readonly<Record<string, Json>> = {
							'sys_user.update': [{ target: { id, revision }, set: { active: false } }]
						};
						return Effect.result(boss.wire_act(act));
					},
					{ concurrency: 'unbounded' }
				);
				expect(ended.filter(Result.isSuccess)).toHaveLength(1);
				const left = yield* t.db.rows(
					Schema.Struct({ active: Schema.Boolean, sessions: Schema.Number, push: Schema.Number }),
					{
						text: `SELECT active, (SELECT count(*)::int FROM sys_session s WHERE s."user" = u.id) AS sessions,
							(SELECT count(*)::int FROM fus_push_subscriptions p WHERE p."user" = u.id) AS push
						FROM sys_user u WHERE admin ORDER BY active`,
						params: []
					}
				);
				expect(left).toEqual([
					{ active: false, sessions: 0, push: 0 },
					{ active: true, sessions: expect.any(Number), push: 1 }
				]);
			})
	);
});
