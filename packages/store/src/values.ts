// Value types the store's literals and rows are made of: JSON. A decimal is its exact text, a date and an instant their
// branded ISO text; arithmetic on them is Effect's `BigDecimal` or zero-dep `ScaledDecimal` (`@norbital-ai/store/values-pure`).
import { BigDecimal } from 'effect';
import { decimal_text } from './lang/kind.ts';
import type { Decimal as DecimalText } from './values-pure.ts';

export type { Duration, Offset } from './lang/vars.ts';
export {
	DECIMAL_ZERO,
	Instant,
	PlainDate,
	PlainTime,
	absDecimal,
	addDecimal,
	atomicUpdate,
	cmpDecimal,
	divDecimal,
	formatDecimalFixed,
	getRow,
	maxDecimal,
	minDecimal,
	mulDecimal,
	negDecimal,
	parseDecimal,
	parseDecimalUnsafe,
	putRow,
	roundDecimal,
	subDecimal,
	type brand,
	type CasOutcome,
	type DatePeriod,
	type FileRef,
	type Id,
	type InstantPeriod,
	type Json,
	type Point,
	type RecordRef,
	type RoundingMode,
	type ScaledDecimal,
	type Shape,
	type TableRow,
	type Vector
} from './values-pure.ts';

/** A decimal's exact text (`'12.50'`); `Decimal.text` writes a computed `BigDecimal` as one. */
export type Decimal = DecimalText;
/** Decimal text helpers. */
export const Decimal = {
	/** Writes a computed value as decimal text with exactly `scale` places, rounded half away from zero; never the exponent `BigDecimal.format` writes for a very small or large value. */
	text(value: BigDecimal.BigDecimal, scale: number): DecimalText {
		const [whole = '', places = ''] = decimal_text(
			BigDecimal.round(value, { scale, mode: 'half-from-zero' })
		).split('.');
		return scale > 0 ? `${whole}.${places.padEnd(scale, '0')}` : whole;
	}
} as const;
