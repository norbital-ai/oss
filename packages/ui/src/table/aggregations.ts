import { decimal_text } from '@norbital-ai/store/kind';
import { BigDecimal, Option } from 'effect';
import { format } from '../kinds/kind.js';

/** Optional runtime context passed by `<Table>` to a column's matrix aggregator. */
export type MatrixAggregationContext = {
	/** Active BCP 47 locale tag from the table's view client or kinds host. */
	readonly locale?: string;
};

/** One discrete aggregation entry rendered in the table footer for the selected cell matrix. */
export type MatrixAggregationMetric = {
	/** Short human-readable label displayed ahead of the aggregated value. */
	readonly label: string;
	/** Pre-formatted aggregated value shown in tabular figures. */
	readonly value: string;
};

/** One or more metrics (or null/undefined to omit) produced by a column's matrix aggregator. */
export type MatrixAggregationResult =
	| MatrixAggregationMetric
	| readonly MatrixAggregationMetric[]
	| null
	| undefined;

/** A selected cell handed to a column's matrix aggregator. */
export type MatrixAggregationCell<R, V> = {
	/** The row containing the selected cell. */
	readonly row: R;
	/** The selected cell's value for the aggregated column. */
	readonly value: V;
};

/** Options for `sum_money`. */
export type SumMoneyOptions = {
	/** Override BCP 47 locale tag for number formatting; defaults to the table context locale. */
	readonly locale?: string;
	/** Sibling row field holding each cell's ISO currency code when cells are scalar amounts (default `'currency'`). */
	readonly currency_field?: string;
	/** Fallback ISO currency code used when neither the cell value nor the row specifies one. */
	readonly currency?: string;
};

/** Options for `sum_quantity_by_unit`. */
export type SumQuantityByUnitOptions = {
	/** Sibling row field holding each cell's display unit (default `'unit'`). */
	readonly unit_field?: string;
	/** Maximum decimal places used when rounding each unit's total (default `3`). */
	readonly scale?: number;
	/** Override BCP 47 locale tag for number formatting; defaults to the table context locale. */
	readonly locale?: string;
};

/** Options for `sum_number`. */
export type SumNumberOptions = {
	/** Optional decimal scale to round the summed total to before formatting. */
	readonly scale?: number;
	/** Override BCP 47 locale tag for number formatting; defaults to the table context locale. */
	readonly locale?: string;
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

function parseDecimal(value: unknown): BigDecimal.BigDecimal | null {
	if (BigDecimal.isBigDecimal(value)) return value;
	if (typeof value === 'number') {
		const parsed = BigDecimal.fromNumber(value);
		return Option.isSome(parsed) ? parsed.value : null;
	}
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (trimmed === '') return null;
		const parsed = BigDecimal.fromString(trimmed);
		return Option.isSome(parsed) ? parsed.value : null;
	}
	return null;
}

/**
 * Exact `BigDecimal` matrix aggregator for money columns, grouping totals per currency without ever mixing currencies.
 * Reads `{ amount, currency }` objects or scalar amounts paired with `row[currency_field]` (default `'currency'`) and optional fallback `currency`.
 */
export function sum_money(
	label: string,
	options?: SumMoneyOptions
): (
	cells: readonly MatrixAggregationCell<Record<string, unknown>, unknown>[],
	context?: MatrixAggregationContext
) => MatrixAggregationMetric | null {
	const currencyField = options?.currency_field ?? 'currency';
	const fallbackCurrency = options?.currency?.trim() ?? '';
	return (cells, context) => {
		const totals = new Map<string, BigDecimal.BigDecimal>();
		for (const { row, value } of cells) {
			let amount: BigDecimal.BigDecimal | null = null;
			let currency = '';
			if (isRecord(value) && 'amount' in value) {
				amount = parseDecimal(value['amount']);
				if (typeof value['currency'] === 'string') currency = value['currency'].trim();
			} else {
				amount = parseDecimal(value);
			}
			if (amount === null) continue;
			if (currency === '') {
				const rowCurrency = row[currencyField];
				if (typeof rowCurrency === 'string') currency = rowCurrency.trim();
			}
			if (currency === '') currency = fallbackCurrency;
			const prev = totals.get(currency);
			totals.set(currency, prev === undefined ? amount : BigDecimal.sum(prev, amount));
		}
		if (totals.size === 0) return null;
		const locale = options?.locale ?? context?.locale;
		const parts: string[] = [];
		for (const [currency, total] of totals) {
			parts.push(
				format({ kind: 'money', currency }, decimal_text(total), {
					...(locale === undefined ? {} : { locale }),
					...(currency === '' ? {} : { currency })
				})
			);
		}
		return { label, value: parts.join(' · ') };
	};
}

/**
 * Exact `BigDecimal` matrix aggregator for quantity columns, grouping totals per display unit from `row[unit_field]` (default `'unit'`) without mixing units.
 */
export function sum_quantity_by_unit(
	label: string,
	options?: SumQuantityByUnitOptions
): (
	cells: readonly MatrixAggregationCell<Record<string, unknown>, unknown>[],
	context?: MatrixAggregationContext
) => MatrixAggregationMetric | null {
	const unitField = options?.unit_field ?? 'unit';
	const scale = options?.scale ?? 3;
	return (cells, context) => {
		const totals = new Map<string, BigDecimal.BigDecimal>();
		for (const { row, value } of cells) {
			const qty = parseDecimal(value);
			if (qty === null) continue;
			const rawUnit = row[unitField];
			const unit = typeof rawUnit === 'string' ? rawUnit.trim() : '';
			const prev = totals.get(unit);
			totals.set(unit, prev === undefined ? qty : BigDecimal.sum(prev, qty));
		}
		if (totals.size === 0) return null;
		const locale = options?.locale ?? context?.locale;
		const parts: string[] = [];
		for (const [unit, total] of totals) {
			const rounded = BigDecimal.scale(BigDecimal.round(total, { scale }), scale);
			const formatted = format(
				{ kind: 'decimal', scale },
				decimal_text(rounded),
				locale === undefined ? {} : { locale }
			);
			parts.push(unit === '' ? formatted : `${formatted} ${unit}`);
		}
		return { label, value: parts.join(' · ') };
	};
}

/**
 * Exact `BigDecimal` matrix aggregator for plain numeric or decimal columns, formatting the sum with the active locale and optional rounding `scale`.
 */
export function sum_number(
	label: string,
	options?: SumNumberOptions
): (
	cells: readonly MatrixAggregationCell<Record<string, unknown>, unknown>[],
	context?: MatrixAggregationContext
) => MatrixAggregationMetric | null {
	return (cells, context) => {
		let total: BigDecimal.BigDecimal | null = null;
		for (const { value } of cells) {
			const parsed = parseDecimal(value);
			if (parsed === null) continue;
			total = total === null ? parsed : BigDecimal.sum(total, parsed);
		}
		if (total === null) return null;
		const rounded =
			options?.scale === undefined
				? total
				: BigDecimal.scale(BigDecimal.round(total, { scale: options.scale }), options.scale);
		const locale = options?.locale ?? context?.locale;
		return {
			label,
			value: format(
				{ kind: 'decimal', scale: options?.scale ?? 0 },
				decimal_text(rounded),
				locale === undefined ? {} : { locale }
			)
		};
	};
}
