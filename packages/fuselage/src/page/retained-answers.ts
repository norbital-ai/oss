// Inactive answers private to one page client: 64 and 4 MiB at most, each for 5 minutes. An answer leaves with its
// expiry, whether evicted, taken back on re-entry, dropped or cleared; re-entry paints it at once while the server
// confirms it (`same`) or answers anew, and a refusal takes it away.
import { Effect, FiberMap } from 'effect';
import type { Json } from '../decl/values.ts';

const BYTES = 4 * 1024 * 1024;
const ENTRIES = 64;

export const retained_answers = Effect.gen(function* () {
	const answers = new Map<string, { value: Json; bytes: number }>();
	const expiry = yield* FiberMap.make<string, void, never>();
	let bytes = 0;
	const evict = (key: string) => {
		bytes -= answers.get(key)?.bytes ?? 0;
		answers.delete(key);
	};
	// the timer holds its key alone, and the store replaces or interrupts it before a newer answer lands there
	const expire = (key: string) =>
		Effect.sleep('5 minutes').pipe(Effect.andThen(Effect.sync(() => evict(key))));
	const drop = (key: string) =>
		Effect.suspend(() => {
			evict(key);
			return FiberMap.remove(expiry, key);
		});
	return {
		/** The answer saved under `key`, which leaves the store. */
		take: (key: string) =>
			Effect.suspend(() => {
				const value = answers.get(key)?.value;
				return drop(key).pipe(Effect.as(value));
			}),
		drop,
		/** Replaces what `key` holds with `value`, if it fits; the oldest answers go until the rest fit too. */
		save: (key: string, value: Json | undefined) =>
			Effect.gen(function* () {
				yield* drop(key);
				if (value === undefined) return;
				const size = new TextEncoder().encode(JSON.stringify(value)).byteLength;
				if (size > BYTES) return;
				answers.set(key, { value, bytes: size });
				bytes += size;
				for (const oldest of answers.keys()) {
					if (bytes <= BYTES && answers.size <= ENTRIES) break;
					yield* drop(oldest);
				}
				yield* FiberMap.run(expiry, key, expire(key));
			}),
		clear: Effect.suspend(() => {
			answers.clear();
			bytes = 0;
			return FiberMap.clear(expiry);
		})
	};
});
