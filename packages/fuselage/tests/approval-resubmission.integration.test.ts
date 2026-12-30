// A request sent back for changes is judged again on the requester's save as its act was judged: every record the act
// named, whichever of them the save touches, one batch per verb, each from its checkpoint to what is now proposed. Here a
// batch worth more than 100 in all needs the director's step after the lead's, and an order worth more than 1,000 is refused.
import { randomUUID } from 'node:crypto';
import { expect, layer } from '@effect/vitest';
import { Effect, Layer, Option, Schema } from 'effect';
import type { Json } from '../src/decl/values.ts';
import type { Authority } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Approvals, Callables } from '../src/engine/services.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { manifest as base } from './write-fixture.ts';
import { one_act } from './support/act-one.ts';

const required = <A>(value: A | undefined | null): A => {
	if (value === undefined || value === null) throw new Error('Missing approval fixture value.');
	return value;
};
const orders = required(base.models['orders']),
	exposed = required(base.exposures['orders']);
const manifest: EngineManifest = {
	...base,
	models: {
		...base.models,
		orders: {
			...orders,
			key: ['title'],
			unique: [{ fields: ['title'], import_key: true }],
			fields: { ...orders.fields, amount: { kind: 'decimal', scale: 2 } }
		}
	},
	exposures: {
		...base.exposures,
		orders: {
			...exposed,
			create: {
				columns: { orders: ['title', 'amount', 'note'], 'orders.lines': ['label', 'amount'] }
			},
			update: {
				columns: { orders: ['title', 'amount', 'note'], 'orders.lines': ['label', 'amount'] },
				transform: true
			}
		}
	},
	policies: {
		clerk: {
			audience: 'member',
			description: 'Changes orders, each change held for a lead',
			grants: {
				orders: {
					queries: { default: {} },
					update: { verdict: true },
					delete: { verdict: true }
				}
			}
		},
		importer: {
			audience: 'member',
			description: 'Imports orders too, held alike',
			grants: {
				orders: {
					queries: { default: {} },
					create: { verdict: true },
					update: { verdict: true },
					delete: { verdict: true }
				}
			}
		},
		approver: {
			audience: 'member',
			description: 'Decides, and may correct what waits on them',
			grants: { orders: { queries: { default: {} }, update: {} } }
		}
	}
};
const verdict = `{ verdict: function* (changes, ctx) {
	const worth = changes.map(({ before, after }) => Number((after ?? before).amount) + ((after ?? before).lines ?? []).reduce((sum, line) => sum + Number(line.amount), 0));
	const row = worth.findIndex((amount) => amount > 1000);
	if (row >= 0) yield* ctx.refuse('errors.too_large', { row, field: 'amount' });
	return ctx.approve({ steps: [
		{ name: 'Lead', teams: ['leads'] },
		...(worth.reduce((sum, amount) => sum + amount, 0) > 100 ? [{ name: 'Director', teams: ['directors'] }] : [])
	] });
} }`;
const grants = `{ orders: { create: ${verdict}, update: ${verdict}, delete: ${verdict} } }`;
// an order noted 'split' makes a second one, worth 70, in the same act; any later change of it marks that one
const source = `export default {
	model: { orders: { bodies: { update: function* (changes, ctx) {
		const split = changes.filter(({ after }) => after.note === 'split');
		const made = yield* ctx.query.orders({ name: 'default', where: { title: { in: changes.filter(({ after }) => after.note !== 'split').map(({ after }) => after.title + ' (split)') } }, });
		return { sets: changes.map(({ set }) => set), with: { orders: {
			create: split.map(({ after }) => ({ title: after.title + ' (split)', amount: '70.00' })),
			update: made.rows.map(({ id, revision }) => ({ target: { id, revision }, set: { note: 'marked' } }))
		} } };
	} } } },
	policy: { clerk: { grants: ${grants} }, importer: { grants: ${grants} } }
};`;
const workspace = Layer.unwrap(
	program(source).pipe(
		Effect.map((guest) => TestWorkspace.layer({ manifest, guest, now: '2026-12-24T08:00:00.000Z' }))
	)
);
const fixture = Effect.gen(function* () {
	const t = yield* TestWorkspace,
		writes = yield* Callables,
		approvals = yield* Approvals;
	const clerk = (yield* t.as(t.member(['clerk'], { teams: ['clerks'] }))).authority,
		importer = (yield* t.as(t.member(['importer'], { teams: ['importers'] }))).authority,
		lead = (yield* t.as(t.member(['approver'], { teams: ['leads'] }))).authority,
		admin = (yield* t.as(t.admin)).authority;
	yield* t.as(t.member(['approver'], { teams: ['directors'] }));
	const act = (
		verb: 'create' | 'update' | 'delete' | 'import',
		input: Json,
		authority: Authority = clerk
	) => {
		const key = randomUUID(),
			now = t.clock.now();
		return writes
			.acts(
				one_act({
					model: 'orders',
					verb,
					input,
					authority,
					key,
					issuedAt: now,
					invocationId: key,
					bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
				})
			)
			.pipe(Effect.map((answer) => answer.outcome));
	};
	const order = (title: string, amount = '1.00') =>
		Effect.map(
			act('create', [{ title, amount, lines: [{ label: 'a', amount: '0.00' }] }], admin),
			(made) => {
				if (made.kind !== 'committed') throw new Error(JSON.stringify(made));
				return required(made.records.find((row) => row.model === 'orders')).id;
			}
		);
	/** The act's request, sent back for changes. */
	const returned = (verb: 'update' | 'delete' | 'import', input: Json, authority = clerk) =>
		Effect.gen(function* () {
			const outcome = yield* act(verb, input, authority);
			if (outcome.kind !== 'pending_approval') throw new Error(JSON.stringify(outcome));
			yield* decide(outcome.request_id, 'request_changes');
			return outcome.request_id;
		});
	const decide = (request_id: string, decision: 'reject' | 'request_changes') =>
		approvals.decide({
			request_id,
			decision,
			reason: 'Decided',
			authority: lead,
			now: t.clock.now()
		});
	return {
		act,
		decide,
		importer,
		lead,
		order,
		returned,
		/** Orders worth 1.00 raised to `amounts` in one act, sent back for changes. */
		raised: (name: string, amounts: readonly string[]) =>
			Effect.gen(function* () {
				const ids = yield* Effect.forEach(amounts, (_, at) => order(`${name} / ${at}`));
				const request = yield* returned(
					'update',
					ids.map((target, at): Json => ({ target, set: { amount: required(amounts[at]) } }))
				);
				return { ids, request };
			}),
		/** Where the request stands, and the steps it goes through. */
		route: (request: string) =>
			t.db
				.one(Schema.Struct({ state: Schema.String, steps: Schema.Array(Schema.String) }), {
					text: `SELECT state, (SELECT jsonb_agg(s ->> 'name') FROM jsonb_array_elements(route -> 'steps') s) AS steps FROM fus_approvals WHERE id = $1::uuid`,
					params: [request]
				})
				.pipe(Effect.map(Option.getOrThrow)),
		/** The orders of these titles as stored: title and amount. */
		stored: (name: string) =>
			t.db.value(Schema.Json, {
				text: `SELECT coalesce(jsonb_object_agg(title, amount::text), '{}'::jsonb) FROM orders WHERE title LIKE $1 || '%'`,
				params: [name]
			}),
		main: (request: string) =>
			t.db.value(Schema.String, {
				text: 'SELECT record FROM fus_approvals WHERE id = $1::uuid',
				params: [request]
			})
	};
});

