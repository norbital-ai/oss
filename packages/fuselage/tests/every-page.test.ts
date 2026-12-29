import { describe, expect, it } from '@effect/vitest';
import { Schema } from 'effect';
import type { Cursor } from '@norbital-ai/store';
import { everyPage, type PageRead } from '../src/page/every-page.ts';

const CursorSchema: Schema.Codec<Cursor> = Schema.declare(
	(value: unknown): value is Cursor => typeof value === 'string' && value.length > 0
);
const cursor = (value: string): Cursor => Schema.decodeUnknownSync(CursorSchema)(value);

describe('page/everyPage', () => {
	it('eagerly starts page 1, hides partial prefixes until the last page arrives, and prunes stale cursors', () => {
		const c2 = cursor('2');
		const c3 = cursor('3');
		const pages = new Map<
			Cursor | null,
			{
				current: { readonly rows: readonly number[]; readonly next: Cursor | null } | undefined;
				error: string | undefined;
			}
		>([
			[null, { current: { rows: [1, 2], next: c2 }, error: undefined }],
			[c2, { current: undefined, error: undefined }],
			[c3, { current: { rows: [5], next: null }, error: undefined }]
		]);
		const asked: (Cursor | null)[] = [];
		const all = everyPage<number, string>((after): PageRead<number, string> => {
			asked.push(after);
			return (
				pages.get(after) ?? {
					current: { rows: [], next: null },
					error: undefined
				}
			);
		});

		expect(asked).toEqual([null]);
		expect(all.current).toBeUndefined();
		expect(all.error).toBeUndefined();
		expect(asked).toEqual([null, c2]);

		pages.set(c2, { current: { rows: [3, 4], next: c3 }, error: undefined });
		const ref2 = pages.get(c2);
		expect(ref2).toBeDefined();
		// Mutate existing handle in place (matching reactive Query handles)
		const firstCall = everyPage<number, string>((after) => {
			const box = pages.get(after);
			if (box === undefined) return { current: undefined, error: undefined };
			return {
				get current() {
					return box.current;
				},
				get error() {
					return box.error;
				}
			};
		});
		expect(firstCall.current).toEqual([1, 2, 3, 4, 5]);
		expect(firstCall.error).toBeUndefined();

		// When page 2 reloads (becomes undefined), retained whole snapshot stays available
		const box2 = pages.get(c2);
		if (box2 !== undefined) box2.current = undefined;
		expect(firstCall.current).toEqual([1, 2, 3, 4, 5]);

		// When results shrink to one page, stale cursors are pruned and new snapshot takes effect
		const box1 = pages.get(null);
		if (box1 !== undefined) box1.current = { rows: [10], next: null };
		expect(firstCall.current).toEqual([10]);
	});

	it('propagates page errors and terminates on cyclic cursors', () => {
		const c1 = cursor('loop');
		const failing = everyPage<number, string>((after) =>
			after === null
				? { current: { rows: [1], next: c1 }, error: undefined }
				: { current: undefined, error: 'boom' }
		);
		expect(failing.error).toBe('boom');
		expect(failing.current).toBeUndefined();

		const cyclic = everyPage<number, string>((after) =>
			after === null
				? { current: { rows: [1], next: c1 }, error: undefined }
				: { current: { rows: [2], next: c1 }, error: undefined }
		);
		expect(cyclic.current).toEqual([1, 2]);
	});
});
