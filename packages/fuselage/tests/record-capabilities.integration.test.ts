import { expect, it } from '@effect/vitest';
import { Effect, Predicate } from 'effect';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { PgliteDb } from '@norbital-ai/host-api/node';
import { TenantDb, type TenantDbShape } from '../src/engine/db/tenant-db.ts';
import type { Json } from '../src/decl/values.ts';
import type { Authority, Invocation } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { read_engine } from '../src/engine/query/engine.ts';
import { toPred } from '../src/engine/access/pred.ts';
import { delete_verdict, type WriteEngine } from '../src/engine/write/act.ts';
import { record_capabilities } from '../src/engine/capabilities/record.ts';
import {
	admin,
	arm,
	authority,
	delete_arm,
	grants,
	manifest,
	NOW,
	TODAY,
	write_arm
} from './write-fixture.ts';
import { exposure } from '../src/engine/access/exposure.ts';
import type { RecordParentContext } from '../src/protocol/record-contracts.ts';
import { act_one } from './support/act-one.ts';
import { with_each } from './support/guest-each.ts';

const bindings = { now: NOW, today: TODAY, tz: 'UTC' };
const FALSE = { t: 'const', value: false } as const;
/** A guest answering every policy `check` with `verdict`'s data (the dry run at record open), recording each call. */
const checks = (verdict: () => Json, calls: Invocation[] = []): Partial<WriteEngine> => ({
	guest: with_each({
		invokeProgram: () =>
			Effect.die(new Error('This fixture does not execute supplied guest programs.')),
		invoke: (inv) =>
			Effect.sync(() => {
				calls.push(inv);
				return { kind: 'ok' as const, output: inv.kind === 'policy' ? verdict() : null };
			})
	})
});
const required = <T>(value: T | undefined): T => {
	if (value === undefined) throw new Error('fixture value missing');
	return value;
};
/** A pooled database for the capability reads. */
const setup = () =>
	Effect.flatMap(TestDb.open(manifest), (pg) => withDb(TenantDb.typed(PgliteDb.make(pg))));
const withDb = (db: TenantDbShape) =>
	Effect.gen(function* () {
		let n = 0;
		const write = (
			model: string,
			verb: 'create' | 'update',
			input: Json,
			source: EngineManifest = manifest
		) =>
			Effect.gen(function* () {
				const result = yield* act_one(
					{ manifest: source, db },
					{
						model,
						verb,
						input,
						authority: admin,
						bindings,
						key: `cap-${n}`,
						invocationId: `cap-${n++}`,
						issuedAt: NOW
					}
				);
				if (result.outcome.kind !== 'committed') throw new Error(JSON.stringify(result.outcome));
				return result.outcome.records;
			});
		const create = () =>
			Effect.gen(function* () {
				const rows = yield* write('orders', 'create', [
					{
						title: 'Desk',
						lines: [{ label: 'Line', amount: '1' }]
					}
				]);
				const parent = rows.find((row) => row.model === 'orders'),
					child = rows.find((row) => row.model === 'lines');
				if (parent === undefined || child === undefined) throw new Error('fixture records missing');
				return { parent: parent.id, child: child.id };
			});
		const batch = (
			model: string,
			ids: readonly string[],
			auth: Authority = admin,
			options: Partial<WriteEngine> = {},
			parent?: RecordParentContext,
			query?: string
		) => {
			const engine: WriteEngine = { manifest, db, ...options };
			const reads = read_engine({ manifest: engine.manifest, db });
			return record_capabilities(
				engine,
				model,
				ids,
				auth,
				bindings,
				(refs) =>
					reads
						.run(
							refs.map(([model, id]) => ({
								kind: 'get' as const,
								model,
								id,
								select: { fields: null, relations: {} },
								...(query === undefined ? {} : { query })
							})),
							{ as: 'caller', authority: auth },
							bindings
						)
						.pipe(Effect.map((rows) => rows.map((row) => (Predicate.isObject(row) ? row : null)))),
				parent
			);
		};
		/** One record's advice, through the same batch. */
		const capabilities = (
			model: string,
			id: string,
			auth: Authority = admin,
			options: Partial<WriteEngine> = {},
			parent?: RecordParentContext,
			query?: string
		) =>
			batch(model, [id], auth, options, parent, query).pipe(
				Effect.map(([advice]) => advice ?? null)
			);
		return { db, write, create, capabilities, batch };
	});

