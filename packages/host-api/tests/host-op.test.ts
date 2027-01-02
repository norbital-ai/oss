import assert from 'node:assert/strict';
import { describe, it } from '@effect/vitest';
import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import {
	OP_HEADERS,
	OP_WINDOW_MS,
	sign_op,
	verify_op,
	type NonceStore,
	type OpKey
} from '../src/op.ts';

const key: OpKey = { secret: 'test-secret', scope: 'acme' };
const NOW = Date.parse('2026-10-14T00:00:00.000Z');
const body = JSON.stringify({ input: { user: 'u1' } });
/** A durable store as a host keeps one: a nonce is accepted once. */
const store = (): NonceStore & { seen: Set<string> } => {
	const seen = new Set<string>();
	return {
		seen,
		claim: (nonce) =>
			Effect.sync(() => {
				if (seen.has(nonce)) return false;
				seen.add(nonce);
				return true;
			})
	};
};
const request = (headers: { readonly [h: string]: string }) =>
	new Request('https://acme.example/__fuselage/ops', { method: 'POST', headers, body });
/** The refusal reason, or the operation name. */
const outcome = (headers: { readonly [h: string]: string }, nonces: NonceStore, signed = body) =>
	verify_op(key, request(headers), signed, nonces).pipe(
		Effect.catchTag('OpRefused', (e) => Effect.succeed(`refused:${e.reason}`))
	);

describe('std/host-op', () => {
	it.effect('accepts a fresh signed operation once, then refuses its replay', () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(NOW);
			const nonces = store(),
				headers = sign_op(key, 'acme.example', 'session.mint', body, NOW);
			assert.equal(headers[OP_HEADERS.op], 'session.mint');
			assert.equal(yield* outcome(headers, nonces), 'session.mint');
			assert.equal(yield* outcome(headers, nonces), 'refused:replayed');
		})
	);

	it.effect('refuses a timestamp outside the window either way', () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(NOW);
			const nonces = store();
			assert.equal(
				yield* outcome(
					sign_op(key, 'acme.example', 'host.ping', body, NOW - OP_WINDOW_MS - 1),
					nonces
				),
				'refused:stale'
			);
			assert.equal(
				yield* outcome(
					sign_op(key, 'acme.example', 'host.ping', body, NOW + OP_WINDOW_MS + 1),
					nonces
				),
				'refused:stale'
			);
			assert.equal(
				yield* outcome(sign_op(key, 'acme.example', 'host.ping', body, NOW - OP_WINDOW_MS), nonces),
				'host.ping'
			);
			assert.equal(nonces.seen.size, 1);
		})
	);

	it.effect(
		'a store that prunes as `NonceStore` says refuses every replay, whatever clock signed',
		() =>
			Effect.gen(function* () {
				const claimed = new Map<string, number>();
				const pruned: NonceStore = {
					claim: (nonce, at) =>
						Effect.sync(() => {
							for (const [held, since] of claimed)
								if (since < at - 2 * OP_WINDOW_MS) claimed.delete(held);
							if (claimed.has(nonce)) return false;
							claimed.set(nonce, at);
							return true;
						})
				};
				const send = (headers: { readonly [h: string]: string }, after: number) =>
					Effect.andThen(TestClock.setTime(NOW + after), outcome(headers, pruned));
				// the signer's clock runs a whole window ahead, so the signature stays fresh for two
				const ahead = sign_op(key, 'acme.example', 'host.ping', body, NOW + OP_WINDOW_MS);
				assert.equal(yield* send(ahead, 0), 'host.ping');
				assert.equal(yield* send(ahead, OP_WINDOW_MS), 'refused:replayed');
				assert.equal(yield* send(ahead, OP_WINDOW_MS + 1), 'refused:replayed');
				assert.equal(yield* send(ahead, 2 * OP_WINDOW_MS), 'refused:replayed');
				assert.equal(yield* send(ahead, 2 * OP_WINDOW_MS + 1), 'refused:stale');
				// and the store does not grow for ever
				const later = NOW + 2 * OP_WINDOW_MS + 1;
				assert.equal(
					yield* send(sign_op(key, 'acme.example', 'host.ping', body, later), later - NOW),
					'host.ping'
				);
				assert.equal(claimed.size, 1);
			})
	);

	it.effect('refuses a bad MAC: another secret, scope, host, operation or body', () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(NOW);
			const nonces = store();
			const forged = [
				sign_op({ ...key, secret: 'other' }, 'acme.example', 'host.ping', body, NOW),
				sign_op({ ...key, scope: 'other' }, 'acme.example', 'host.ping', body, NOW),
				sign_op(key, 'other.example', 'host.ping', body, NOW),
				{ ...sign_op(key, 'acme.example', 'host.ping', body, NOW), [OP_HEADERS.op]: 'session.mint' }
			];
			for (const headers of forged)
				assert.equal(yield* outcome(headers, nonces), 'refused:bad_signature');
			assert.equal(
				yield* outcome(sign_op(key, 'acme.example', 'host.ping', body, NOW), nonces, '{}'),
				'refused:bad_signature'
			);
			assert.equal(nonces.seen.size, 0);
		})
	);

	it.effect('refuses an unsigned request before anything else', () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(NOW);
			const nonces = store(),
				signed = sign_op(key, 'acme.example', 'host.ping', body, NOW);
			assert.equal(yield* outcome({}, nonces), 'refused:unsigned');
			assert.equal(
				yield* outcome({ ...signed, [OP_HEADERS.nonce]: 'short' }, nonces),
				'refused:unsigned'
			);
		})
	);
});
