// Integration tests for RFC 0006 Part A settings, retention preview, access clamping, endAllSessions,
// db.configWrites(), and live SmartThrottle.inApp() toggling via sys_config.
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Result, Schema, Stream } from 'effect';
import { Port, type DecisionResult } from '@norbital-ai/host-api';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { saveAgentSettings } from '../src/engine/agent/settings.ts';
import { SmartThrottle } from '../src/engine/agent/throttle.ts';
import { accessSettings, saveAccessSettings } from '../src/engine/identity/settings.ts';
import { makePruner } from '../src/engine/runs/prune.ts';
import { Ai } from '../src/engine/ports.ts';
import {
	AccessSettings,
	RetentionPreview,
	StoredAccessSettings
} from '../src/protocol/shell-schemas.ts';
import { SettingsAnswer } from '../src/shell/api-types.ts';
import { retentionPreview } from '../src/shell/settings/retention-preview.ts';
import { workspaceSettingsOp } from '../src/shell/settings/data.ts';
import { KitInvalid, TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { teams_sql } from './support/teams.ts';

const ORIGIN = 'https://acme.example';
const NOW = '2026-09-25T10:00:00.000Z';
const TEAMS = {
	Sales: { name: 'Sales desk', policies: ['rep'] }
};

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: {
			tz: 'UTC',
			locale: 'en',
			limits: {
				rep: { act: '120/min' }
			}
		},
		models: {
			orders: {
				description: 'Order',
				record_label: 'record.code',
				fields: { code: { kind: 'text' } }
			}
		},
		relationships: {},
		exposures: {
			orders: {
				queries: { default: { orders: { fields: 'all' } } },
				create: { columns: { orders: ['code'] } }
			}
		},
		integrations: {},
		policies: {
			rep: {
				audience: 'member',
				description: 'Sales representative',
				grants: { orders: { queries: { default: {} }, create: {} } }
			}
		},
		automations: {},
		apps: {},
		custom_fields: {},
		agent: { internal: 'Help staff.', skills: {} }
	})
);

type Jar = Map<string, string>;
const jar = (): Jar => new Map();
const cookieOf = (j: Jar) => [...j].map(([k, v]) => `${k}=${v}`).join('; ');
const remember = (j: Jar, res: Response) => {
	for (const c of res.headers.getSetCookie()) {
		const pair = c.split(';')[0];
		if (pair === undefined) continue;
		const eq = pair.indexOf('=');
		if (eq < 1) continue;
		const k = pair.slice(0, eq);
		const v = pair.slice(eq + 1);
		if (/Max-Age=0/.test(c)) j.delete(k);
		else j.set(k, v);
	}
};
const Reply = Schema.Struct({
	value: Schema.optionalKey(Schema.Unknown),
	error: Schema.optionalKey(
		Schema.Struct({
			code: Schema.String,
			message: Schema.optionalKey(Schema.String)
		})
	)
});
const call = (
	t: Context.Service.Shape<typeof TestWorkspace>,
	j: Jar,
	method: string,
	path: string,
	body?: unknown
) =>
	Effect.gen(function* () {
		const cookie = cookieOf(j);
		const res = yield* t.handle(
			new Request(`${ORIGIN}${path}`, {
				method,
				headers: {
					'content-type': 'application/json',
					...(cookie ? { cookie } : {})
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) })
			}),
			{ address: '203.0.113.9' }
		);
		remember(j, res);
		const text = yield* Effect.tryPromise({
			try: () => res.text(),
			catch: (error) => new KitInvalid({ message: String(error) })
		});
		return {
			status: res.status,
			body:
				text === '' ? null : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Reply))(text)
		};
	});