it.live(
	"nested-only child edits use the root's layer columns, layer scope, locks and revision, never the child's own grant",
	() =>
		Effect.gen(function* () {
			const { db, write, create, capabilities } = yield* setup();
			const { parent, child } = yield* create();
			const source: EngineManifest = {
				...manifest,
				exposures: {
					...manifest.exposures,
					lines: { queries: { default: { lines: { fields: 'all' } } } }
				}
			};
			const readOnly = grants('lines', { create: [], update: [], delete: [] });
			const layer = { 'orders.lines': ['label', 'amount'] };
			const auth = authority({
				orders: grants('orders', { update: [write_arm(layer)] }),
				lines: readOnly
			});
			const context = { model: 'orders', id: parent, relation: 'lines' };
			expect(
				(yield* capabilities('lines', child, auth, { manifest: source }))?.update.allowed
			).toBe(false);
			const nested = yield* capabilities('lines', child, auth, { manifest: source }, context);
			expect(nested?.fields['amount']).toEqual({ writable: true, proposal: false, reasons: [] });
			expect(nested?.delete.allowed).toBe(true);
			expect((yield* exposure(source, auth))['orders']?.update?.with?.['lines']).toMatchObject({
				update: { columns: ['label', 'amount'] },
				delete: true
			});
			const denied = authority({
				orders: grants('orders', { update: [write_arm({ orders: ['note'] })] }),
				lines: readOnly
			});
			expect(
				(yield* capabilities('lines', child, denied, { manifest: source }, context))?.update.allowed
			).toBe(false);
			// the root's layer narrows the child; the child's own update grant (every column) is never consulted
			const restrictedChild = authority({
				orders: grants('orders', { update: [write_arm({ 'orders.lines': ['label'] })] }),
				lines: grants('lines')
			});
			expect(
				(yield* capabilities('lines', child, restrictedChild, { manifest: source }, context))
					?.fields['amount']?.writable
			).toBe(false);
			// the update check's dry run approves: the child's columns are proposals
			const proposer = authority({
				orders: grants('orders', { update: [write_arm(layer, true)] }),
				lines: readOnly
			});
			const approving = checks(() => ({
				kind: 'approve',
				flow: {
					steps: [{ name: 'Review', teams: ['t'], users: [], required: 1 }],
					superseded_by: []
				}
			}));
			expect(
				(yield* capabilities('lines', child, proposer, { manifest: source, ...approving }, context))
					?.fields['amount']
			).toMatchObject({ writable: false, proposal: true });
			// the root's `orders.lines` layer scope hides the child: no capability through that parent
			const hidden = authority({
				orders: grants('orders', {
					read: { default: { orders: [arm()], 'orders.lines': [arm(FALSE)] } },
					update: [write_arm(layer)]
				}),
				lines: readOnly
			});
			expect(yield* capabilities('lines', child, hidden, { manifest: source }, context)).toBeNull();
			const related = authority({
				orders: grants('orders', {
					read: {
						default: {
							orders: [arm()],
							'orders.lines': [
								arm(yield* toPred(source, 'lines', { order: { is: { title: { eq: 'Desk' } } } }))
							]
						}
					},
					update: [write_arm(layer)]
				}),
				lines: readOnly
			});
			expect(
				(yield* capabilities('lines', child, related, { manifest: source }, context))?.fields[
					'amount'
				]?.writable
			).toBe(true);
			const other = yield* write('orders', 'create', [{ title: 'Other' }]);
			const otherParent = other.find((row) => row.model === 'orders');
			if (otherParent === undefined) throw new Error('missing parent');
			expect(
				yield* capabilities(
					'lines',
					child,
					auth,
					{ manifest: source },
					{ ...context, id: otherParent.id }
				)
			).toBeNull();
			const result = yield* act_one(
				{ manifest: source, db },
				{
					model: 'orders',
					verb: 'update',
					input: [
						{
							target: parent,
							set: { lines: { update: [{ target: child, set: { amount: '2' } }] } }
						}
					],
					authority: auth,
					bindings,
					observed: { [parent]: 1, [child]: 1 },
					key: 'nested-cap',
					invocationId: 'nested-cap',
					issuedAt: NOW
				}
			);
			expect(result.outcome.kind).toBe('committed');
			yield* write('orders', 'update', [{ target: parent, set: { status: 'submitted' } }]);
			expect(
				(yield* capabilities('lines', child, auth, { manifest: source }, context))?.fields['amount']
					?.reasons
			).toContain('owned_parent_locked');
		})
);

