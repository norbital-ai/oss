import { describe, expect, it, layer } from '@effect/vitest';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import { Clock, Context, Effect, Layer, Result, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { randomUUID } from 'node:crypto';
import type { Json } from '../src/decl/values.ts';
import { OPEN_WINDOWS_SQL, OpenWindow, RateWindows } from '../src/engine/access/rate.ts';
import { DbError, type TransportPort } from '@norbital-ai/host-api';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { Authorities, preview_as } from '../src/engine/identity/actor.ts';
import {
	acceptInvitation,
	assign_team,
	authenticateKey,
	keyUsed,
	deactivate,
	inspectInvitation,
	invite,
	issueKey,
	revokeKey,
	rotateKey,
	setAdmin
} from '../src/engine/identity/members.ts';
import {
	authenticate,
	founder_bootstrap,
	load_keys,
	make_identity_host,
	mint,
	send_code,
	sha256,
	verify_code
} from '../src/engine/identity/session.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { memory_audit_layer } from './support/audit.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = { Sales: { policies: ['sales'] }, Company: { policies: ['finance'] }, Finance: { policies: ['finance'] } };

const m: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {},
	relationships: {},
	exposures: {},
	integrations: {},
	policies: { sales: { description: '', grants: {} }, finance: { description: '', grants: {} } },
	automations: {},
	mcp: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};
const Mail = Schema.Struct({
	to: Schema.String,
	text: Schema.String,
	html: Schema.optionalKey(Schema.String)
});
const fixture = Effect.gen(function* () {
	const db = yield* TenantDb;
	yield* db.write({ text: teams_sql(TEAMS), params: [] });
	const keys = yield* load_keys(db);
	expect(yield* load_keys(db)).toEqual(keys); // a second cell reads the same secrets
	yield* TestClock.setTime(Date.parse('2026-09-25T00:00:00Z'));
	const outbox: (typeof Mail.Type)[] = [];
	const mail: TransportPort = {
		async send(_kind, message) {
			outbox.push(Schema.decodeUnknownSync(Mail)(message));
			return { provider_id: 'x' };
		}
	};
	const h = yield* make_identity_host({
		db,
		now: Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(ms))),
		windows: new RateWindows(),
		keys,
		mail,
		public_url: 'https://acme.example'
	});
	const authorities = new Authorities(m, 'r1');
	const as = Effect.fnUntraced(function* (user: string) {
		const authority = yield* authorities.member(db, 'bootstrap', user);
		if (authority === null) throw new Error(`No active test member ${user}`);
		return authority;
	});
	const one = Effect.fnUntraced(function* (text: string, ...params: Json[]) {
		const [result] = yield* db.read([{ text, params }]);
		if (result === undefined) throw new Error('Missing database result');
		return result.rows;
	});
	const lastCode = () => {
		const code = /(\d{6})/.exec(outbox.at(-1)?.text ?? '')?.[1];
		if (code === undefined) throw new Error('No delivered sign-in code');
		return code;
	};
	return { db, h, authorities, as, one, outbox, lastCode, external: randomUUID() };
});
class IdentityFixture extends Context.Service<IdentityFixture, Effect.Success<typeof fixture>>()(
	'test/IdentityFixture'
) {}
const IdentityFixtureLive = Layer.effect(IdentityFixture, fixture).pipe(
	Layer.provide(Layer.mergeAll(TestDb.layer(m), NodeCrypto.layer, memory_audit_layer))
);

