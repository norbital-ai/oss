import { expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { canonical, type HistoryTableMetadata, type SchemaSpec } from '@norbital-ai/store';
import { compatibleHistoryValue, historyKinds } from '../src/engine/query/history-schema.ts';
import { history_schema_objects } from '../src/engine/schema/history.ts';

it.effect(
	'retains archived descriptors and JSON predicates when fixing the effective money currency',
	() =>
		Effect.gen(function* () {
			const definition: HistoryTableMetadata = {
				audit: true,
				fields: {
					price: { kind: 'money' },
					foreign_price: { kind: 'money', currency: 'SGD' },
					retired: ['unparsed', { expression: 'legacy syntax' }]
				},
				unique: [{ fields: ['price'], where: { price: { gt: 0 } } }],
				archived: { values: [null, true, 1, 'literal'] }
			};
			const original = canonical(definition);
			const registration = (yield* history_schema_objects({ entry: definition }, 'USD')).find(
				(object) => object.id === 'history:schema:entry'
			);
			if (registration === undefined) throw new Error('History registration missing');
			expect(registration.create.join('\n')).toContain(
				canonical({
					...definition,
					fields: { ...definition.fields, price: { kind: 'money', currency: 'USD' } }
				})
			);
			expect(canonical(definition)).toBe(original);
		})
);

it.effect('refuses non-JSON current table metadata before registering a history definition', () =>
	Effect.gen(function* () {
		const current: SchemaSpec = {
			tables: {
				entry: {
					audit: true,
					fields: { name: { kind: 'text' } },
					unique: [{ fields: ['name'], where: { name: () => true } }]
				}
			},
			tz: 'UTC',
			currency: null
		};
		expect(yield* Effect.flip(history_schema_objects(current.tables))).toMatchObject({
			code: 'migration_invalid',
			phase: 'decode'
		});
	})
);

it('refuses destructive shape, precision, currency and reference changes', () => {
	expect(
		compatibleHistoryValue(
			'100.00',
			{ kind: 'decimal', scale: 2 },
			{ kind: 'decimal', scale: 2, precision: 4 }
		)
	).toBeUndefined();
	expect(compatibleHistoryValue('2147483648', { kind: 'text' }, { kind: 'int' })).toBeUndefined();
	expect(
		compatibleHistoryValue(
			'1.2345',
			{ kind: 'money', currency: 'SGD', scale: 4 },
			{ kind: 'money', currency: 'SGD', scale: 4 }
		)
	).toEqual('1.2345');
	expect(
		compatibleHistoryValue(
			{ title: 'Old', removed: 'Keep me' },
			{ kind: 'json' },
			{ kind: 'object', fields: { title: { kind: 'text' } } }
		)
	).toBeUndefined();
	expect(
		compatibleHistoryValue('1.234', { kind: 'decimal', scale: 3 }, { kind: 'decimal', scale: 2 })
	).toBeUndefined();
	expect(
		compatibleHistoryValue('9007199254740993', { kind: 'text' }, { kind: 'int' })
	).toBeUndefined();
	expect(
		compatibleHistoryValue(
			'12.00',
			{ kind: 'money', currency: 'USD' },
			{ kind: 'money', currency: 'SGD' }
		)
	).toBeUndefined();
	expect(
		compatibleHistoryValue(
			'same-id',
			{ kind: 'ref', to: 'people' },
			{ kind: 'ref', to: 'companies' }
		)
	).toBeUndefined();
	expect(compatibleHistoryValue('1.5', { kind: 'text' }, { kind: 'int' })).toBeUndefined();
});

it('validates current custom shapes instead of silently dropping historical keys', () => {
	const fields = {
		address: {
			description: 'Address',
			shape: { kind: 'object' as const, fields: { line: { kind: 'text' as const } } }
		}
	};
	expect(
		compatibleHistoryValue(
			{ line: 'Street' },
			{ kind: 'custom', of: 'address' },
			{ kind: 'custom', of: 'address' },
			fields
		)
	).toEqual({ line: 'Street' });
	expect(
		compatibleHistoryValue(
			{ line: 'Street', retired: 'Old' },
			{ kind: 'custom', of: 'address' },
			{ kind: 'custom', of: 'address' },
			fields
		)
	).toBeUndefined();
});

it('keeps finite numbers and converts reference cardinalities without changing targets', () => {
	expect(compatibleHistoryValue(1e-7, { kind: 'number' }, { kind: 'number' })).toBe(1e-7);
	expect(compatibleHistoryValue('42', { kind: 'text' }, { kind: 'int' })).toBe(42);
	expect(
		compatibleHistoryValue(
			'id',
			{ kind: 'ref', to: 'people' },
			{ kind: 'ref', to: ['people', 'companies'] }
		)
	).toEqual({ model: 'people', id: 'id' });
	expect(
		compatibleHistoryValue(
			{ model: 'people', id: 'id' },
			{ kind: 'ref', to: ['people', 'companies'] },
			{ kind: 'ref', to: 'people' }
		)
	).toBe('id');
});

it('treats computed history columns as nullable so null computed values stay schema-compatible', () => {
	const kinds = historyKinds({
		id: 'v1',
		lineage: 'lin-1',
		model: 'orders',
		definition: {
			fields: { title: { kind: 'text' } },
			computed: {
				kingdee_fid: { kind: 'text', expr: { json_text: [{ field: 'kingdee' }, 'fid'] } },
				margin: { kind: 'decimal', scale: 2, expr: 0 }
			}
		},
		fields: {
			title: '11111111-1111-4111-8111-111111111111',
			kingdee_fid: '22222222-2222-4222-8222-222222222222',
			margin: '33333333-3333-4333-8333-333333333333'
		}
	});
	const fid = kinds.kingdee_fid;
	const margin = kinds.margin;
	expect(fid).toEqual({ kind: 'text', optional: true });
	expect(margin).toEqual({ kind: 'decimal', scale: 2, optional: true });
	if (fid === undefined || margin === undefined) throw new Error('Expected computed history kinds');
	expect(compatibleHistoryValue(null, fid, fid)).toBeNull();
	expect(compatibleHistoryValue(null, margin, margin)).toBeNull();
});
