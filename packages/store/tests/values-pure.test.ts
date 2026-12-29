import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256Hex, sha256HexBytes } from '../src/values-pure.ts';

describe('values-pure zero-dependency SHA-256', () => {
	it('matches official FIPS 180-4 test vectors', () => {
		expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
		expect(sha256Hex('abc')).toBe(
			'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
		);
		expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
			'248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
		);
		expect(
			sha256Hex(
				'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu'
			)
		).toBe('cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1');
	});

	it('matches node:crypto across padding boundaries, offset Uint8Array subarrays, and multi-byte UTF-8', () => {
		for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 129, 1024]) {
			const bytes = Uint8Array.from({ length }, (_, i) => (i * 41 + 197) & 0xff);
			const backing = new Uint8Array(length + 14).fill(0xaa);
			backing.set(bytes, 5);
			const slice = backing.subarray(5, 5 + length);
			const expected = createHash('sha256').update(bytes).digest('hex');
			expect(sha256HexBytes(slice)).toBe(expected);
			expect(slice).toEqual(bytes);
		}
		for (const text of [
			'café',
			'日本語テスト',
			'Norbius · 雪 🌌',
			'a'.repeat(55),
			'a'.repeat(56),
			'a'.repeat(64),
			'🚀'.repeat(40),
			'\ud800lone\udfff'
		]) {
			const expected = createHash('sha256').update(text, 'utf8').digest('hex');
			expect(sha256Hex(text)).toBe(expected);
		}
	});
});