it.live('free links and declared unlinks gain only their nested foreign-key capability', () =>
	Effect.gen(function* () {
		const { write, create, capabilities } = yield* setup();
		const { parent } = yield* create();
		const source: EngineManifest = {
			...manifest,
			exposures: {
				...manifest.exposures,
				tags: {
					queries: { default: { tags: { fields: 'all' } } },
					create: { columns: { tags: ['name'] } }
				}
			}
		};
		const records = yield* write('tags', 'create', [{ name: 'Free' }], source);
		const tag = records.find((row) => row.model === 'tags');
		if (tag === undefined) throw new Error('missing tag');
		const auth = authority({
			orders: grants('orders', { update: [write_arm({ 'orders.tags': [] })] }),
			tags: grants('tags', { create: [], update: [], delete: [] })
		});
		const context = { model: 'orders', id: parent, relation: 'tags' };
		const linking = yield* capabilities('tags', tag.id, auth, { manifest: source }, context);
		expect(linking?.fields['order']?.writable).toBe(true);
		expect(linking?.fields['name']?.writable).toBe(false);
		expect(linking?.delete.allowed).toBe(false);
		yield* write('orders', 'update', [{ target: parent, set: { tags: { link: [tag.id] } } }]);
		expect(
			(yield* capabilities('tags', tag.id, auth, { manifest: source }, context))?.fields['order']
				?.writable
		).toBe(true);
	})
);

it.live('publishes the fields of the query the caller reads; a query it lacks hides them', () =>
	Effect.gen(function* () {
		const { create, capabilities } = yield* setup();
		const { parent } = yield* create();
		const orders = required(manifest.exposures['orders']);
		const source: EngineManifest = {
			...manifest,
			exposures: {
				...manifest.exposures,
				orders: {
					...orders,
					queries: { ...orders.queries, brief: { orders: { fields: ['note', 'status'] } } }
				}
			}
		};
		const auth = authority({
			orders: grants('orders', {
				read: { brief: { orders: [arm()] } },
				update: [write_arm({ orders: ['note'] })]
			})
		});
		const caps = yield* capabilities(
			'orders',
			parent,
			auth,
			{ manifest: source },
			undefined,
			'brief'
		);
		expect(caps?.fields).toEqual({
			note: { writable: true, proposal: false, reasons: [] },
			status: { writable: false, proposal: false, reasons: ['no_grant'] },
			// the declared update layers: the arm names neither
			lines: { writable: false, proposal: false, reasons: ['no_grant'] },
			tags: { writable: false, proposal: false, reasons: ['no_grant'] }
		});
		expect(caps?.update.allowed).toBe(true);
		expect(JSON.stringify(caps)).not.toContain('number');
		expect(JSON.stringify(caps)).not.toContain('title');
		// the default query is not granted: reading it is refused
		expect(
			yield* Effect.flip(capabilities('orders', parent, auth, { manifest: source }))
		).toMatchObject({ code: 'forbidden' });
		const unreadable = authority({
			orders: grants('orders', { read: { default: { orders: [arm(FALSE)] } } })
		});
		expect(yield* capabilities('orders', parent, unreadable)).toBeNull();
	})
);

it.live(
	"edit-ability is the update check's dry run on the stored record, one call per open, no write",
	() =>
		Effect.gen(function* () {
			const { db, create, capabilities } = yield* setup();
			const { child } = yield* create();
			const auth = authority({
				lines: grants('lines', { update: [write_arm({ lines: ['amount'] }, true)] })
			});
			// the check stands in for a read of the parent's note
			let editable = false;
			const calls: Invocation[] = [];
			const engine = checks(
				() => (editable ? { kind: 'allow' } : { kind: 'refuse', message: 'Not editable yet.' }),
				calls
			);
			expect((yield* capabilities('lines', child, auth, engine))?.fields['amount']).toMatchObject({
				writable: false,
				proposal: false
			});
			expect(calls).toHaveLength(1);
			expect(calls[0]).toMatchObject({
				kind: 'policy',
				target: 'p.lines.update',
				input: [{ before: { id: child }, set: {}, after: { id: child } }]
			});
			editable = true;
			expect((yield* capabilities('lines', child, auth, engine))?.fields['amount']).toEqual({
				writable: true,
				proposal: false,
				reasons: []
			});
			expect(calls).toHaveLength(2);
			const [line] = yield* db.read([
				{ text: `select revision from lines where id = $1`, params: [child] }
			]);
			expect(line?.rows).toEqual([{ revision: 1 }]);
		})
);

