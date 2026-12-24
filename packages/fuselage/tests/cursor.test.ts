import { describe, expect, it } from '@effect/vitest';
import { Schema } from 'effect';
import { Base64Url } from 'effect/encoding';
import { encode_cursor } from '@norbital-ai/store';
import { CursorPayload } from '../../store/src/cursor.ts';

describe('page cursor codec', () => {
	it('retains issued cursors with Unicode and null keys', () => {
		for (const keys of [[], [null], ["quoted ' note \\ 🔒", '東京', null]]) {
			const wire = encode_cursor('query-hash', keys);
			const payload = Schema.decodeUnknownSync(CursorPayload)(wire);
			expect(payload).toEqual({ h: 'query-hash', k: keys });
			expect(Schema.encodeSync(CursorPayload)(payload)).toBe(wire);
		}
	});

	it('rejects malformed wire encodings, UTF-8, JSON and payloads', () => {
		const wire = encode_cursor('query-hash', [null]);
		const malformed = [
			null,
			[],
			{},
			{ h: 'query-hash' },
			{ h: 1, k: [] },
			{ h: 'query-hash', k: null },
			{ h: 'query-hash', k: [{}] },
			{ h: 'query-hash', k: [1] },
			{ h: 'query-hash', k: [true] }
		];
		for (const value of [
			42,
			'',
			'!',
			`${wire}=`,
			`${wire}\n`,
			Base64Url.encode('{'),
			Base64Url.encode(
				new Uint8Array([123, 34, 104, 34, 58, 34, 255, 34, 44, 34, 107, 34, 58, 91, 93, 125])
			),
			...malformed.map((value) => Base64Url.encode(JSON.stringify(value)))
		])
			expect(() => Schema.decodeUnknownSync(CursorPayload)(value)).toThrow();
	});
});