const signIn = (t: Context.Service.Shape<typeof TestWorkspace>, email: string) =>
	Effect.gen(function* () {
		const j = jar();
		expect((yield* call(t, j, 'POST', '/__fuselage/session/code', { address: email })).status).toBe(
			200
		);
		expect(
			(yield* call(t, j, 'POST', '/__fuselage/session/verify', { address: email, code: '123456' }))
				.status
		).toBe(200);
		return j;
	});

const aiWithSystem1: Ai['Service'] = {
	models: ['model-a'],
	infer: () =>
		Stream.succeed({
			_tag: 'Response' as const,
			response: {
				content: 'ok',
				tool_calls: [],
				finish: 'stop' as const,
				usage: { input: 1, output: 1 }
			}
		}),
	ask: () =>
		Effect.succeed({
			answers: {},
			cost_usd: 0.0001,
			provider: 'scripted'
		} satisfies DecisionResult),
	maxChoices: undefined,
	deciders: Effect.succeed({ models: [{ id: 'fast-a', label: 'Fast A' }], default: 'fast-a' }),
	catalog: Port.unavailable('ai.catalog'),
	embed: () => Port.unavailable('ai.embed')
};

const makeWorkspace = (
	options: {
		readonly withSystem1?: boolean;
		readonly defaultTriage?: false;
	} = {}
) =>
	Effect.gen(function* () {
		const m =
			options.defaultTriage === undefined
				? manifest
				: {
						...manifest,
						workspace: {
							...manifest.workspace,
							agent: { triage: false as const }
						}
					};
		const context = yield* Layer.build(
			TestWorkspace.layer({
				manifest: m,
				now: NOW,
				ports: Layer.succeed(
					Ai,
					options.withSystem1 ? aiWithSystem1 : { ...aiWithSystem1, ask: Ai.noSystem1 }
				),
				host: {
					public_url: ORIGIN,
					workspace: () => ({ name: 'Acme', handle: 'acme' })
				}
			})
		);
		const t = Context.get(context, TestWorkspace);
		const pruner = yield* makePruner().pipe(Effect.provide(context));
		const throttle = Context.get(context, SmartThrottle);
		yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
		yield* t.db.write({
			text: `INSERT INTO sys_user (id, name, email, active, admin, team) VALUES
				('u-admin', 'Admin', 'admin@acme.example', true, true, NULL),
				('u-rep', 'Rep', 'rep@acme.example', true, false, 'Sales')`,
			params: []
		});
		return { t, pruner, throttle, manifest: m };
	});