it.live(
	'rechecks readability when the row moves outside the caller scope during the capability read',
	() =>
		Effect.gen(function* () {
			const { db, write, create } = yield* setup();
			const { parent } = yield* create();
			const auth = authority({
				orders: grants('orders', {
					read: {
						default: { orders: [arm(yield* toPred(manifest, 'orders', { title: { eq: 'Desk' } }))] }
					}
				})
			});
			const reads = read_engine({ manifest, db });
			const result = yield* record_capabilities(
				{ manifest, db },
				'orders',
				[parent],
				auth,
				bindings,
				(refs) =>
					Effect.gen(function* () {
						const rows = yield* reads.run(
							refs.map(([model, id]) => ({
								kind: 'get' as const,
								model,
								id,
								select: { fields: null, relations: {} }
							})),
							{ as: 'caller', authority: auth },
							bindings
						);
						yield* write('orders', 'update', [{ target: parent, set: { title: 'Private' } }]);
						return rows.map((row) => (Predicate.isObject(row) ? row : null));
					})
			);
			expect(result).toEqual([null]);
		})
);

it.live('rechecks a many-relation read scope before exposing record capabilities', () =>
	Effect.gen(function* () {
		const { db, write, create, capabilities } = yield* setup();
		const { parent, child } = yield* create();
		const predicate = yield* toPred(manifest, 'orders', {
			lines: { some: { amount: { gte: 1 } } }
		});
		const auth = authority({
			orders: grants('orders', {
				read: { default: { orders: [arm(predicate)] } },
				update: [write_arm({ orders: ['note'] })]
			})
		});
		expect((yield* capabilities('orders', parent, auth))?.fields['note']?.writable).toBe(true);
		const reads = read_engine({ manifest, db });
		const result = yield* record_capabilities(
			{ manifest, db },
			'orders',
			[parent],
			auth,
			bindings,
			(refs) =>
				Effect.gen(function* () {
					const rows = yield* reads.run(
						refs.map(([model, id]) => ({
							kind: 'get' as const,
							model,
							id,
							select: { fields: null, relations: {} }
						})),
						{ as: 'caller', authority: auth },
						bindings
					);
					yield* write('lines', 'update', [{ target: child, set: { amount: '0' } }]);
					return rows.map((row) => (Predicate.isObject(row) ? row : null));
				})
		);
		expect(result).toEqual([null]);
	})
);

it.live(
	'distinguishes state restrictions, immutable owned parents and independent relationships',
	() =>
		Effect.gen(function* () {
			const { write, create, capabilities } = yield* setup();
			const { parent, child } = yield* create();
			const source: EngineManifest = {
				...manifest,
				exposures: {
					...manifest.exposures,
					tags: {
						queries: { default: { tags: { fields: 'all' } } },
						create: { columns: { tags: ['name'] } },
						update: { columns: { tags: ['name'] } }
					}
				}
			};
			const tags = yield* write('tags', 'create', [{ name: 'Independent' }], source);
			const tag = tags.find((row) => row.model === 'tags');
			if (tag === undefined) throw new Error('fixture tag missing');
			yield* write('orders', 'update', [
				{
					target: parent,
					set: { tags: { link: [tag.id] }, status: 'submitted' }
				}
			]);
			const parentCaps = yield* capabilities('orders', parent);
			expect(parentCaps?.fields['title']?.reasons).toContain('state_locked');
			expect(parentCaps?.fields['note']?.writable).toBe(true);
			const childCaps = yield* capabilities('lines', child);
			expect(childCaps?.fields['order']?.reasons).toContain('owned_parent');
			expect(childCaps?.fields['amount']?.reasons).toContain('owned_parent_locked');
			expect(childCaps?.update.allowed).toBe(false);
			expect(
				(yield* capabilities('tags', tag.id, admin, { manifest: source }))?.fields['name']?.writable
			).toBe(true);
		})
);

it.live('ordinary writable masks remain precise without provisional approval stamps', () =>
	Effect.gen(function* () {
		const { create, capabilities } = yield* setup();
		const { parent } = yield* create();
		const auth = authority({
			orders: grants('orders', { update: [write_arm({ orders: ['note'] })] })
		});
		const caps = yield* capabilities('orders', parent, auth);
		expect(caps?.fields['note']?.writable).toBe(true);
		expect(caps?.fields['title']?.writable).toBe(false);
	})
);

