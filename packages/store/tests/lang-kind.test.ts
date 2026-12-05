import assert from 'node:assert/strict';
import { describe, it } from '@effect/vitest';
import { expectTypeOf } from 'vitest';
import { Result, Schema } from 'effect';
import * as fc from 'fast-check';
import { IdValue, KIND, input_schema, type FieldKind, type Kind } from '../src/lang/kind.ts';
import type { Json, PlainTime } from '../src/values.ts';

const decode = (k: Kind, v: unknown) => Schema.decodeUnknownResult(input_schema(k))(v);
/** The wire form of an accepted value: decoded, then encoded. */
const wire = (k: Kind, v: unknown) =>
	Result.getOrThrow(Schema.encodeUnknownResult(input_schema(k))(Result.getOrThrow(decode(k, v))));
const refused = (k: Kind, v: unknown) =>
	assert.equal(decode(k, v)._tag, 'Failure', `${JSON.stringify(k)} refuses ${JSON.stringify(v)}`);

const pad = (n: number) => String(n).padStart(2, '0');
const day = fc
	.date({
		min: new Date('1900-01-01T00:00:00Z'),
		max: new Date('2199-12-31T00:00:00Z'),
		noInvalidDate: true
	})
	.map((d) => d.toISOString().slice(0, 10));
const at = fc.date({
	min: new Date('1900-01-01T00:00:00Z'),
	max: new Date('2199-12-31T00:00:00Z'),
	noInvalidDate: true
});
const finite = fc.double({ noNaN: true, noDefaultInfinity: true });
const decimalText = fc.stringMatching(/^-?\d{1,12}(\.\d{1,8})?$/);
const decimalIn = fc.oneof(decimalText, finite, fc.integer());
/** JSON as a request body holds it: plain prototypes, no `__proto__` key. */
const json = fc
	.jsonValue({ maxDepth: 2 })
	.map((v): unknown => JSON.parse(JSON.stringify(v)))
	.filter((v) => !JSON.stringify(v).includes('"__proto__"'));
const key = fc.string().filter((k) => k !== '__proto__');
const add_days = (d: string, n: number) =>
	new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** One spec and one generator of accepted inputs per kind; every kind is here (asserted below). */