it.live(
	'session keys initialize concurrently, reuse persisted values without writes, and reject malformed keys',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const db = yield* TenantDb;
				let initializations = 0;
				const observed = TenantDb.typed({
					...db,
					write: (statement, lock) =>
						Effect.suspend(() => {
							initializations++;
							return db.write(statement, lock);
						})
				});
				const [first, second] = yield* Effect.all([load_keys(observed), load_keys(observed)], {
					concurrency: 'unbounded'
				});
				expect(first).toEqual(second);
				expect(first.session).toHaveLength(32);
				expect(first.ipMac).toHaveLength(32);
				expect(initializations).toBeGreaterThanOrEqual(1);
				expect(initializations).toBeLessThanOrEqual(2);
				const initialized = initializations;
				expect(yield* load_keys(observed)).toEqual(first);
				expect(yield* load_keys(observed)).toEqual(first);
				expect(initializations).toBe(initialized);
				yield* db.write({ text: `DELETE FROM sys_config WHERE key = 'ip_mac'`, params: [] });
				const restored = yield* load_keys(observed);
				expect(restored.session).toEqual(first.session);
				expect(restored.ipMac).toHaveLength(32);
				expect(restored.ipMac).not.toEqual(first.ipMac);
				expect(initializations).toBe(initialized + 1);
				yield* db.write({
					text: `UPDATE sys_config SET value = 'not-hex' WHERE key = 'session'`,
					params: []
				});
				expect(yield* Effect.flip(load_keys(observed))).toBeInstanceOf(DbError);
				expect(initializations).toBe(initialized + 1);
			}).pipe(Effect.provide(TestDb.layer(m)))
		)
);

it.effect(
	'founder bootstrap adopts the seeded active staff identity when there is no administrator',
	() =>
		Effect.gen(function* () {
			const { db, h, as, one } = yield* fixture;
			yield* db.write({
				text: "INSERT INTO sys_user(id,name,email,team,admin) VALUES ('seeded-founder','Seeded Founder','seeded@acme.example','Sales',false)",
				params: []
			});
			const founded = yield* founder_bootstrap(h, 'Seeded@Acme.example');
			expect(founded.user).toBe('seeded-founder');
			expect((yield* as(founded.user)).admin).toBe(true);
			expect(yield* one('SELECT id,name,team,admin FROM sys_user')).toEqual([
				{ id: 'seeded-founder', name: 'Seeded Founder', team: 'Sales', admin: true }
			]);
			expect((yield* founder_bootstrap(h, 'seeded@acme.example')).user).toBe(founded.user);
			expect(yield* Effect.flip(founder_bootstrap(h, 'other@acme.example'))).toMatchObject({
				_tag: 'IdentityRefusal',
				code: 'forbidden'
			});
		}).pipe(Effect.provide(Layer.mergeAll(TestDb.layer(m), NodeCrypto.layer, memory_audit_layer)))
);

it.effect('founder bootstrap does not promote an inactive or external seeded identity', () =>
	Effect.gen(function* () {
		const { db, h, one } = yield* fixture;
		yield* db.write({
			text: "INSERT INTO sys_user(id,name,email,kind,active) VALUES ('external','External','external@acme.example','external',true),('inactive','Inactive','inactive@acme.example','staff',false)",
			params: []
		});
		for (const address of ['external@acme.example', 'inactive@acme.example'])
			expect(yield* Effect.flip(founder_bootstrap(h, address))).toMatchObject({
				_tag: 'IdentityRefusal',
				code: 'forbidden'
			});
		expect(yield* one('SELECT count(*)::int AS n FROM sys_user WHERE admin')).toEqual([{ n: 0 }]);
	}).pipe(Effect.provide(Layer.mergeAll(TestDb.layer(m), NodeCrypto.layer, memory_audit_layer)))
);

for (const valid of [true, false])
	it.effect(
		`a late ${valid ? 'correct' : 'wrong'} verification cannot consume or spend a resent code`,
		() =>
			Effect.gen(function* () {
				const { db, h, one } = yield* fixture;
				const host = { ...h, dev_sink: true },
					address = 'resend-race@acme.example',
					ip = '3.3.3.4';
				yield* founder_bootstrap(host, address);
				yield* send_code(host, address, ip);
				let rotated = false;
				const stale = {
					...host,
					db: {
						...db,
						read: (statements: Parameters<typeof db.read>[0]) =>
							db.read(statements).pipe(
								Effect.tap(() => {
									if (
										rotated ||
										!statements.some((statement) =>
											statement.text.includes('SELECT code_mac, attempts, expires_at')
										)
									)
										return Effect.void;
									rotated = true;
									return TestClock.adjust('1 second').pipe(
										Effect.andThen(send_code(host, address, ip).pipe(Effect.orDie))
									);
								})
							)
					}
				};
				expect(
					yield* Effect.flip(verify_code(stale, address, valid ? '123456' : '000000', ip))
				).toMatchObject({ code: 'invalid_code' });
				expect(rotated).toBe(true);
				expect(yield* one('SELECT attempts FROM sys_challenge')).toEqual([{ attempts: 0 }]);
				const winner = yield* verify_code(host, address, '123456', ip);
				expect(yield* authenticate(host, winner.token)).toMatchObject({ user: winner.user });
			}).pipe(Effect.provide(Layer.mergeAll(TestDb.layer(m), NodeCrypto.layer, memory_audit_layer)))
	);