it.live('sync-owned fields stay readable and local fields remain writable', () =>
	Effect.gen(function* () {
		const { create, capabilities } = yield* setup();
		const { parent } = yield* create();
		// A read-only ERP sync owns every field outside the local update columns: `update` fields not in `create`, which
		// only the sync writes (its policies are granted `title` there).
		const orders = required(manifest.exposures['orders']);
		const source: EngineManifest = {
			...manifest,
			exposures: {
				...manifest.exposures,
				orders: {
					...orders,
					create: { columns: { orders: ['title'] } },
					update: {
						columns: { ...required(orders.update).columns, orders: ['title', 'note', 'status'] }
					},
					syncs: { erp: { with: 'erp', read: true } }
				}
			},
			integrations: {
				erp: {
					description: 'An ERP',
					driver: 'sqlserver'
				}
			}
		};
		const caps = yield* capabilities('orders', parent, admin, { manifest: source });
		expect(caps?.fields['title']).toEqual({
			writable: false,
			proposal: false,
			reasons: ['sync_owned']
		});
		expect(caps?.fields['note']).toEqual({ writable: true, proposal: false, reasons: [] });
		expect((yield* exposure(source, admin))['orders']).toMatchObject({
			readonly_fields: { title: 'sync_owned' },
			syncs: { erp: { kind: 'remote', with: 'erp' } }
		});
		const reader = authority({ orders: grants('orders') });
		expect((yield* exposure(source, reader))['orders']?.syncs).toBeUndefined();
		expect(
			(yield* exposure(source, {
				...reader,
				capabilities: { ...reader.capabilities, syncs: ['orders.erp'] }
			}))['orders']?.syncs
		).toEqual({ erp: { kind: 'remote', with: 'erp' } });
	})
);

it.live(
	'children asked together are judged under their parent once, in as many statements as one child, in the order asked',
	() =>
		Effect.gen(function* () {
			const { db, write, batch } = yield* setup();
			const records = yield* write('orders', 'create', [
				{
					title: 'Desk',
					lines: [
						{ label: 'A', amount: '1' },
						{ label: 'B', amount: '2' },
						{ label: 'C', amount: '3' }
					]
				}
			]);
			const parent = required(records.find((row) => row.model === 'orders')).id;
			const [first, ...rest] = records.filter((row) => row.model === 'lines').map((row) => row.id);
			const source: EngineManifest = {
				...manifest,
				exposures: {
					...manifest.exposures,
					lines: { queries: { default: { lines: { fields: 'all' } } } }
				}
			};
			const auth = authority({
				orders: grants('orders', { update: [write_arm({ 'orders.lines': ['label', 'amount'] })] }),
				lines: grants('lines', { create: [], update: [], delete: [] })
			});
			const context = { model: 'orders', id: parent, relation: 'lines' };
			let statements = 0;
			const counted: TenantDbShape = {
				...db,
				read: (sql) => ((statements += sql.length), db.read(sql))
			};
			const missing = crypto.randomUUID();
			const many = yield* batch(
				'lines',
				[required(first), missing, ...rest],
				auth,
				{ manifest: source, db: counted },
				context
			);
			const together = statements;
			statements = 0;
			yield* batch('lines', [required(first)], auth, { manifest: source, db: counted }, context);
			expect(together).toBe(statements);
			expect(many.map((advice) => advice?.id ?? null)).toEqual([first, null, ...rest]);
			expect(
				many.filter((advice) => advice !== null).map((advice) => advice.fields['amount'])
			).toEqual([first, ...rest].map(() => ({ writable: true, proposal: false, reasons: [] })));
		})
);

