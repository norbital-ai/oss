// A name's initials go by grapheme, skip a suffix, and take the first and the last word.
import { expect, it } from 'vitest';
import { initials } from '../src/primitives/utils.ts';

it('takes the first and last word by grapheme, skipping a suffix', () => {
	expect(initials('Émile Zola')).toBe('ÉZ');
	expect(initials('Mary Ann Smith Jr.')).toBe('MS');
	expect(initials('林小明')).toBe('林小');
	expect(initials('👩‍💻 dev')).toBe('👩‍💻D');
	expect(initials('  zoe  ', 1)).toBe('Z');
	expect(initials('III')).toBe('II');
	expect(initials('   ')).toBe('');
});
