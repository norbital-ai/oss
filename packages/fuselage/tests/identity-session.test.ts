import { describe, expect, it } from '@effect/vitest';
import * as BunCrypto from '@effect/platform-bun/BunCrypto';
import { Clock, Effect, Result } from 'effect';
import { TestClock } from 'effect/testing';
import { RateWindows } from '../src/engine/access/rate.ts';
import type { RowData } from '../src/engine/contracts.ts';
import { MEMO_MS } from '../src/engine/db/held.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { DbError } from '@norbital-ai/host-api';
import { authenticate, defaultName, make_identity_host } from '../src/engine/identity/session.ts';

/** An identity host whose native database answers one session row (or fails), counting reads; `later` moves its clock past the session memo. */
const host = Effect.fnUntraced(function* (
	answer: () => Effect.Effect<readonly RowData[], DbError>
) {
	let reads = 0;
	const at = Date.parse('2026-09-26T00:00:00Z');
	const db = TenantDb.typed({
		read: () =>
			Effect.gen(function* () {
				reads++;
				return [{ rows: yield* answer(), affected: 0 }];
			}),
		write: () => Effect.succeed({ rows: [], affected: 0 }),
		transaction: () => Effect.die(new Error('unused'))
	});
	const h = yield* make_identity_host({
		db,
		now: Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(at + ms))),
		windows: new RateWindows(),
		keys: { session: Buffer.alloc(32), ipMac: Buffer.alloc(32) },
		public_url: 'https://w.test'
	}).pipe(Effect.provide(BunCrypto.layer));
	return { h, reads: () => reads, later: TestClock.adjust(MEMO_MS) };
});
const row = {
	id: 's1',
	user: 'u1',
	impersonated_by: null,
	agent: null,
	via: 'code',
	refreshed_at: '2026-09-26T00:00:00Z',
	last_seen: '2026-09-26T00:00:00Z',
	expires_at: '2026-10-03T00:00:00Z',
	access: '{}'
};

describe('session authentication', () => {
	it.effect('checks a previously accepted token again after its row is removed', () =>
		Effect.gen(function* () {
			let rows: readonly RowData[] = [row];
			const t = yield* host(() => Effect.succeed(rows));
			expect(yield* authenticate(t.h, 'tok')).toEqual({
				user: 'u1',
				session: 's1',
				impersonatedBy: null,
				agent: null,
				expiresAt: expect.any(Number)
			});
			expect(t.reads()).toBe(1);
			rows = [];
			expect(t.h.db.identityWrites()).toBe(0);
			// within the memo the accepted session answers from memory; past it, the removed row refuses
			expect(yield* authenticate(t.h, 'tok')).toMatchObject({ user: 'u1' });
			expect(t.reads()).toBe(1);
			yield* t.later;
			expect(yield* Effect.flip(authenticate(t.h, 'tok'))).toMatchObject({ code: 'not_member' });
			expect(t.reads()).toBe(2);
		})
	);

	it.effect('preserves the difference between a missing session and a database failure', () =>
		Effect.gen(function* () {
			let answer: () => Effect.Effect<readonly RowData[], DbError> = () => Effect.succeed([]);
			const t = yield* host(() => answer());
			const absent = yield* Effect.result(authenticate(t.h, 'tok'));
			expect(Result.isFailure(absent) && absent.failure).toMatchObject({
				_tag: 'IdentityRefusal',
				code: 'not_member'
			});
			const failure = DbError.make('08006', 'db down');
			answer = () => Effect.fail(failure);
			yield* t.later;
			const unavailable = yield* Effect.result(authenticate(t.h, 'tok'));
			expect(Result.isFailure(unavailable) && unavailable.failure).toBe(failure);
			answer = () => Effect.succeed([row]);
			expect(yield* authenticate(t.h, 'tok')).toMatchObject({ user: 'u1' });
			expect(t.reads()).toBe(3);
		})
	);

	it.effect(
		'keeps an accepted session across a notice write that only reads people; a write to people reads it again',
		() =>
			Effect.gen(function* () {
				const t = yield* host(() => Effect.succeed([row]));
				expect(yield* authenticate(t.h, 'tok')).toMatchObject({ user: 'u1' });
				// a notice's delivery job reads its recipient from sys_user: no person or session changes
				yield* t.h.db.write({
					text: `WITH sent AS (INSERT INTO sys_notification (id, member) VALUES ($1, $2) RETURNING id, member)
					INSERT INTO sys_run (automation, input) SELECT 'mail', jsonb_build_object('ids', jsonb_agg(n.id))
					FROM sent n WHERE EXISTS (SELECT 1 FROM sys_user u WHERE u.id = n.member AND u.active)`,
					params: ['n1', 'u1']
				});
				expect(t.h.db.identityWrites()).toBe(0);
				expect(yield* authenticate(t.h, 'tok')).toMatchObject({ user: 'u1' });
				expect(t.reads()).toBe(1);
				yield* t.h.db.write({
					text: 'UPDATE "sys_user" t SET active = false WHERE t.id = $1',
					params: ['u1']
				});
				expect(t.h.db.identityWrites()).toBe(1);
				expect(yield* authenticate(t.h, 'tok')).toMatchObject({ user: 'u1' });
				expect(t.reads()).toBe(2);
			})
	);

	it.effect('reads the database of the identity host receiving the token', () =>
		Effect.gen(function* () {
			const a = yield* host(() => Effect.succeed([row])),
				b = yield* host(() => Effect.succeed([]));
			expect(yield* authenticate(a.h, 'tok')).toMatchObject({ user: 'u1' });
			const absent = yield* Effect.result(authenticate(b.h, 'tok'));
			expect(Result.isFailure(absent) && absent.failure).toMatchObject({
				_tag: 'IdentityRefusal',
				code: 'not_member'
			});
		})
	);
});

describe("a new member's default name (A12)", () => {
	it('is the email local part as title-cased words, never the raw handle', () => {
		expect(defaultName({ kind: 'email', value: 'mei.ling.tan@x.test' })).toBe('Mei Ling Tan');
		expect(defaultName({ kind: 'email', value: 'ada_lovelace-byron@x.test' })).toBe(
			'Ada Lovelace Byron'
		);
		expect(defaultName({ kind: 'email', value: 'ops@x.test' })).toBe('Ops');
		expect(defaultName({ kind: 'phone', value: '+6581234567' })).toBe('+6581234567');
	});
});