it.live(
	'records asked together are each judged on their own, in one read and one guest run per verb',
	() =>
		Effect.gen(function* () {
			const { db, write, batch } = yield* setup();
			const ids = (yield* write('orders', 'create', [
				{ title: 'Desk' },
				{ title: 'Chair' },
				{ title: 'Lamp' }
			]))
				.filter((row) => row.model === 'orders')
				.map((row) => row.id);
			const auth = authority({
				orders: grants('orders', {
					update: [write_arm({ orders: ['note'] }, true)],
					delete: [delete_arm(true)]
				})
			});
			const runs: (readonly { readonly target: string; readonly input: Json }[])[] = [];
			const chair = JSON.stringify(ids[1]);
			// the one verdict refuses the chair alone: the rows beside it keep theirs
			const engine: Partial<WriteEngine> = {
				guest: {
					invoke: () => Effect.die(new Error('A verdict runs with its batch.')),
					invokeProgram: () => Effect.die(new Error('No supplied program runs here.')),
					invokeEach: (_invocation, parts) =>
						Effect.sync(() => {
							runs.push(parts);
							return parts.map(({ input }) => ({
								kind: 'ok' as const,
								output: JSON.stringify(input).includes(chair)
									? { kind: 'refuse', message: 'Not this one.' }
									: { kind: 'allow' }
							}));
						})
				}
			};
			let reads = 0;
			const counted: TenantDbShape = {
				...db,
				read: (statements) => (reads++, db.read(statements))
			};
			const many = yield* batch('orders', ids, auth, { ...engine, db: counted });
			const together = reads;
			expect(many.map((advice) => advice?.update.allowed)).toEqual([true, false, true]);
			expect(many.map((advice) => advice?.delete.allowed)).toEqual([true, false, true]);
			expect(runs.map((parts) => parts.map(({ target }) => target))).toEqual([
				ids.map(() => 'p.orders.update'),
				ids.map(() => 'p.orders.delete')
			]);
			// one record asks as many reads as three
			reads = 0;
			yield* batch('orders', ids.slice(0, 1), auth, { ...engine, db: counted });
			expect(together).toBe(reads);
		})
);

it.live('a delete verdict reads every record once and judges them in one verdict', () =>
	Effect.gen(function* () {
		const { db, write } = yield* setup();
		const ids = (yield* write('orders', 'create', [{ title: 'Desk' }, { title: 'Chair' }]))
			.filter((row) => row.model === 'orders')
			.map((row) => row.id);
		const auth = authority({ orders: grants('orders', { delete: [delete_arm(true)] }) });
		const calls: Invocation[] = [];
		let reads = 0;
		const counted: TenantDbShape = { ...db, read: (statements) => (reads++, db.read(statements)) };
		const engine: WriteEngine = {
			manifest,
			db: counted,
			...checks(
				() => ({
					kind: 'approve',
					flow: {
						steps: [{ name: 'Review', teams: ['t'], users: [], required: 1 }],
						superseded_by: []
					}
				}),
				calls
			)
		};
		expect(yield* delete_verdict(engine, 'orders', ids, auth, bindings)).toBe('approve');
		expect(reads).toBe(1);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			target: 'p.orders.delete',
			input: ids.map((id) => ({ before: { id }, set: {}, after: null }))
		});
		expect(
			yield* delete_verdict(engine, 'orders', [ids[0] ?? '', crypto.randomUUID()], auth, bindings)
		).toBe('refuse');
	})
);

it.effect('exposure reports redacted non-hidden fields omitted by a narrow query', () =>
	Effect.gen(function* () {
		const orders = required(manifest.models['orders']);
		const ordersExposure = required(manifest.exposures['orders']);
		const source: EngineManifest = {
			...manifest,
			models: {
				...manifest.models,
				orders: {
					...orders,
					fields: {
						...orders.fields,
						secret_payload: { kind: 'json', optional: true },
						internal_key: { kind: 'text', optional: true, hidden: true }
					}
				}
			},
			exposures: {
				...manifest.exposures,
				orders: {
					...ordersExposure,
					queries: {
						...ordersExposure.queries,
						logistics: { orders: { fields: ['title'] } }
					}
				}
			}
		};
		const narrow = authority({
			orders: {
				read: { logistics: { orders: [arm()] } },
				create: [],
				update: [],
				delete: [],
				erase: [],
				moves: {}
			}
		});
		const exposed = yield* exposure(source, narrow);
		expect(exposed['orders']?.query).toBe('logistics');
		expect(Object.keys(exposed['orders']?.fields ?? {})).toEqual(['title']);
		expect(exposed['orders']?.redacted).toMatchObject({
			note: {},
			secret_payload: { wide: true }
		});
		expect(exposed['orders']?.redacted?.['internal_key']).toBeUndefined();
		expect(exposed['orders']?.write_only).toBeUndefined();
		const full = yield* exposure(source, admin);
		expect(full['orders']?.redacted).toBeUndefined();
		// what its holder may write and not read stays a form's field, and no view's
		const writer = yield* exposure(
			source,
			authority({
				orders: {
					read: { logistics: { orders: [arm()] } },
					create: [],
					update: [{ ...arm(), check: false, columns: { orders: ['title', 'note'] } }],
					delete: [],
					erase: [],
					moves: {}
				}
			})
		);
		expect(Object.keys(writer['orders']?.fields ?? {})).toEqual(
			expect.arrayContaining(['title', 'note'])
		);
		expect(writer['orders']?.write_only).toEqual(['note']);
	})
);