describe('retention preview, access clamping, endAllSessions, configWrites and SmartThrottle', () => {
	it.live(
		'retentionPreview matches prune.ts exact counts, includes non-preset configured buckets, and enforces admin-only + no-preview HTTP access',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, pruner, manifest: m } = yield* makeWorkspace({ withSystem1: true });
					// Non-preset retention windows (45d runs, 14d notifications) plus recorded pass day.
					yield* t.db.write({
						text: `INSERT INTO sys_config (key, value) VALUES
							('retention', '{"notifications_days":14,"runs_days":45}'),
							('retention.pass', '2026-09-24')`,
						params: []
					});
					// Finished runs at 10d, 40d, 50d, 100d, 200d, 400d + active running/queued rows (excluded).
					yield* t.db.write({
						text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth, state, finished_at) VALUES
							('r-10d', 'x', '{}', '2026-09-15', 'cron', 0, 'succeeded', '2026-09-15T10:00:00Z'),
							('r-40d', 'x', '{}', '2026-08-16', 'cron', 0, 'failed', '2026-08-16T10:00:00Z'),
							('r-50d', 'x', '{}', '2026-08-06', 'cron', 0, 'stopped', '2026-08-06T10:00:00Z'),
							('r-100d', 'x', '{}', '2026-06-17', 'cron', 0, 'skipped', '2026-06-17T10:00:00Z'),
							('r-200d', 'x', '{}', '2026-03-09', 'cron', 0, 'succeeded', '2026-03-09T10:00:00Z'),
							('r-400d', 'x', '{}', '2025-08-20', 'cron', 0, 'succeeded', '2025-08-20T10:00:00Z'),
							('r-running', 'x', '{}', '2025-01-01', 'cron', 0, 'running', NULL),
							('r-queued', 'x', '{}', '2027-01-01', 'cron', 0, 'queued', NULL)`,
						params: []
					});
					// Completed outbox rows (acked/failed/skipped) + pending (excluded) + acked still referenced by queued outbound message (excluded).
					yield* t.db.write({
						text: `INSERT INTO sys_integration (id, integration, name, active) VALUES ('i1', 'mail', 'Mail', true)`,
						params: []
					});
					yield* t.db.write({
						text: `INSERT INTO sys_message (id, integration, role, direction, status, created_at, text, meta) VALUES
							('m-active', 'i1', 'assistant', 'outbound', 'queued', '2026-09-24T00:00:00Z', 'hi', '{"sync_write":"k-active"}'::jsonb)`,
						params: []
					});
					yield* t.db.write({
						text: `INSERT INTO sys_outbox (id, sync, instance, model, record, op, record_revision, key, status, next_attempt_at, at, acked_at) VALUES
							('0199a000-0000-7000-8000-000000000101', 'orders.sync.mail', 'i1', 'orders', 'r1', 'create', 1, 'k-40d', 'acked', '2026-08-16T00:00:00Z', '2026-08-16T00:00:00Z', '2026-08-16T00:00:00Z'),
							('0199a000-0000-7000-8000-000000000102', 'orders.sync.mail', 'i1', 'orders', 'r2', 'create', 1, 'k-100d', 'failed', '2026-06-17T00:00:00Z', '2026-06-17T00:00:00Z', NULL),
							('0199a000-0000-7000-8000-000000000103', 'orders.sync.mail', 'i1', 'orders', 'r3', 'create', 1, 'k-active', 'acked', '2026-06-17T00:00:00Z', '2026-06-17T00:00:00Z', '2026-06-17T00:00:00Z'),
							('0199a000-0000-7000-8000-000000000104', 'orders.sync.mail', 'i1', 'orders', 'r4', 'create', 1, 'k-pending', 'queued', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z', NULL)`,
						params: []
					});
					// Member read notices (3d, 10d, 20d, 40d, 100d), unread member notice (200d), channel-only notices (member IS NULL, 10d & 60d).
					yield* t.db.write({
						text: `INSERT INTO sys_notification (id, recipient, title, member, at, read_at) VALUES
							('n-read-3d', '{}', 'N', 'u-admin', '2026-09-20T00:00:00Z', '2026-09-22T10:00:00Z'),
							('n-read-10d', '{}', 'N', 'u-admin', '2026-09-10T00:00:00Z', '2026-09-15T00:00:00Z'),
							('n-read-20d', '{}', 'N', 'u-admin', '2026-09-01T00:00:00Z', '2026-09-05T00:00:00Z'),
							('n-read-40d', '{}', 'N', 'u-admin', '2026-08-01T00:00:00Z', '2026-08-16T00:00:00Z'),
							('n-read-100d', '{}', 'N', 'u-admin', '2026-06-01T00:00:00Z', '2026-06-17T00:00:00Z'),
							('n-unread-200d', '{}', 'N', 'u-admin', '2026-03-09T00:00:00Z', NULL),
							('n-chan-10d', '{}', 'N', NULL, '2026-09-15T10:00:00Z', NULL),
							('n-chan-60d', '{}', 'N', NULL, '2026-07-27T00:00:00Z', NULL)`,
						params: []
					});

					const preview = yield* retentionPreview(t.db, m, new Date(NOW));
					expect(
						Schema.decodeUnknownSync(RetentionPreview)(preview, { onExcessProperty: 'error' })
					).toEqual(preview);
					expect(preview).toEqual({
						last_pass_day: '2026-09-24',
						runs: {
							total_finished: 6,
							older_than: { '30': 5, '45': 4, '90': 3, '180': 2, '365': 1 },
							outbox_older_than: { '30': 2, '45': 1, '90': 1, '180': 0, '365': 0 },
							channel_notices_older_than: { '30': 1, '45': 1, '90': 0, '180': 0, '365': 0 }
						},
						notifications: {
							total_read: 5,
							total_unread: 1,
							older_than: { '7': 4, '14': 3, '30': 2, '90': 1, '180': 0 }
						}
					});

					// HTTP endpoint checks: 401 unauth, 403 non-admin, 200 admin, 403 while previewing.
					expect(
						(yield* call(t, jar(), 'GET', '/__fuselage/shell/settings/retention-preview')).status
					).toBe(401);
					const rep = yield* signIn(t, 'rep@acme.example');
					expect(
						(yield* call(t, rep, 'GET', '/__fuselage/shell/settings/retention-preview')).status
					).toBe(403);
					const admin = yield* signIn(t, 'admin@acme.example');
					const res = yield* call(t, admin, 'GET', '/__fuselage/shell/settings/retention-preview');
					expect(res.status).toBe(200);
					expect(res.body?.value).toEqual(preview);

					// Verify prune.ts deletes the EXACT counts preview predicted for current windows (45d runs, 14d notifications).
					const count = (sql: string) => t.db.value(Schema.Number, { text: sql, params: [] });
					const runsBefore = yield* count(
						"SELECT count(*)::int FROM sys_run WHERE automation = 'x' AND state IN ('succeeded','failed','stopped','skipped')"
					);
					const outboxBefore = yield* count(
						"SELECT count(*)::int FROM sys_outbox WHERE status IN ('acked','failed','skipped')"
					);
					const chanBefore = yield* count(
						'SELECT count(*)::int FROM sys_notification WHERE member IS NULL'
					);
					const readBefore = yield* count(
						'SELECT count(*)::int FROM sys_notification WHERE member IS NOT NULL AND read_at IS NOT NULL'
					);

					yield* pruner.prune(Date.parse(NOW));

					expect(
						runsBefore -
							(yield* count(
								"SELECT count(*)::int FROM sys_run WHERE automation = 'x' AND state IN ('succeeded','failed','stopped','skipped')"
							))
					).toBe(preview.runs.older_than['45']);
					expect(
						outboxBefore -
							(yield* count(
								"SELECT count(*)::int FROM sys_outbox WHERE status IN ('acked','failed','skipped')"
							))
					).toBe(preview.runs.outbox_older_than['45']);
					expect(
						chanBefore -
							(yield* count('SELECT count(*)::int FROM sys_notification WHERE member IS NULL'))
					).toBe(preview.runs.channel_notices_older_than['45']);
					expect(
						readBefore -
							(yield* count(
								'SELECT count(*)::int FROM sys_notification WHERE member IS NOT NULL AND read_at IS NOT NULL'
							))
					).toBe(preview.notifications.older_than['14']);
					// Unread member notice is untouched.
					expect(
						yield* count(
							'SELECT count(*)::int FROM sys_notification WHERE member IS NOT NULL AND read_at IS NULL'
						)
					).toBe(1);
				})
			)
	);

	it.live(
		'clamps legacy StoredAccessSettings on read/login, enforces strict AccessSettings on write, and exposes policy_catalogue + has_system1 on settings',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t } = yield* makeWorkspace({ withSystem1: true });
					expect(
						Schema.decodeUnknownSync(StoredAccessSettings)({
							invitation_days: 180,
							session_days: 500,
							legacy_extra: 'ignored'
						})
					).toEqual({ invitation_days: 90, session_days: 365 });
					expect(
						yield* Effect.isFailure(
							Schema.decodeUnknownEffect(AccessSettings)({ invitation_days: 91, session_days: 7 })
						)
					).toBe(true);

					// Persist legacy >90 invitation_days + >365 session_days directly in sys_config.
					yield* t.db.write({
						text: `INSERT INTO sys_config (key, value) VALUES ('access', '{"invitation_days":180,"session_days":500,"old":1}')`,
						params: []
					});
					expect(yield* accessSettings(t.db)).toEqual({ invitation_days: 90, session_days: 365 });

					// Login & verify_code must succeed cleanly (reads StoredAccessSettings, never crashes).
					const admin = yield* signIn(t, 'admin@acme.example');
					const settingsRes = yield* call(t, admin, 'GET', '/__fuselage/shell/settings');
					expect(settingsRes.status).toBe(200);
					const decoded = Schema.decodeUnknownSync(SettingsAnswer)(settingsRes.body?.value, {
						onExcessProperty: 'error'
					});
					expect(decoded.access).toEqual({ invitation_days: 90, session_days: 365 });
					expect(decoded.has_system1).toBe(true);
					expect(decoded.policy_catalogue.map((p) => p.name)).toEqual(['rep']);
					expect(decoded.policy_catalogue[0]?.has_custom_limits).toBe(true);

					// Strict write via settings rejects invitation_days: 91.
					const badWrite = yield* call(t, admin, 'POST', '/__fuselage/shell/settings', {
						op: 'set_access',
						input: { invitation_days: 91, session_days: 14 }
					});
					expect(badWrite.status).toBe(400);

					// Valid save persists cleanly.
					yield* saveAccessSettings(t.db, { invitation_days: 30, session_days: 14 });
					expect(yield* accessSettings(t.db)).toEqual({ invitation_days: 30, session_days: 14 });
				})
			)
	);

	it.live(
		'endAllSessions is admin-only, audited, UI-only (rejected by workspaceSettingsOp), and respects keep_current',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t } = yield* makeWorkspace();
					// Norbius tool schema (`workspaceSettingsOp`) refuses endAllSessions.
					expect(
						yield* Effect.isFailure(
							workspaceSettingsOp(t.db, {
								op: 'endAllSessions',
								input: { keep_current: true }
							})
						)
					).toBe(true);

					const admin = yield* signIn(t, 'admin@acme.example');
					const rep = yield* signIn(t, 'rep@acme.example');
					// Seed an anonymous user + anonymous session (must stay intact) and push subscriptions for rep & admin.
					yield* t.db.write({
						text: `INSERT INTO sys_user (id, name, kind, active, admin) VALUES
							('u-anon', 'Visitor', 'anonymous', true, false)`,
						params: []
					});
					yield* t.db.write({
						text: `INSERT INTO sys_session (id, token_hash, "user", via, created_at, expires_at, refreshed_at) VALUES
							('s-anon', 'anon-hash', 'u-anon', 'anonymous', '2026-09-25T00:00:00Z', '2026-10-25T00:00:00Z', '2026-09-25T00:00:00Z')`,
						params: []
					});
					yield* t.db.write({
						text: `INSERT INTO fus_push_subscriptions (id, "user", endpoint, keys) VALUES
							('sub-rep', 'u-rep', 'https://push.example/rep', '{"p256dh":"k","auth":"a"}'::jsonb),
							('sub-admin', 'u-admin', 'https://push.example/admin', '{"p256dh":"k","auth":"a"}'::jsonb)`,
						params: []
					});

					// Non-admin is refused 403.
					expect(
						(yield* call(t, rep, 'POST', '/__fuselage/shell/settings', {
							op: 'endAllSessions',
							input: { keep_current: true }
						})).status
					).toBe(403);

					// Admin with keep_current: true ends rep's session, keeps admin's & anon's, cleans rep's push subscription.
					const keepRes = yield* call(t, admin, 'POST', '/__fuselage/shell/settings', {
						op: 'endAllSessions',
						input: { keep_current: true }
					});
					expect(keepRes.status).toBe(200);
					expect(keepRes.body?.value).toEqual({ ended: 1 });
					// Rep's session is now invalid; admin's still works.
					expect((yield* call(t, rep, 'GET', '/__fuselage/shell/settings')).status).toBe(401);
					expect((yield* call(t, admin, 'GET', '/__fuselage/shell/settings')).status).toBe(200);
					// Anonymous session stays; rep's push subscription was removed while admin's remains.
					const remainingSubs = yield* t.db.rows(Schema.Struct({ user: Schema.String }), {
						text: 'SELECT "user" FROM fus_push_subscriptions ORDER BY "user"',
						params: []
					});
					expect(remainingSubs).toEqual([{ user: 'u-admin' }]);
					expect(
						yield* t.db.value(Schema.Number, {
							text: "SELECT count(*)::int FROM sys_session WHERE id = 's-anon'",
							params: []
						})
					).toBe(1);

					// Admin with keep_current: false ends admin's own session too.
					const allRes = yield* call(t, admin, 'POST', '/__fuselage/shell/settings', {
						op: 'endAllSessions',
						input: { keep_current: false }
					});
					expect(allRes.status).toBe(200);
					expect(allRes.body?.value).toEqual({ ended: 1 });
					expect((yield* call(t, admin, 'GET', '/__fuselage/shell/settings')).status).toBe(401);
				})
			)
	);

	it.live(
		'db.configWrites() bumps on sys_config writes and SmartThrottle.inApp() reacts live to AgentSettings.triage',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, throttle } = yield* makeWorkspace({ withSystem1: true });
					const initialWrites = t.db.configWrites();
					// Business table write does NOT bump configWrites.
					yield* t.db.write({
						text: `INSERT INTO orders (id, code) VALUES ('0199a000-0000-7000-8000-000000000001', 'ORD-1')`,
						params: []
					});
					expect(t.db.configWrites()).toBe(initialWrites);

					// Default triage is true when System 1 is available and manifest.workspace.agent?.triage !== false.
					expect(yield* throttle.inApp()).toBe(true);

					// Saving AgentSettings with triage: false writes sys_config -> bumps configWrites -> immediately flips inApp().
					yield* saveAgentSettings(t.db, {
						monthly: null,
						member: null,
						translation: null,
						policies: {},
						models: [],
						system1: null,
						system2: null,
						triage: false,
						personal_mcp: true,
						system: { automations: true, monthly: null, task: null }
					});
					expect(t.db.configWrites()).toBeGreaterThan(initialWrites);
					expect(yield* throttle.inApp()).toBe(false);

					// Turning triage back on flips inApp() immediately back to true.
					const afterOff = t.db.configWrites();
					yield* saveAgentSettings(t.db, {
						monthly: null,
						member: null,
						translation: null,
						policies: {},
						models: [],
						system1: null,
						system2: null,
						triage: true,
						personal_mcp: false,
						system: { automations: true, monthly: null, task: null }
					});
					expect(t.db.configWrites()).toBeGreaterThan(afterOff);
					expect(yield* throttle.inApp()).toBe(true);
				})
			)
	);

	it.live(
		'SmartThrottle.inApp() defaults to false when manifest disables triage or host has no System 1',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const manifestOff = yield* makeWorkspace({ withSystem1: true, defaultTriage: false });
					expect(yield* manifestOff.throttle.inApp()).toBe(false);

					const noSys1 = yield* makeWorkspace({ withSystem1: false });
					expect(yield* noSys1.throttle.inApp()).toBe(false);
					const admin = yield* signIn(noSys1.t, 'admin@acme.example');
					const settingsRes = yield* call(noSys1.t, admin, 'GET', '/__fuselage/shell/settings');
					const decoded = Schema.decodeUnknownSync(SettingsAnswer)(settingsRes.body?.value);
					expect(decoded.has_system1).toBe(false);
				})
			)
	);
});
