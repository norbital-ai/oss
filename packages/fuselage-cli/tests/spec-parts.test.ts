// A package's specs may be checked in several test files: together they check each spec, and none twice.
import { expect, it } from '@effect/vitest';
import { specsOfPart } from '../src/verify/platform-runner.ts';

it('the parts of a list hold each of its entries once, in parts of one size or one less', () => {
	for (let length = 0; length <= 30; length++)
		for (let of = 1; of <= 8; of++) {
			const specs = Array.from({ length }, (_, at) => `src/${at}.verify.tla.ts`);
			const parts = Array.from({ length: of }, (_, at) => specsOfPart(specs, [at + 1, of]));
			const held = parts.flat();
			expect(held).toHaveLength(length);
			expect(new Set(held)).toEqual(new Set(specs));
			const sizes = parts.map((part) => part.length);
			expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
		}
});
