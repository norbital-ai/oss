import './dom.ts';
import assert from 'node:assert/strict';
import { it } from '@effect/vitest';
import { Effect } from 'effect';
import { localFilterFields } from '../src/filter/local.ts';
import { operatorsFor } from '../src/filter/operators.ts';
import { resolve, type Catalog, type Offer } from '../src/filter/catalog.ts';
import { viewState } from '../src/filter/view-state.svelte.ts';

const catalog: Catalog = {
	$local: {
		label: ['message'],
		fields: {
			level: { kind: 'enum', values: ['debug', 'info', 'warn', 'error'], label: 'Level' },
			at: { kind: 'instant', label: 'Time' },
			message: { kind: 'text', label: 'Message' },
			ok: { kind: 'bool', label: 'OK' }
		}
	}
};

const offers: readonly Offer[] = [
	{ label: 'Level', path: [{ k: 'field', name: 'level' }], op: 'eq', opLabel: 'is', kind: 'enum' },
	{
		label: 'Level',
		path: [{ k: 'field', name: 'level' }],
		op: 'in',
		opLabel: 'is any of',
		kind: 'enum'
	}
];

it.effect('localFilterFields emits enum (with values) and instant fields', () =>
	Effect.sync(() => {
		const fields = localFilterFields('$local', catalog['$local']);
		assert.deepEqual(fields, [
			{
				name: 'level',
				label: 'Level',
				kind: 'enum',
				values: ['debug', 'info', 'warn', 'error'],
				optional: false
			},
			{ name: 'at', label: 'Time', kind: 'instant', optional: false },
			{ name: 'message', label: 'Message', kind: 'text', optional: false },
			{ name: 'ok', label: 'OK', kind: 'bool', optional: false }
		]);
	})
);

it.effect('operatorsFor strict mode refuses fallback when path has no offers', () =>
	Effect.sync(() => {
		const msg = resolve(catalog, '$local', 'message');
		const lvl = resolve(catalog, '$local', 'level');
		assert.ok(msg && lvl);
		assert.ok(operatorsFor(offers, [], 'message', msg, false).length > 0);
		assert.deepEqual(operatorsFor(offers, [], 'message', msg, true), []);
		assert.deepEqual(
			operatorsFor(offers, [], 'level', lvl, true).map((o) => o.op),
			['eq', 'in']
		);
	})
);

it.effect('viewState falls back to Date.now() clock without fuselage and uses static offers', () =>
	Effect.gen(function* () {
		let state!: ReturnType<typeof viewState>;
		const cleanup = $effect.root(() => {
			state = viewState(() => ({ ui: { kinds: { zone: 'UTC' } } }), {
				key: () => 'test-logs',
				model: () => '$local',
				catalog: () => catalog,
				initial_filter: () => ({ level: { eq: 'error' } }),
				offers: () => offers,
				persist: () => false
			});
		});
		try {
			assert.match(state.clock.today, /^\d{4}-\d{2}-\d{2}$/);
			assert.equal(state.offers, offers);
			yield* state.loadOffers();
			assert.deepEqual(state.where, { level: { eq: 'error' } });
		} finally {
			cleanup();
		}
	})
);
