import { describe, expect, it } from '@effect/vitest';
import { axisInset, axisText, series } from '../src/chart/series.ts';

describe('chart series extraction', () => {
	it('unwraps money objects on plain and aggregated rows without producing NaN', () => {
		const agg = series(
			{
				rows: [
					{
						key: { status: 'posted' },
						count: 2,
						sum: { amount: { amount: '1250.50', currency: 'USD' } }
					},
					{ key: { status: 'draft' }, count: 1, sum: { amount: { amount: 400, currency: 'USD' } } },
					{ key: { status: 'void' }, count: 0, sum: { amount: null } }
				],
				next: null
			},
			'status',
			['count', 'sum.amount']
		);
		expect(agg).toEqual([
			{ status: 'posted', count: 2, 'sum.amount': 1250.5 },
			{ status: 'draft', count: 1, 'sum.amount': 400 },
			{ status: 'void', count: 0, 'sum.amount': null }
		]);
	});

	it('labels a model chart category by its catalog name and leaves unnamed values as they are', () => {
		const t = (key: string) =>
			key === 'models.docs.fields.kind.delivery_order' ? 'Delivery Order (DO)' : key;
		const rows = series(
			{
				rows: [
					{ key: { kind: 'delivery_order' }, count: 2 },
					{ key: { kind: 'invoice' }, count: 1 }
				],
				next: null
			},
			'kind',
			['count'],
			{ t, model: 'docs', field: 'kind' }
		);
		expect(rows).toEqual([
			{ kind: 'Delivery Order (DO)', count: 2 },
			{ kind: 'invoice', count: 1 }
		]);
	});

	it('extracts money fields from direct record rows and maps non-numeric values to null', () => {
		const rows = series(
			[
				{ name: 'Operating', balance: { amount: '98000.25', currency: 'SGD' } },
				{ name: 'Reserve', balance: 'not-a-number' }
			],
			'name',
			['balance']
		);
		expect(rows).toEqual([
			{ name: 'Operating', balance: 98000.25 },
			{ name: 'Reserve', balance: null }
		]);
	});

	it('names a day in the reader’s words, with its year only over more than one', () => {
		const days = [{ on: '2026-12-09' }, { on: '2027-01-22' }];
		expect(axisText(days, 'on', 'en')('2026-12-14')).toBe('Dec 14');
		expect(axisText([...days, { on: '2028-06-01' }], 'on', 'en')('2026-12-14')).toBe(
			'Dec 14, 2026'
		);
		expect(axisText([{ on: 'posted' }], 'on', 'en')('posted')).toBe('posted');
	});

	it('gives the labels beside a plot the room they need and no more', () => {
		const room = { flush: true, stack: false, locale: 'en' };
		const at = (value: number) => [
			{ on: '2026-12-09', n: value },
			{ on: '2026-12-10', n: 0 }
		];
		const small = axisInset(at(32), 'on', ['n'], room);
		const large = axisInset(at(-1_250_000), 'on', ['n'], room);
		expect(small.left).toBeLessThan(30);
		expect(large.left).toBeGreaterThan(60);
		// the last day's label is centred on the plot's edge
		expect(small.right).toBeGreaterThanOrEqual(15);
		expect(axisInset(at(32), 'on', ['n'], { ...room, flush: false }).right).toBe(8);
	});
});
