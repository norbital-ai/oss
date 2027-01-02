// `ctx.settings.set_alerts`: which alerts administrators get, by the one operation the Settings page and a script share.
import { describe, expect, it } from '@effect/vitest';
import * as BunCrypto from '@effect/platform-bun/BunCrypto';
import type { Sql } from '@norbital-ai/host-api';
import { Effect } from 'effect';
import { RateWindows } from '../src/engine/access/rate.ts';
import type { Authority } from '../src/engine/contracts.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { make_identity_host } from '../src/engine/identity/session.ts';
import { saveAlertsSql } from '../src/engine/notifications/workspace.sql.ts';
import { DEFAULT_WORKSPACE_ALERTS } from '../src/protocol/shell-schemas.ts';
import { applyWorkspaceSettings, workspaceSettingsOp } from '../src/shell/settings/data.ts';
import { manifest } from './engine-fixture.ts';

/** What a save of the alerts never uses: it makes nothing due. */
const context = { wake: { at: () => Effect.void, settle: () => Effect.void } };
const stored = { ...DEFAULT_WORKSPACE_ALERTS, maintenance: false };
const person = (admin: boolean): Authority => ({
	key: 'member',
	actor: {
		kind: 'member',
		id: 'u1',
		email: 'ada@example.test',
		phone: null,
		external: false,
		teams: [],
		team_path: [],
		admin,
		party: null
	},
	admin,
	policies: [],
	models: {},
	automations: [],
	capabilities: { apps: [], syncs: [], tools: [], personal_connections: [] },
	limits: [],
	teamTree: []
});
/** A tenant whose `sys_config` holds `stored`, and what is written to it. */
const tenant = Effect.gen(function* () {
	const written: Sql[] = [];
	const db = TenantDb.typed({
		read: (statements) =>
			Effect.succeed(
				statements.map(() => ({ rows: [{ value: JSON.stringify(stored) }], affected: 1 }))
			),
		write: (statement) =>
			Effect.sync(() => {
				written.push(statement);
				return { rows: [], affected: 1 };
			}),
		transaction: () => Effect.die(new Error('Saving the alerts takes one statement.'))
	});
	const identity = yield* make_identity_host({
		db,
		now: Effect.sync(() => new Date('2027-01-01T00:00:00Z')),
		windows: new RateWindows(),
		keys: { session: Buffer.alloc(32), ipMac: Buffer.alloc(32) },
		public_url: 'https://workspace.test'
	}).pipe(Effect.provide(BunCrypto.layer));
	return { db, identity, written };
});

describe('ctx.settings.set_alerts', () => {
	it.effect('changes the alerts it names and keeps the others as they stand', () =>
		Effect.gen(function* () {
			const { db, identity, written } = yield* tenant;
			const op = yield* workspaceSettingsOp(db, {
				op: 'set_alerts',
				input: { deployments: false, ai_spend_threshold_pct: null }
			});
			const next = { ...stored, deployments: false, ai_spend_threshold_pct: null };
			expect(yield* applyWorkspaceSettings(identity, manifest, person(true), op, context)).toEqual(
				next
			);
			expect(written).toEqual([saveAlertsSql(next)]);
		})
	);
	it.effect('refuses a key that is no alert, and a threshold that is no percentage', () =>
		Effect.gen(function* () {
			const { db } = yield* tenant;
			for (const input of [{ weather: true }, { ai_spend_threshold_pct: 0 }])
				expect(
					yield* Effect.flip(workspaceSettingsOp(db, { op: 'set_alerts', input }))
				).toMatchObject({ code: 'invalid' });
		})
	);
	it.effect('is an administrator’s alone', () =>
		Effect.gen(function* () {
			const { db, identity, written } = yield* tenant;
			const op = yield* workspaceSettingsOp(db, {
				op: 'set_alerts',
				input: { deployments: false }
			});
			expect(
				yield* Effect.flip(applyWorkspaceSettings(identity, manifest, person(false), op, context))
			).toMatchObject({ code: 'forbidden' });
			expect(written).toEqual([]);
		})
	);
});
