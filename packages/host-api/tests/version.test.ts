import { describe, expect, it } from 'vitest';
import { HOST_API_VERSION, SUPPORTED_HOST_API_VERSIONS, supports } from '../src/version.ts';

describe('a host serves supported HOST_API versions', () => {
	it('accepts v1, v2 and v3 and refuses other versions and invalid numbers', () => {
		expect(SUPPORTED_HOST_API_VERSIONS).toEqual([1, 2, 3]);
		expect(HOST_API_VERSION).toBe(3);
		expect(supports(1)).toBe(true);
		expect(supports(2)).toBe(true);
		expect(supports(3)).toBe(true);
		expect(supports(HOST_API_VERSION)).toBe(true);
		for (const version of [0, -1, HOST_API_VERSION + 1, 19.5, NaN, Infinity])
			expect(supports(version)).toBe(false);
	});
});
