// Which records a caller may read, asked together: what the approvals list and a row's permissions check.
import { expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { readableBy, viewRows } from '../src/engine/query/engine.ts';
import type { ReadsShape } from '../src/engine/services.ts';
import type { ReadIR } from '../src/protocol/reads.ts';
import { bindings, clerk, manifest, rep } from './query.fixture.ts';

const A = '00000000-0000-7000-8000-000000000001',
	B = '00000000-0000-7000-8000-000000000002';
/** A reader answering account `A` alone, recording each batch it runs. */
const reader = () => {
	const batches: (readonly ReadIR[])[] = [];
	const run: ReadsShape['run'] = (batch) =>
		Effect.sync(() => {
			batches.push(batch);
			return batch.map((ir) =>
				ir.kind === 'get' && ir.model === 'accounts' && ir.id === A
					? { id: A, name: 'North' }
					: null
			);
		});
	return { run, batches };
};

it.effect(
	'every record is asked in one read; one no read can name, or of a model the caller reads nothing of, is not asked',
	() =>
		Effect.gen(function* () {
			const { run, batches } = reader();
			const readable = readableBy(run, manifest, rep, bindings);
			expect(
				yield* readable([
					['accounts', B],
					['ghosts', A],
					['accounts', A],
					['notes', A]
				])
			).toEqual([false, false, true, false]);
			expect(
				batches.map((batch) => batch.map((ir) => ('model' in ir ? ir.model : ir.kind)))
			).toEqual([['accounts', 'accounts', 'notes']]);
			// nothing to ask reads nothing
			expect(yield* readableBy(run, manifest, clerk, bindings)([['notes', A]])).toEqual([false]);
			expect(batches).toHaveLength(1);
		})
);

it.effect('a record is read through the queries its caller holds, never one it does not', () =>
	Effect.gen(function* () {
		const { run, batches } = reader();
		expect(yield* viewRows(run, manifest, clerk, bindings)([['accounts', A]])).toEqual([
			{ id: A, name: 'North' }
		]);
		expect(batches.flat().map((ir) => ('query' in ir ? ir.query : undefined))).toEqual(['brief']);
	})
);
