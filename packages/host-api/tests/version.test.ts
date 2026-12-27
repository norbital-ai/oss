import { describe, expect, it } from 'vitest';
import { HOST_API_VERSION, SUPPORTED_HOST_API_VERSIONS, supports } from '../src/version.ts';

describe('a host serves supported HOST_API versions', () => {
	it('accepts the versions it lists and refuses other versions and invalid numbers', () => {
		expect(SUPPORTED_HOST_API_VERSIONS).toEqual([6, 7]);
		expect(HOST_API_VERSION).toBe(7);
		for (const version of SUPPORTED_HOST_API_VERSIONS) expect(supports(version)).toBe(true);
		for (const version of [0, -1, 5, HOST_API_VERSION + 1, 19.5, NaN, Infinity])
			expect(supports(version)).toBe(false);
	});
});