const CASES: { readonly [K in FieldKind]: readonly (readonly [Kind, fc.Arbitrary<unknown>])[] } = {
	text: [
		[{ kind: 'text', max: 40 }, fc.string({ maxLength: 40 })],
		[{ kind: 'text', format: 'email' }, fc.emailAddress()],
		[{ kind: 'text', many: true }, fc.array(fc.string())]
	],
	int: [[{ kind: 'int', min: -1000, max: 1000 }, fc.integer({ min: -1000, max: 1000 })]],
	number: [[{ kind: 'number' }, finite]],
	decimal: [[{ kind: 'decimal', scale: 8 }, decimalIn]],
	money: [[{ kind: 'money', currency: 'SGD' }, decimalIn]],
	sum: [[{ kind: 'sum', of: 'lines.amount' }, decimalIn]],
	count: [[{ kind: 'count', of: 'lines' }, fc.nat()]],
	currency: [[{ kind: 'currency' }, fc.constantFrom('SGD', 'USD', 'JPY')]],
	bool: [[{ kind: 'bool' }, fc.boolean()]],
	date: [[{ kind: 'date' }, day]],
	instant: [
		[
			{ kind: 'instant' },
			fc.oneof(
				at.map((d) => d.toISOString()),
				at.map((d) => `${new Date(d.getTime() + 8 * 3_600_000).toISOString().slice(0, 19)}+08:00`)
			)
		]
	],
	time: [
		[
			{ kind: 'time' },
			fc
				.tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }))
				.map(([h, m]) => `${pad(h)}:${pad(m)}`)
		]
	],
	period: [
		[
			{ kind: 'period', of: 'date' },
			fc
				.tuple(day, fc.option(fc.nat(400), { nil: null }))
				.map(([from, n]) => ({ from, to: n === null ? null : add_days(from, n) }))
		],
		[
			{ kind: 'period', of: 'instant' },
			fc.tuple(at, fc.option(fc.integer({ min: 1, max: 1e9 }), { nil: null })).map(([s, n]) => ({
				start: s.toISOString(),
				end: n === null ? null : new Date(s.getTime() + n).toISOString()
			}))
		]
	],
	enum: [
		[{ kind: 'enum', values: ['a', 'b', 'c'] }, fc.constantFrom('a', 'b', 'c')],
		[{ kind: 'enum', values: ['a', 'b'], many: true }, fc.array(fc.constantFrom('a', 'b'))]
	],
	state: [
		[
			{ kind: 'state', initial: 'draft', states: { draft: { to: ['done'] }, done: {} } },
			fc.constantFrom('draft', 'done')
		]
	],
	seq: [
		[
			{ kind: 'seq', pattern: 'SO-{0000}' },
			fc.nat(9999).map((n) => `SO-${String(n).padStart(4, '0')}`)
		],
		[{ kind: 'seq' }, fc.nat()]
	],
	json: [
		[
			{ kind: 'decimal', scale: 2, many: true, max_items: 5 },
			fc.array(decimalIn, { maxLength: 5 })
		],

		[{ kind: 'json' }, json],
		[
			{
				kind: 'json',
				shape: {
					kind: 'object',
					fields: { qty: { kind: 'int' }, price: { kind: 'decimal', scale: 2 } }
				}
			},
			fc.record({ qty: fc.integer(), price: decimalIn })
		]
	],
	file: [
		[
			{ kind: 'file', accept: ['image/*'], max: '1MiB' },
			fc.record(
				{ id: fc.uuid(), name: fc.string(), mime: fc.constant('image/png'), size: fc.nat() },
				{ requiredKeys: ['id', 'name', 'mime'] }
			)
		],
		[
			{ kind: 'file', accept: ['image/*'], max: '1MiB', many: true },
			fc.array(fc.record({ id: fc.uuid(), name: fc.string(), mime: fc.constant('image/png') }))
		]
	],
	point: [[{ kind: 'point' }, fc.record({ lat: finite, lng: finite })]],
	vector: [
		[{ kind: 'vector', dim: 3, metric: 'cosine' }, fc.array(finite, { minLength: 3, maxLength: 3 })]
	],
	custom: [[{ kind: 'custom', of: 'money' }, json]],
	ref: [
		[{ kind: 'ref', to: 'orders' }, fc.string()],
		[
			{ kind: 'ref', to: ['orders', 'quotes'] },
			fc.record({ model: fc.constantFrom('orders', 'quotes'), id: fc.string() })
		]
	],
	object: [
		[
			{
				kind: 'object',
				fields: {
					a: { kind: 'text' },
					b: { kind: 'int', optional: true },
					c: { kind: 'date', default: { var: 'today' } }
				}
			},
			fc.record(
				{ a: fc.string(), b: fc.option(fc.integer(), { nil: null }), c: day },
				{ requiredKeys: ['a'] }
			)
		]
	],
	union: [
		[
			{
				kind: 'union',
				by: 'type',
				arms: { cash: { amount: { kind: 'decimal', scale: 2 } }, card: { last4: { kind: 'text' } } }
			},
			fc.oneof(
				fc.record({ type: fc.constant('cash'), amount: decimalIn }),
				fc.record({ type: fc.constant('card'), last4: fc.string() })
			)
		],
		[
			{ kind: 'union', of: [{ kind: 'bool' }, { kind: 'int' }, { kind: 'text' }] },
			fc.oneof(fc.boolean(), fc.integer(), fc.string())
		]
	],
	record: [
		[
			{ kind: 'record', of: { kind: 'int' } },
			fc.dictionary(key, fc.integer(), { noNullPrototype: true })
		]
	]
};