it.effect('parallel wrong sign-in codes each spend an attempt', () =>
	Effect.gen(function* () {
		const { h, lastCode } = yield* fixture;
		yield* founder_bootstrap(h, 'race@acme.example');
		yield* send_code(h, 'race@acme.example', '3.3.3.3');
		const code = lastCode(),
			wrong = code === '000000' ? '000001' : '000000';
		yield* Effect.all(
			[1, 2, 3].map(() => Effect.flip(verify_code(h, 'race@acme.example', wrong, '3.3.3.3'))),
			{ concurrency: 'unbounded' }
		);
		expect(yield* Effect.flip(verify_code(h, 'race@acme.example', code, '3.3.3.3'))).toMatchObject({
			code: 'invalid_code'
		});
	}).pipe(Effect.provide(Layer.mergeAll(TestDb.layer(m), NodeCrypto.layer, memory_audit_layer)))
);

it.effect(
	'email sign-up admits newcomers only while open and never admits deactivated members',
	() =>
		Effect.gen(function* () {
			const { db, h, one, outbox, lastCode } = yield* fixture;
			const open = { ...h, signup: { via: ['email'] as const, policies: [] } };
			expect(
				yield* Effect.flip(
					send_code(
						{ ...h, signup: { via: ['phone'], policies: [] } },
						'new@acme.example',
						'2.2.2.2'
					)
				)
			).toMatchObject({ code: 'not_member' });
			expect(outbox).toHaveLength(0);
			yield* send_code(open, 'new@acme.example', '2.2.2.2');
			const session = yield* verify_code(open, 'new@acme.example', lastCode(), '2.2.2.2');
			expect(session.user).toEqual(expect.any(String));
			yield* db.write({
				text: `INSERT INTO sys_config (key, value) VALUES ('signup', 'closed')`,
				params: []
			});
			expect(yield* Effect.flip(send_code(open, 'closed@acme.example', '2.2.2.2'))).toMatchObject({
				code: 'not_member'
			});
			yield* send_code(open, 'new@acme.example', '2.2.2.2');
			expect(yield* verify_code(open, 'new@acme.example', lastCode(), '2.2.2.2')).toMatchObject({
				user: session.user
			});
			yield* db.write({
				text: `UPDATE sys_user SET active = false WHERE id = $1`,
				params: [session.user]
			});
			yield* db.write({ text: `DELETE FROM sys_config WHERE key = 'signup'`, params: [] });
			expect(yield* Effect.flip(send_code(open, 'new@acme.example', '2.2.2.2'))).toMatchObject({
				code: 'not_member',
				message: 'This member is deactivated.'
			});
			expect(outbox).toHaveLength(2);
			expect(yield* one('SELECT count(*)::int AS n FROM sys_challenge')).toEqual([{ n: 0 }]);
		}).pipe(Effect.provide(Layer.mergeAll(TestDb.layer(m), NodeCrypto.layer, memory_audit_layer)))
);

