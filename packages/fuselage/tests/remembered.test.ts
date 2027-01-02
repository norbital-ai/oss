// What a generation remembers of its database, by the statements it sends: access is read again for a write that can
// change it and for no other, and an automation switched off while its memo reads is seen at the next slot.
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import type { RawDb, Rows, Sql } from '@norbital-ai/host-api';
import { purgeProposals } from '../src/engine/approvals/erase.ts';
import { readGuardBaseline } from '../src/engine/approvals/read-guards.sql.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import { MEMO_MS } from '../src/engine/db/held.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { turnedOff } from '../src/engine/runs/index.ts';
import { Chain } from '../src/engine/write/sql.ts';

const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {},
	relationships: {},
	exposures: {},
	integrations: {},
	policies: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};
const NONE: Rows = { rows: [], affected: 0 };
const MEMBER: Rows = {
	rows: [
		{
			id: 'u1',
			email: null,
			phone: null,
			kind: 'staff',
			active: true,
			admin: false,
			team: null,
			party: null,
			signup: false,
			revision: 1
		}
	],
	affected: 0
};
/** A workspace of one member, and the table each statement read, in order. */
const workspace = () => {
	const read: string[] = [];
	const db = TenantDb.typed({
		read: (statements) =>
			Effect.sync(() =>
				statements.map(({ text }) => {
					const table = /FROM (sys_\w+|fus_\w+)/.exec(text)?.[1] ?? text;
					read.push(table);
					return table === 'sys_user' ? MEMBER : NONE;
				})
			),
		write: () => Effect.succeed(NONE),
		transaction: (batch) => Effect.succeed(batch.statements.map(() => NONE))
	});
	return { db, read };
};

describe('remembered access', () => {
	it.effect(
		'a write reads again only what it can have changed; the session memo bounds the rest',
		() =>
			Effect.gen(function* () {
				const { db, read } = workspace();
				const authorities = new Authorities(manifest, 'r1', { cache: 'session' });
				/** The tables one request of this member reads to know what they may do. */
				const asks = Effect.gen(function* () {
					read.length = 0;
					expect((yield* authorities.member(db, 'bootstrap', 'u1'))?.actor.kind).toBe('member');
					return read.toSorted();
				});
				const all = ['fus_approvals', 'sys_config', 'sys_team', 'sys_user'];
				expect(yield* asks).toEqual(all);
				expect(yield* asks).toEqual([]);
				// a streaming reply saves its text about twice a second
				yield* db.write({
					text: 'UPDATE sys_message SET content = $1 WHERE id = $2',
					params: ['', '']
				});
				yield* db.transaction({
					statements: [{ text: 'INSERT INTO "orders" (title) VALUES ($1)', params: [''] }]
				});
				expect(yield* asks).toEqual([]);
				yield* db.write({ text: 'UPDATE fus_approvals SET step = step + 1', params: [] });
				expect(yield* asks).toEqual(['fus_approvals']);
				yield* db.write({
					text: 'INSERT INTO sys_config (key, value) VALUES ($1, $2)',
					params: ['', '']
				});
				expect(yield* asks).toEqual(['sys_config']);
				// another activation's write is seen within the memo
				yield* TestClock.adjust(MEMO_MS);
				expect(yield* asks).toEqual(all);
			})
	);

	it.effect('a statement that writes approvals counts, one that only reads them does not', () =>
		Effect.gen(function* () {
			const { db } = workspace();
			const counts = (statement: Sql) =>
				Effect.gen(function* () {
					const before = db.approvalWrites();
					yield* db.write(statement);
					return db.approvalWrites() - before;
				});
			const erased = new Chain();
			purgeProposals(erased, 'a.closed_at < now()');
			expect(yield* counts(erased.sql('true AS done'))).toBe(1);
			const guarded = readGuardBaseline(
				'0192e5b0-0000-7000-8000-000000000001',
				{ sourceEpoch: 'e', fingerprints: [], tables: [] },
				'e'
			);
			expect(yield* counts(guarded)).toBe(1);
			for (const text of [
				'WITH x AS (SELECT 1) INSERT INTO fus_approvals (id) SELECT 1 FROM x',
				'update "fus_approvals" a set step = 1',
				'WITH h AS (SELECT 1), u AS (UPDATE fus_approvals a SET records = h.records FROM h) SELECT 1'
			])
				expect(yield* counts({ text, params: [] }), text).toBe(1);
			for (const text of [
				'INSERT INTO fus_approval_effect (request) SELECT id FROM fus_approvals',
				'UPDATE orders SET note = (SELECT state FROM fus_approvals LIMIT 1)'
			])
				expect(yield* counts({ text, params: [] }), text).toBe(0);
		})
	);
});

describe('remembered switches', () => {
	it.effect('an automation switched off while the switches are read is off at the next slot', () =>
		Effect.gen(function* () {
			let off: readonly string[] = [],
				reads = 0;
			const reading = yield* Deferred.make<void>(),
				answer = yield* Deferred.make<void>();
			const raw: RawDb = {
				// the row as the read's snapshot saw it, answered once the test lets it
				read: () =>
					Effect.gen(function* () {
						reads++;
						const seen = JSON.stringify(off);
						yield* Deferred.succeed(reading, undefined);
						yield* Deferred.await(answer);
						return [{ rows: [{ value: seen }], affected: 1 }];
					}),
				write: () =>
					Effect.sync(() => {
						off = ['nightly'];
						return NONE;
					}),
				transaction: () => Effect.die(new Error('unused'))
			};
			const db = TenantDb.typed(raw),
				isOff = turnedOff(db);
			const slot = yield* Effect.forkChild(isOff('nightly', 0));
			yield* Deferred.await(reading);
			yield* db.write({
				text: "INSERT INTO sys_config (key, value) VALUES ('automations.disabled', $1)",
				params: ['["nightly"]']
			});
			yield* Deferred.succeed(answer, undefined);
			// this slot began before the switch
			expect(yield* Fiber.join(slot)).toBe(false);
			expect(yield* isOff('nightly', 1)).toBe(true);
			expect(yield* isOff('nightly', 2)).toBe(true);
			expect(reads).toBe(2);
		})
	);
});
