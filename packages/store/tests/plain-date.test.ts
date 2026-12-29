import { describe, expect, it } from 'vitest';
import { PlainDate } from '../src/values.ts';

describe('PlainDate.addDays and PlainDate.diffDays', () => {
	it('handles leap years and non-leap years accurately', () => {
		expect(PlainDate.addDays(PlainDate.make('2024-02-28'), 1)).toBe('2024-02-29');
		expect(PlainDate.addDays(PlainDate.make('2024-02-29'), 1)).toBe('2024-03-01');
		expect(PlainDate.addDays(PlainDate.make('2023-02-28'), 1)).toBe('2023-03-01');
		expect(PlainDate.addDays(PlainDate.make('2000-02-28'), 1)).toBe('2000-02-29');
		expect(PlainDate.addDays(PlainDate.make('1900-02-28'), 1)).toBe('1900-03-01');
		expect(PlainDate.addDays(PlainDate.make('2024-03-01'), -1)).toBe('2024-02-29');
		expect(PlainDate.addDays(PlainDate.make('2023-03-01'), -1)).toBe('2023-02-28');
	});

	it('handles month, year, and low-year rollovers', () => {
		expect(PlainDate.addDays(PlainDate.make('2025-01-31'), 1)).toBe('2025-02-01');
		expect(PlainDate.addDays(PlainDate.make('2025-12-31'), 1)).toBe('2026-01-01');
		expect(PlainDate.addDays(PlainDate.make('2026-01-01'), -1)).toBe('2025-12-31');
		expect(PlainDate.addDays(PlainDate.make('2024-01-01'), 366)).toBe('2025-01-01');
		expect(PlainDate.addDays(PlainDate.make('2025-01-01'), 365)).toBe('2026-01-01');
		expect(PlainDate.addDays(PlainDate.make('0001-01-01'), 365)).toBe('0002-01-01');
		expect(PlainDate.addDays(PlainDate.make('2026-06-15'), 0)).toBe('2026-06-15');
	});

	it('handles negative offsets', () => {
		expect(PlainDate.addDays(PlainDate.make('2026-03-15'), -30)).toBe('2026-02-13');
		expect(PlainDate.addDays(PlainDate.make('2025-01-01'), -366)).toBe('2024-01-01');
		expect(PlainDate.addDays(PlainDate.make('2026-01-01'), -365)).toBe('2025-01-01');
	});

	it('rejects non-integer, non-finite, or out-of-range offsets with RangeError', () => {
		const base = PlainDate.make('2026-01-15');
		expect(() => PlainDate.addDays(base, 1.5)).toThrow(RangeError);
		expect(() => PlainDate.addDays(base, -0.1)).toThrow(RangeError);
		expect(() => PlainDate.addDays(base, Number.NaN)).toThrow(RangeError);
		expect(() => PlainDate.addDays(base, Number.POSITIVE_INFINITY)).toThrow(RangeError);
		expect(() => PlainDate.addDays(base, Number.NEGATIVE_INFINITY)).toThrow(RangeError);
		expect(() => PlainDate.addDays(PlainDate.make('0001-01-01'), -1)).toThrow(RangeError);
		expect(() => PlainDate.addDays(PlainDate.make('9999-12-31'), 1)).toThrow(RangeError);
	});

	it('computes exact integer diffDays (a - b)', () => {
		expect(PlainDate.diffDays(PlainDate.make('2026-06-15'), PlainDate.make('2026-06-15'))).toBe(0);
		expect(PlainDate.diffDays(PlainDate.make('2026-06-20'), PlainDate.make('2026-06-15'))).toBe(5);
		expect(PlainDate.diffDays(PlainDate.make('2026-06-15'), PlainDate.make('2026-06-20'))).toBe(-5);
		expect(PlainDate.diffDays(PlainDate.make('2025-01-01'), PlainDate.make('2024-01-01'))).toBe(
			366
		);
		expect(PlainDate.diffDays(PlainDate.make('2026-01-01'), PlainDate.make('2025-01-01'))).toBe(
			365
		);
		expect(PlainDate.diffDays(PlainDate.make('2024-03-01'), PlainDate.make('2024-02-28'))).toBe(2);
		expect(PlainDate.diffDays(PlainDate.make('2023-03-01'), PlainDate.make('2023-02-28'))).toBe(1);
		const start = PlainDate.make('2024-02-29');
		for (const offset of [-1000, -366, -1, 0, 1, 365, 1461]) {
			expect(PlainDate.diffDays(PlainDate.addDays(start, offset), start)).toBe(offset);
		}
	});
});