layer(IdentityFixtureLive)((it) => {
	describe('engine/identity', () => {
		let founder = '',
			invited = '';
		it.effect(
			'founder.bootstrap creates the first admin and is idempotent per address; a second founder is refused',
			() =>
				Effect.gen(function* () {
					const { h, as } = yield* IdentityFixture;
					const a = yield* founder_bootstrap(h, 'Boss@Acme.example');
					const b = yield* founder_bootstrap(h, 'boss@acme.example');
					expect(a.user).toBe(b.user);
					founder = a.user;
					expect(yield* Effect.flip(founder_bootstrap(h, 'other@acme.example'))).toMatchObject({
						_tag: 'IdentityRefusal',
						code: 'forbidden'
					});
					expect((yield* as(founder)).admin).toBe(true);
					const audit = h.audit;
					if (audit === undefined) throw new Error('Missing durable identity audit');
					const events = yield* audit.query({
						category: 'identity',
						action: 'founder.bootstrap',
						limit: 20
					});
					const terminal = events.rows.filter((event) => event.id.endsWith(':terminal'));
					expect(terminal.map((event) => event.status).sort()).toEqual([
						'committed',
						'committed',
						'refused'
					]);
					const records = yield* Effect.forEach(events.rows, (event) => audit.detail(event.id));
					for (const event of records.filter(
						(event) => event?.status === 'committed' && event.id.endsWith(':terminal')
					))
						expect(event).toMatchObject({
							actor: { kind: 'system', id: 'host' },
							payload: { outcome: { kind: 'committed', output: { user: a.user, count: 1 } } }
						});
					for (const secret of [a.token, b.token, sha256(a.token), sha256(b.token)])
						expect(JSON.stringify(records)).not.toContain(secret);
				})
		);

		it.effect(
			'sign-in: strangers are refused before sending, 3 attempts per code, single use, session authenticates',
			() =>
				Effect.gen(function* () {
					const { h, one, outbox, lastCode } = yield* IdentityFixture;
					const before = outbox.length;
					expect(yield* Effect.flip(send_code(h, 'stranger@x.example', '1.1.1.1'))).toMatchObject({
						_tag: 'IdentityRefusal',
						code: 'not_member'
					});
					expect(outbox.length).toBe(before);
					expect(yield* one('SELECT count(*)::int AS n FROM sys_challenge')).toEqual([{ n: 0 }]);
					yield* send_code(h, ' Boss@Acme.example ', '1.1.1.1');
					const code = lastCode(),
						wrong = code === '000000' ? '000001' : '000000';
					expect(
						yield* Effect.flip(verify_code(h, 'boss@acme.example', wrong, '1.1.1.1'))
					).toMatchObject({ code: 'invalid_code' });
					const s = yield* verify_code(h, 'boss@acme.example', code, '1.1.1.1');
					expect(s).toMatchObject({ user: founder, token: expect.any(String) });
					expect(
						yield* Effect.flip(verify_code(h, 'boss@acme.example', code, '1.1.1.1'))
					).toMatchObject({ code: 'invalid_code' }); // consumed
					expect(yield* authenticate(h, s.token)).toMatchObject({ user: founder });
					expect(
						yield* one('SELECT count(*)::int AS n FROM sys_session WHERE token_hash = $1', s.token)
					).toEqual([{ n: 0 }]);
					yield* send_code(h, 'boss@acme.example', '1.1.1.1');
					const c2 = lastCode(),
						bad = c2 === '111111' ? '222222' : '111111';
					for (let i = 0; i < 3; i++)
						expect(
							yield* Effect.flip(verify_code(h, 'boss@acme.example', bad, '1.1.1.1'))
						).toMatchObject({ code: 'invalid_code' });
					expect(
						yield* Effect.flip(verify_code(h, 'boss@acme.example', c2, '1.1.1.1'))
					).toMatchObject({ code: 'invalid_code' }); // 3 attempts spent it
				})
		);

		it.effect(
			'a mail refusal is returned and nothing is claimed sent (38a(c)); the dev sink uses 123456 (38a(f))',
			() =>
				Effect.gen(function* () {
					const { h, as, outbox } = yield* IdentityFixture;
					yield* invite(h, yield* as(founder), { email: 'mailfail@acme.example' });
					const failing: TransportPort = {
						async send() {
							throw new Error('smtp down');
						}
					};
					expect(
						yield* Effect.flip(
							send_code({ ...h, mail: failing }, 'mailfail@acme.example', '9.9.9.1')
						)
					).toMatchObject({ _tag: 'IdentityRefusal', code: 'upstream' });
					yield* send_code({ ...h, dev_sink: true }, 'boss@acme.example', '9.9.9.1');
					expect(outbox.at(-1)).toMatchObject({
						text: expect.stringContaining('123456'),
						html: expect.stringContaining('>123456<')
					});
					expect(yield* verify_code(h, 'boss@acme.example', '123456', '9.9.9.1')).toMatchObject({
						user: founder
					});
				})
		);

		it.effect(
			'the 6th send_code for an address in an hour is refused; a fresh cell still refuses it; no plain address is stored',
			() =>
				Effect.gen(function* () {
					const { db, h, as, one } = yield* IdentityFixture;
					yield* invite(h, yield* as(founder), { email: 'flood@acme.example' });
					for (let i = 0; i < 5; i++)
						expect(yield* send_code(h, 'flood@acme.example', `3.3.3.${i}`)).toBeNull();
					expect(yield* Effect.flip(send_code(h, 'flood@acme.example', '3.3.3.9'))).toMatchObject({
						_tag: 'IdentityRefusal',
						code: 'rate_limited'
					});
					const fresh = new RateWindows();
					fresh.load(
						yield* db.rows(OpenWindow, { text: OPEN_WINDOWS_SQL, params: [] }),
						Date.now()
					);
					expect(
						yield* Effect.flip(send_code({ ...h, windows: fresh }, 'flood@acme.example', '3.3.3.10'))
					).toMatchObject({ code: 'rate_limited' });
					const stored = JSON.stringify(yield* one('SELECT * FROM fus_rate'));
					expect(stored).not.toContain('flood');
					expect(stored).not.toContain('3.3.3.');
				})
		);

		it.effect(
			'invitations: admin-only; inspection is read-only; the invited member holds only its team policies',
			() =>
				Effect.gen(function* () {
					const { h, as, one, outbox, lastCode } = yield* IdentityFixture;
					const boss = yield* as(founder);
					const inv = yield* invite(h, boss, { email: 'rep@acme.example', team: 'Sales' });
					expect(inv).toMatchObject({ id: expect.any(String) });
					const id = inv.id;
					expect(outbox.at(-1)?.text).toContain(`https://acme.example/invite/${id}`);
					expect(
						yield* Effect.flip(invite(h, boss, { email: 'x@acme.example', team: 'ghost' }))
					).toMatchObject({ code: 'not_found' });
					const before = yield* one('SELECT * FROM sys_invitation WHERE id = $1', id);
					expect(yield* inspectInvitation(h, id)).toMatchObject({
						status: 'open',
						email: 'rep@acme.example'
					});
					expect(yield* one('SELECT * FROM sys_invitation WHERE id = $1', id)).toEqual(before);
					yield* send_code(h, 'rep@acme.example', '4.4.4.4');
					const s = yield* verify_code(h, 'rep@acme.example', lastCode(), '4.4.4.4');
					expect(s).toMatchObject({ user: expect.any(String) });
					invited = s.user;
					const rep = yield* as(invited);
					expect(rep.policies).toEqual(['sales']);
					expect(rep.actor).toMatchObject({ kind: 'member', team_path: ['Sales'], admin: false });
					expect(yield* inspectInvitation(h, id)).toMatchObject({ status: 'accepted' });
					expect(yield* Effect.flip(invite(h, rep, { email: 'y@acme.example' }))).toMatchObject({
						code: 'forbidden'
					});
				})
		);

		it.effect(
			'an expired invitation refuses `expired` unchanged; another address cannot accept',
			() =>
				Effect.gen(function* () {
					const { db, h, as, one } = yield* IdentityFixture;
					const boss = yield* as(founder);
					const { id } = yield* invite(h, boss, { email: 'late@acme.example' });
					expect(yield* Effect.flip(acceptInvitation(h, { user: invited }, id))).toMatchObject({
						code: 'forbidden'
					});
					yield* TestClock.adjust('8 days');
					const before = yield* one('SELECT * FROM sys_invitation WHERE id = $1', id);
					expect(yield* Effect.flip(send_code(h, 'late@acme.example', '4.4.4.4'))).toMatchObject({
						code: 'not_member'
					});
					expect(yield* Effect.flip(acceptInvitation(h, { user: founder }, id))).toMatchObject({
						code: 'forbidden'
					});
					yield* db.write({
						text: `UPDATE sys_user SET email = 'late@acme.example' WHERE id = $1`,
						params: [invited]
					});
					expect(yield* Effect.flip(acceptInvitation(h, { user: invited }, id))).toMatchObject({
						code: 'expired'
					});
					expect(yield* one('SELECT * FROM sys_invitation WHERE id = $1', id)).toEqual(before);
					yield* db.write({
						text: `UPDATE sys_user SET email = 'rep@acme.example' WHERE id = $1`,
						params: [invited]
					});
				})
		);

		it.effect(
			'a team hierarchy changes scopes without inheriting its parent policies; forged member choices are refused',
			() =>
				Effect.gen(function* () {
					const { db, h, as, one } = yield* IdentityFixture;
					const boss = yield* as(founder);
					const before = yield* as(invited);
					yield* db.write({
						text: "UPDATE sys_team SET parent = 'Company', revision = revision + 1 WHERE id = 'Sales'",
						params: []
					});
					const after = yield* as(invited);
					expect(after?.key).not.toBe(before.key);
					expect(after?.actor).toMatchObject({ team_path: ['Sales', 'Company'], teams: ['Sales'] });
					expect(after?.policies).toEqual(['sales']);
					yield* db.write({
						text: "UPDATE sys_team SET parent = NULL, revision = revision + 1 WHERE id = 'Sales'",
						params: []
					});
					expect(yield* Effect.flip(assign_team(h, boss, invited, 'sales'))).toMatchObject({
						code: 'not_found'
					});
					expect(yield* Effect.flip(assign_team(h, boss, invited, 'forged'))).toMatchObject({
						code: 'not_found'
					});
					expect(yield* one('SELECT team FROM sys_user WHERE id = $1', invited)).toEqual([
						{ team: 'Sales' }
					]);
					expect((yield* as(founder)).key).toBe((yield* as(founder)).key);
				})
		);

		it.effect(
			'the last active admin cannot be demoted, even by two concurrent demotions; admin ⇒ staff',
			() =>
				Effect.gen(function* () {
					const { db, h, as, one, external } = yield* IdentityFixture;
					const boss = yield* as(founder);
					expect(yield* Effect.flip(setAdmin(h, boss, founder, false))).toMatchObject({
						code: 'last_admin'
					});
					expect(yield* setAdmin(h, boss, invited, true)).toBeNull();
					const results = yield* Effect.all(
						[setAdmin(h, boss, founder, false), setAdmin(h, boss, invited, false)],
						{ concurrency: 'unbounded', mode: 'result' }
					);
					expect(results.filter(Result.isSuccess)).toHaveLength(1);
					expect(
						yield* one('SELECT count(*)::int AS n FROM sys_user WHERE admin AND active')
					).toEqual([{ n: 1 }]);
					yield* db.write({
						text: 'UPDATE sys_user SET admin = true WHERE id = $1',
						params: [founder]
					});
					// Lifecycle history stores UUID record ids, including these directly inserted identity fixtures.
					yield* db.write({
						text: `INSERT INTO sys_user (id, name, kind) VALUES ($1, 'Vendor', 'external')`,
						params: [external]
					});
					expect(yield* Effect.flip(setAdmin(h, yield* as(founder), external, true))).toMatchObject(
						{ code: 'check' }
					);
				})
		);

		it.effect(
			'API keys: shown once, authenticate, rotate, revoke; the key holds its team policies and none of its own',
			() =>
				Effect.gen(function* () {
					const { db, h, as, one, authorities } = yield* IdentityFixture;
					const boss = yield* as(founder);
					const k = yield* issueKey(h, boss, 'ci', 'Finance');
					expect(yield* authenticateKey(h, k.key)).toEqual({ id: k.id, due: true });
					expect(
						yield* one('SELECT count(*)::int AS n FROM sys_api_key WHERE hash = $1', k.key)
					).toEqual([{ n: 0 }]);
					expect(yield* Effect.flip(issueKey(h, boss, 'forged', 'ghost'))).toMatchObject({
						code: 'not_found'
					});
					expect((yield* authorities.api_key(db, k.id))?.policies).toEqual(['finance']);
					const r = yield* rotateKey(h, boss, k.id);
					expect(yield* authenticateKey(h, k.key)).toBeNull();
					expect(yield* authenticateKey(h, r.key)).toMatchObject({ id: k.id });
					yield* revokeKey(h, boss, k.id);
					expect(yield* authenticateKey(h, r.key)).toBeNull();
					expect(yield* authorities.api_key(db, k.id)).toBeNull();
				})
		);

		it.effect("a key's use is recorded once a day, and moves nothing its holder has open", () =>
			Effect.gen(function* () {
				const { h, as, one } = yield* IdentityFixture;
				const { id, key } = yield* issueKey(h, yield* as(founder), 'nightly');
				const at = (iso: string) => ({ ...h, now: Effect.succeed(new Date(iso)) });
				const stored = one(
					`SELECT to_char(last_used_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS used, revision FROM sys_api_key WHERE id = $1`,
					id
				);
				for (const [now, due, used] of [
					['2026-10-01T09:00:00Z', true, '2026-10-01 09:00'],
					['2026-10-01T09:01:00Z', false, '2026-10-01 09:00'],
					['2026-10-02T08:59:00Z', false, '2026-10-01 09:00'],
					['2026-10-02T09:00:00Z', true, '2026-10-02 09:00']
				] as const) {
					expect(yield* authenticateKey(at(now), key)).toEqual({ id, due });
					// requests that cross before the first one's record lands write it once
					yield* keyUsed(at(now), id);
					yield* keyUsed(at(now), id);
					expect(yield* stored).toEqual([{ used, revision: 1 }]);
				}
			})
		);

		it.effect('preview-as is admin-only and clears the administrator flag', () =>
			Effect.gen(function* () {
				const { db, as, authorities, external } = yield* IdentityFixture;
				const boss = yield* as(founder);
				const p = yield* preview_as(boss, authorities, db, 'bootstrap', founder);
				expect(p.authority.admin).toBe(false);
				expect(p.impersonatedBy).toBe(founder);
				expect(
					yield* Effect.flip(preview_as(yield* as(external), authorities, db, 'bootstrap', founder))
				).toMatchObject({ code: 'forbidden' });
			})
		);

		it.effect(
			'member and invitation writes retain history',
			() =>
				Effect.gen(function* () {
					const { one } = yield* IdentityFixture;
					const history = yield* one(
						'SELECT collection, op, actor, changes FROM fus_history WHERE record::text = $1 ORDER BY at, revision',
						invited
					);
					expect(history[0]).toMatchObject({
						collection: 'sys_user',
						op: 'create',
						actor: `member:${invited}`,
						changes: expect.objectContaining({ email: 'rep@acme.example' })
					});
					expect(history).toContainEqual({
						collection: 'sys_user',
						op: 'update',
						actor: `member:${founder}`,
						changes: { admin: true }
					});
					expect(
						yield* one(
							`SELECT op FROM fus_history WHERE collection = 'sys_invitation' AND changes->>'email' = 'rep@acme.example'`
						)
					).toEqual([{ op: 'create' }]);
				})
		);

		it.effect('deactivation removes push subscriptions and refuses a new session', () =>
			Effect.gen(function* () {
				const { db, h, as, one } = yield* IdentityFixture;
				const boss = yield* as(founder);
				yield* db.write({
					text: `INSERT INTO fus_push_subscriptions (id, "user", endpoint, keys) VALUES ('p1', $1, 'https://push', '{}')`,
					params: [invited]
				});
				expect(yield* deactivate(h, boss, invited)).toBeNull();
				expect(yield* one('SELECT count(*)::int AS n FROM fus_push_subscriptions')).toEqual([
					{ n: 0 }
				]);
				expect(yield* Effect.flip(mint(h, invited))).toMatchObject({ code: 'not_found' });
			})
		);
	});
});
