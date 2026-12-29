import assert from 'node:assert/strict';
import { it } from 'vitest';
import {
	sum_money,
	sum_number,
	sum_quantity_by_unit,
	type SelectionMatrixAggregation
} from '../src/index.ts';

it('sum_money sums per currency with exact BigDecimal arithmetic and never mixes currencies', () => {
	const agg = sum_money('Total');
	const res = agg(
		[
			{ row: { currency: 'USD' }, value: '0.10' },
			{ row: { currency: 'USD' }, value: '0.20' },
			{ row: { currency: 'SGD' }, value: '1250.50' },
			{ row: { currency: 'SGD' }, value: '49.50' }
		],
		{ locale: 'en-US' }
	);
	assert.deepEqual(res, { label: 'Total', value: 'USD 0.30 · SGD 1,300.00' });
});

it('sum_money reads { amount, currency } objects, custom currency_field, fallback currency, and locale', () => {
	const fromObjects = sum_money('Amount')(
		[
			{ row: { currency: 'EUR' }, value: { amount: '100.25', currency: 'GBP' } },
			{ row: { currency: 'EUR' }, value: { amount: 49.75, currency: 'GBP' } },
			{ row: { currency: 'EUR' }, value: { amount: '1234.50' } }
		],
		{ locale: 'de-DE' }
	);
	assert.deepEqual(fromObjects, { label: 'Amount', value: 'GBP 150,00 · EUR 1.234,50' });

	const withOptions = sum_money('Subtotal', {
		currency_field: 'ccy',
		currency: 'JPY',
		locale: 'en-US'
	})(
		[
			{ row: { ccy: 'SGD' }, value: '12.5' },
			{ row: {}, value: '1000' }
		],
		{ locale: 'de-DE' }
	);
	assert.deepEqual(withOptions, { label: 'Subtotal', value: 'SGD 12.50 · JPY 1,000' });

	const noCurrency = sum_money('Plain')([{ row: {}, value: '1234.5' }], { locale: 'en-US' });
	assert.deepEqual(noCurrency, { label: 'Plain', value: '1,234.50' });
});

it('sum_money skips blank and invalid cells and returns null when none are numeric', () => {
	const agg = sum_money('Total', { currency: 'USD', locale: 'en-US' });
	assert.equal(
		agg([
			{ row: {}, value: null },
			{ row: {}, value: undefined },
			{ row: {}, value: '' },
			{ row: {}, value: '   ' },
			{ row: {}, value: 'not-a-number' },
			{ row: {}, value: Number.NaN },
			{ row: {}, value: { amount: '', currency: 'USD' } }
		]),
		null
	);
	assert.deepEqual(
		agg([
			{ row: {}, value: '' },
			{ row: {}, value: '42.10' },
			{ row: {}, value: Number.POSITIVE_INFINITY },
			{ row: {}, value: '7.90' }
		]),
		{ label: 'Total', value: 'USD 50.00' }
	);
});

it('sum_quantity_by_unit groups exact totals per unit with default and custom unit_field/scale', () => {
	const agg = sum_quantity_by_unit('Qty');
	assert.deepEqual(
		agg([
			{ row: { unit: 'kg' }, value: '1.1114' },
			{ row: { unit: 'kg' }, value: '2.2225' },
			{ row: { unit: 'pcs' }, value: 4 },
			{ row: { unit: 'pcs' }, value: '6' },
			{ row: {}, value: '0.5' }
		]),
		{ label: 'Qty', value: '3.334 kg · 10 pcs · 0.5' }
	);

	const custom = sum_quantity_by_unit('Weight', { unit_field: 'uom', scale: 2 });
	assert.deepEqual(
		custom([
			{ row: { uom: 'L' }, value: '1.234' },
			{ row: { uom: 'L' }, value: '0.005' },
			{ row: { uom: 'L' }, value: '' },
			{ row: { uom: 'L' }, value: null }
		]),
		{ label: 'Weight', value: '1.24 L' }
	);

	assert.equal(custom([{ row: { uom: 'L' }, value: 'invalid' }]), null);
});

it('sum_number sums plain numbers and decimal strings cleanly with locale and optional scale', () => {
	const agg = sum_number('Sum');
	assert.deepEqual(
		agg(
			[
				{ row: {}, value: '0.1' },
				{ row: {}, value: '0.2' },
				{ row: {}, value: 1000 },
				{ row: {}, value: '' },
				{ row: {}, value: null }
			],
			{ locale: 'en-US' }
		),
		{ label: 'Sum', value: '1,000.3' }
	);

	const rounded = sum_number('Rounded', { scale: 2, locale: 'de-DE' });
	assert.deepEqual(
		rounded(
			[
				{ row: {}, value: '1234.564' },
				{ row: {}, value: '0.004' }
			],
			{ locale: 'en-US' }
		),
		{ label: 'Rounded', value: '1.234,57' }
	);

	assert.equal(
		agg([
			{ row: {}, value: undefined },
			{ row: {}, value: 'abc' }
		]),
		null
	);
});

it('built-in aggregators are contravariantly assignable to typed SelectionMatrixAggregation maps', () => {
	type LineRow = {
		readonly id: string;
		readonly currency: string;
		readonly unit: string;
		readonly total: string;
		readonly qty: string;
		readonly weight: number;
	};
	const config: SelectionMatrixAggregation<LineRow, LineRow> = {
		total: sum_money('Total'),
		qty: sum_quantity_by_unit('Qty'),
		weight: sum_number('Weight', { scale: 2 })
	};
	const row: LineRow = {
		id: 'l-1',
		currency: 'USD',
		unit: 'kg',
		total: '19.99',
		qty: '2.5',
		weight: 3.14159
	};
	assert.deepEqual(config.total?.([{ row, value: row.total }], { locale: 'en-US' }), {
		label: 'Total',
		value: 'USD 19.99'
	});
	assert.deepEqual(config.qty?.([{ row, value: row.qty }]), {
		label: 'Qty',
		value: '2.5 kg'
	});
	assert.deepEqual(config.weight?.([{ row, value: row.weight }], { locale: 'en-US' }), {
		label: 'Weight',
		value: '3.14'
	});
});

it('formats huge values without scientific notation and applies locale grouping to sum_quantity_by_unit', () => {
	assert.deepEqual(
		sum_number('Huge')([{ row: {}, value: '10000000000000000000000' }], { locale: 'en-US' }),
		{ label: 'Huge', value: '10,000,000,000,000,000,000,000' }
	);
	assert.deepEqual(
		sum_money('Huge', { currency: 'USD' })([{ row: {}, value: '10000000000000000000000' }], {
			locale: 'en-US'
		}),
		{ label: 'Huge', value: 'USD 10,000,000,000,000,000,000,000.00' }
	);
	assert.deepEqual(
		sum_quantity_by_unit('Qty')(
			[
				{ row: { unit: 'kg' }, value: '6000' },
				{ row: { unit: 'kg' }, value: '4000' }
			],
			{ locale: 'en-US' }
		),
		{ label: 'Qty', value: '10,000 kg' }
	);
	assert.deepEqual(
		sum_quantity_by_unit('Qty')(
			[
				{ row: { unit: 'kg' }, value: '10000.5' },
				{ row: { unit: 't' }, value: '10000000000000000000000' }
			],
			{ locale: 'de-DE' }
		),
		{ label: 'Qty', value: '10.000,5 kg · 10.000.000.000.000.000.000.000 t' }
	);
});