describe('kind', () => {
	it('the primitive ID codec accepts UUIDs and rejects other values', () => {
		const primitive = Schema.decodeUnknownResult(IdValue);
		const cases: readonly (readonly [unknown, boolean])[] = [
			['12345678-1234-1234-1234-123456789abc', true],
			['ABCDEF12-ABCD-ABCD-ABCD-ABCDEF123456', true],
			['00000000-0000-0000-0000-000000000000', true],
			['not-an-id', false],
			['12345678-1234-1234-1234-123456789abg', false],
			['12345678123412341234123456789abc', false],
			[' 12345678-1234-1234-1234-123456789abc', false],
			['12345678-1234-1234-1234-123456789abc ', false],
			[null, false],
			[undefined, false],
			[123, false],
			[true, false],
			[{}, false],
			[[], false]
		];
		for (const [value, accepted] of cases) {
			const actual = primitive(value);
			assert.equal(Result.isSuccess(actual), accepted);
		}
	});

	it('reference inputs accept target key strings', () => {
		for (const id of ['o-1', '12345678-1234-1234-1234-123456789abc'])
			assert.equal(wire({ kind: 'ref', to: 'orders' }, id), id);
	});

	it('canonicalises negative zero through scalar, point and vector JSON codecs', () => {
		for (const spec of [{ kind: 'int' }, { kind: 'number' }] as const)
			assert.equal(Object.is(wire(spec, -0), 0), true);
		assert.equal(Object.is(wire({ kind: 'count', of: 'orders' }, -0), 0), true);
		assert.deepEqual(wire({ kind: 'point' }, { lat: -0, lng: -0 }), { lat: 0, lng: 0 });
		assert.deepEqual(wire({ kind: 'vector', dim: 2, metric: 'l2' }, [-0, 1]), [0, 1]);
	});
	it('has a case for every kind', () =>
		assert.deepEqual(Object.keys(CASES).sort(), Object.keys(KIND).sort()));

	for (const [name, cases] of Object.entries(CASES))
		it(`${name}: accepted inputs encode to wire that is JSON and a fixed point`, () => {
			for (const [k, arb] of cases)
				fc.assert(
					fc.property(arb, (v) => {
						const w = wire(k, v);
						assert.deepEqual(JSON.parse(JSON.stringify(w)), w);
						assert.deepEqual(wire(k, w), w);
					})
				);
		});

	it('decodes to plain values: decimals as exact text, instants canonical UTC, open periods closed with null', () => {
		const amount = Result.getOrThrow(decode({ kind: 'decimal', scale: 2 }, '1.20'));
		assert.equal(amount, '1.20');
		assert.equal(String(Result.getOrThrow(decode({ kind: 'money' }, 0.1))), '0.1');
		assert.equal(
			String(Result.getOrThrow(decode({ kind: 'decimal', scale: 8 }, 1.5e-7))),
			'0.00000015'
		);
		assert.deepEqual(wire({ kind: 'decimal', scale: 2 }, '-3.50'), '-3.50');
		assert.equal(
			Result.getOrThrow(decode({ kind: 'instant' }, '2026-01-01T08:00:00+08:00')),
			'2026-01-01T00:00:00.000Z'
		);
		assert.deepEqual(
			Result.getOrThrow(decode({ kind: 'period', of: 'date' }, { from: '2026-01-01' })),
			{ from: '2026-01-01', to: null }
		);
		assert.equal(Result.getOrThrow(decode({ kind: 'text', optional: true }, null)), null);
	});

	it('refuses invalid values for each kind', () => {
		refused({ kind: 'text', max: 3 }, 'abcd');
		refused({ kind: 'text', format: 'email' }, 'not an email');
		refused({ kind: 'int', max: 10 }, 11);
		refused({ kind: 'int' }, 1.5);
		refused({ kind: 'decimal', scale: 2 }, 'abc');
		refused({ kind: 'decimal', scale: 2 }, '1e3');
		refused({ kind: 'decimal', scale: 2 }, Number.NaN);
		refused({ kind: 'date' }, '2026-02-30');
		refused({ kind: 'instant' }, 'never');
		refused({ kind: 'time' }, '24:00');
		refused({ kind: 'period', of: 'date' }, { from: '2026-02-01', to: '2026-01-01' });
		refused(
			{ kind: 'period', of: 'instant' },
			{ start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T00:00:00.000Z' }
		);
		refused({ kind: 'enum', values: ['a'] }, 'b');
		refused({ kind: 'state', initial: 'a', states: { a: {} } }, 'b');
		refused({ kind: 'vector', dim: 2, metric: 'l2' }, [1, 2, 3]);
		refused({ kind: 'ref', to: 'orders' }, 42);
		refused({ kind: 'int', many: true, max_items: 1 }, [1, 2]);
		refused({ kind: 'object', fields: { a: { kind: 'text' } } }, {});
		refused({ kind: 'object', fields: { a: { kind: 'text' } } }, { a: null });
		refused({ kind: 'union', by: 'type', arms: { cash: {} } }, { type: 'card' });
		refused({ kind: 'text' }, null);
	});

	it('states each kind trait once', () => {
		const having = (t: 'numeric' | 'ordered' | 'summable' | 'sortable') =>
			Object.entries(KIND)
				.filter(([, e]) => e.traits[t])
				.map(([k]) => k)
				.sort();
		assert.deepEqual(having('numeric'), ['count', 'decimal', 'int', 'money', 'number', 'sum']);
		assert.deepEqual(having('summable'), having('numeric'));
		assert.deepEqual(having('ordered'), [
			'count',
			'date',
			'decimal',
			'instant',
			'int',
			'money',
			'number',
			'sum',
			'text',
			'time'
		]);
		assert.deepEqual(
			Object.entries(KIND)
				.filter(([, entry]) => !entry.traits.sortable)
				.map(([kind]) => kind)
				.sort(),
			['custom', 'file', 'json', 'object', 'period', 'point', 'record', 'union', 'vector']
		);
	});

	it('memoises per spec object', () => {
		const spec: Kind = { kind: 'int', many: true };
		assert.equal(input_schema(spec), input_schema(spec));
	});

	it('keeps PlainTime string- and Json-compatible while retaining its brand', () => {
		expectTypeOf<PlainTime>().toExtend<string>();
		expectTypeOf<PlainTime>().toExtend<Json>();
		expectTypeOf<string>().not.toExtend<PlainTime>();
	});
});
