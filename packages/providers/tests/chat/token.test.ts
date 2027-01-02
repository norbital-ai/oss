import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { PlatformError } from '../../src/chat/adapter.ts';
import { loadToken, tokenCache } from '../../src/chat/token.ts';

describe('app token cache', () => {
	it.effect('fails a refused lookup with its PlatformError and asks again next time', () =>
		Effect.gen(function* () {
			const refused = new PlatformError('credentials refused', 401);
			let calls = 0;
			const tokens = yield* tokenCache(() =>
				loadToken(async () => {
					if (++calls === 1) throw refused;
					return { token: 'renewed', ttl: 1000 };
				})
			);
			expect(yield* Effect.flip(tokens.get())).toBe(refused);
			expect(yield* tokens.get()).toBe('renewed');
			expect(calls).toBe(2);
		})
	);

	it.effect('returns tokens with unusable expiry and refreshes on the next lookup', () =>
		Effect.gen(function* () {
			for (const ttl of [0, -1, Number.NaN]) {
				let calls = 0;
				const tokens = yield* tokenCache(() =>
					Effect.sync(() => ({ token: `token-${++calls}`, ttl }))
				);
				expect(yield* tokens.get()).toBe('token-1');
				expect(yield* tokens.get()).toBe('token-2');
				expect(calls).toBe(2);
			}
		})
	);
});