const ONE = { state: 'Pending', steps: ['Lead'] },
	TWO = { state: 'Pending', steps: ['Lead', 'Director'] };
/** What the act asked of each order, what the requester's save then sets, and the steps it now goes through. */
const SAVES: {
	readonly [name: string]: readonly [
		asked: readonly string[],
		saved: readonly (Json | null)[],
		now: typeof ONE
	];
} = {
	'a single order raised': [['40.00'], [{ amount: '150.00' }], TWO],
	'the first of two raised': [['40.00', '40.00'], [{ amount: '150.00' }, null], TWO],
	'the second of two raised': [['40.00', '40.00'], [null, { amount: '150.00' }], TWO],
	'both raised, over the limit only together': [
		['40.00', '40.00'],
		[{ amount: '60.00' }, { amount: '60.00' }],
		TWO
	],
	'the first noted, the second large as it was': [
		['40.00', '150.00'],
		[{ note: 'why' }, null],
		TWO
	],
	'the large second lowered': [['40.00', '150.00'], [null, { amount: '41.00' }], ONE]
};

layer(workspace)('a request sent back is judged again on every record its act named', (it) => {
	for (const [name, [asked, saved, now]] of Object.entries(SAVES))
		it.effect(`${name}: ${now.steps.join(', then ')}`, () =>
			Effect.gen(function* () {
				const f = yield* fixture;
				const { ids, request } = yield* f.raised(name, asked);
				const save = ids.flatMap((target, at) => {
					const set = saved[at] ?? null;
					return set === null ? [] : [{ target, set }];
				});
				expect(yield* f.act('update', save)).toMatchObject({
					kind: 'pending_approval',
					request_id: request
				});
				expect(yield* f.route(request)).toEqual(now);
			})
		);

	it.effect(
		'a refusal names the row of the save, and no row when the save does not name the order',
		() =>
			Effect.gen(function* () {
				const f = yield* fixture;
				const { ids, request } = yield* f.raised('refused', ['40.00', '40.00']);
				const [first, second] = [required(ids[0]), required(ids[1])];
				const large = { target: second, set: { amount: '2000.00' } };
				const refusal = { kind: 'refused', key: 'errors.too_large' };
				expect(yield* f.act('update', [large])).toMatchObject({
					...refusal,
					field: 'amount',
					row: 0
				});
				expect(
					yield* f.act('update', [{ target: first, set: { amount: '41.00' } }, large])
				).toMatchObject({ ...refusal, field: 'amount', row: 1 });
				expect(yield* f.route(request)).toEqual({ ...ONE, state: 'ChangesRequested' });
				expect(yield* f.stored('refused')).toEqual({
					'refused / 0': '40.00',
					'refused / 1': '40.00'
				});

				// the approver raised the second themselves, then asked for changes: the first cannot be sent again beside it
				expect((yield* f.act('update', [{ target: first, set: { note: 'why' } }])).kind).toBe(
					'pending_approval'
				);
				expect((yield* f.act('update', [large], f.lead)).kind).toBe('committed');
				yield* f.decide(request, 'request_changes');
				const beside = yield* f.act('update', [{ target: first, set: { note: 'again' } }]);
				expect(beside).toMatchObject(refusal);
				expect(beside).not.toHaveProperty('row');
				expect(beside).not.toHaveProperty('field');
			})
	);

	it.effect(
		'what the request deletes is judged as deleted: orders a held delete names, or an import prunes',
		() =>
			Effect.gen(function* () {
				const f = yield* fixture;
				const deleted = [
					yield* f.order('deleted / 0', '40.00'),
					yield* f.order('deleted / 1', '150.00')
				];
				const deletion = yield* f.returned(
					'delete',
					deleted.map((target) => ({ target }))
				);
				yield* f.act('update', [{ target: required(deleted[0]), set: { note: 'why' } }]);
				expect(yield* f.route(deletion)).toEqual(TWO);

				const changed = yield* f.order('pruned / 0'),
					pruned = yield* f.order('pruned / 1', '150.00');
				const imported = yield* f.returned(
					'import',
					{
						rows: [{ title: 'pruned / 0', amount: '101.00' }],
						on_conflict: 'update',
						prune: { id: { in: [changed, pruned] } }
					},
					f.importer
				);
				const lower = (amount: string) =>
					f.act('update', [{ target: changed, set: { amount } }], f.importer);
				// the change alone would now need one step and the pruning two: refused, as the import itself would have been
				expect(yield* lower('30.00')).toMatchObject({ kind: 'refused', code: 'approval_split' });
				expect((yield* lower('120.00')).kind).toBe('pending_approval');
				expect(yield* f.route(imported)).toEqual(TWO);
				yield* f.decide(imported, 'reject');
				expect(yield* f.stored('pruned')).toEqual({ 'pruned / 0': '1.00', 'pruned / 1': '150.00' });
			})
	);

	it.effect(
		'an order the requester deletes meanwhile is judged as deleted, and not at all if the request made it',
		() =>
			Effect.gen(function* () {
				const f = yield* fixture;
				const { ids, request } = yield* f.raised('dropped', ['40.00', '150.00']);
				expect((yield* f.act('delete', [{ target: required(ids[1]) }])).kind).toBe(
					'pending_approval'
				);
				expect(yield* f.route(request)).toEqual(ONE);
				yield* f.decide(request, 'reject');
				expect(yield* f.stored('dropped')).toEqual({
					'dropped / 0': '1.00',
					'dropped / 1': '1.00'
				});

				const titles = ['made / 0', 'made / 1'];
				const made = yield* f.act(
					'import',
					{ rows: titles.map((title) => ({ title, amount: '60.00' })), on_conflict: 'update' },
					f.importer
				);
				if (made.kind !== 'pending_approval') throw new Error(JSON.stringify(made));
				expect(yield* f.route(made.request_id)).toEqual(TWO);
				yield* f.decide(made.request_id, 'request_changes');
				const main = yield* f.main(made.request_id);
				const other = required(
					made.records.find(({ model, id }) => model === 'orders' && id !== main)
				).id;
				expect((yield* f.act('delete', [{ target: other }], f.importer)).kind).toBe(
					'pending_approval'
				);
				expect(yield* f.route(made.request_id)).toEqual(ONE);
			})
	);

	it.effect('a save cannot carry an order outside the request past its own approval', () =>
		Effect.gen(function* () {
			const f = yield* fixture;
			const { ids, request } = yield* f.raised('beside', ['40.00', '40.00']);
			const outside = yield* f.order('beside / outside');
			const note = { target: required(ids[0]), set: { note: 'why' } };
			expect(
				yield* f.act('update', [note, { target: outside, set: { amount: '900.00' } }])
			).toMatchObject({ kind: 'refused', code: 'approval_split' });
			expect(yield* f.stored('beside / outside')).toEqual({ 'beside / outside': '1.00' });
			// named and left as it is, it asks for nothing
			expect((yield* f.act('update', [note])).kind).toBe('pending_approval');
			expect(yield* f.route(request)).toEqual(ONE);
		})
	);

	it.effect(
		'an order the callback made is not judged, as it was not at first, until the requester changes it',
		() =>
			Effect.gen(function* () {
				const f = yield* fixture;
				// the clerk may not create orders: only the callback did
				const split = [
					{ target: yield* f.order('split'), set: { amount: '40.00', note: 'split' } }
				];
				const request = yield* f.returned('update', split);
				expect(yield* f.stored('split')).toEqual({ split: '40.00', 'split (split)': '70.00' });
				const again = split.map(({ target }) => ({ target, set: { note: 'why' } }));
				const saved = yield* f.act('update', again);
				// the callback writes it once more, still in nobody's name
				expect(saved).toMatchObject({ kind: 'pending_approval', records: [{}, {}] });
				expect(yield* f.route(request)).toEqual(ONE);

				const target = yield* f.order('made by the callback');
				const outcome = yield* f.act(
					'update',
					[{ target, set: { amount: '40.00', note: 'split' } }],
					f.importer
				);
				if (outcome.kind !== 'pending_approval') throw new Error(JSON.stringify(outcome));
				yield* f.decide(outcome.request_id, 'request_changes');
				const second = required(
					outcome.records.find(({ model, id }) => model === 'orders' && id !== target)
				).id;
				expect(
					yield* f.act('update', [{ target: second, set: { amount: '2000.00' } }], f.importer)
				).toMatchObject({ kind: 'refused', key: 'errors.too_large' });
			})
	);
});
