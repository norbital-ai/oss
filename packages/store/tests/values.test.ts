import { describe, expect, it } from '@effect/vitest';
import { BigDecimal, Schema } from 'effect';
import { input_schema } from '../src/lang/kind.ts';
import { Decimal, PlainTime } from '../src/values.ts';

const decimal = BigDecimal.fromStringUnsafe;

describe('Decimal.text and PlainTime.parse', () => {
	it('writes a computed value with exactly its scale of places, rounded half away from zero', () => {
		expect(Decimal.text(decimal('12.5'), 2)).toBe('12.50');
		expect(Decimal.text(decimal('-2.345'), 2)).toBe('-2.35');
		expect(Decimal.text(decimal('-0.004'), 2)).toBe('0.00');
		expect(Decimal.text(decimal('1299.5'), 0)).toBe('1300');
	});
	it('never writes the exponent BigDecimal.format writes, so the decimal kind stores its text as it is', () => {
		const stored = Schema.decodeUnknownSync(input_schema({ kind: 'decimal', scale: 20 }));
		for (const [value, text] of [
			[decimal('0.00000000000000012'), '0.00000000000000012000'],
			[BigDecimal.make(12n, -20), '1200000000000000000000.00000000000000000000']
		] as const) {
			expect(BigDecimal.format(value)).toContain('e');
			expect(Decimal.text(value, 20)).toBe(text);
			expect(stored(text)).toBe(text);
		}
	});
	it('parses a time of day exactly as a time field takes it', () => {
		const stored = Schema.is(input_schema({ kind: 'time' }));
		for (const text of ['09:30', '23:59:59.250', '24:00', '9:30', '09:60', '09:30Z', ''])
			expect(PlainTime.parse(text)).toBe(stored(text) ? text : undefined);
		expect(PlainTime.parse('09:30')).toBe('09:30');
		expect(PlainTime.parse('24:00')).toBeUndefined();
	});
});
