import { describe, expect, it } from 'vitest';
import { HOST_API_VERSION, SUPPORTED_HOST_API_VERSIONS, supports } from '../src/version.ts';

describe('a host serves supported HOST_API versions', () => {
	it('accepts v2 to v6 and refuses other versions and invalid numbers', () => {
		expect(SUPPORTED_HOST_API_VERSIONS).toEqual([2, 3, 4, 5, 6]);
		expect(HOST_API_VERSION).toBe(6);
		for (const version of SUPPORTED_HOST_API_VERSIONS) expect(supports(version)).toBe(true);
		for (const version of [0, -1, 1, HOST_API_VERSION + 1, 19.5, NaN, Infinity])
			expect(supports(version)).toBe(false);
	});
});
