// The act's admission as the engine asks it (`write/admit.ts`), over real declarations: what its rows and grants are
// told to the kernel as. The kernel's law is `write/admission.verify.tla.ts`.
import { Effect } from 'effect';
import { describe, expect, it } from '@effect/vitest';
import { compile_authority, type Holder } from '../src/engine/access/authority.ts';
import { catalog_of } from '../src/engine/access/pred.ts';
import type { EngineActor, RowData } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { admit } from '../src/engine/write/admit.ts';
import { Flattener, layerSel, type Item } from '../src/engine/write/flatten.ts';
import { k } from '../src/engine/write/shared.ts';

const m: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		orders: {
			description: '',
			record_label: 'record.code',
			fields: {
				code: { kind: 'text' },
				note: { kind: 'text', optional: true },
				status: {
					kind: 'state',
					initial: 'draft',
					states: { draft: { to: ['sent'] }, sent: { to: ['paid'] }, paid: {} }
				}
			}
		},
		notes: { description: '', record_label: 'record.body', fields: { body: { kind: 'text' } } },
		lines: {
			description: '',
			record_label: 'record.qty',
			fields: {
				qty: { kind: 'int' },
				stage: {
					kind: 'state',
					initial: 'open',
					states: { open: { to: ['packed'] }, packed: {} }
				}
			}
		}
	},
	relationships: {
		'lines.order': { to: 'orders', inverse: 'lines', owned: true },
		'notes.order': { to: 'orders', inverse: 'notes', optional: true }
	},
	exposures: {
		orders: {
			queries: {
				default: {
					orders: { fields: 'all' },
					'orders.lines': { fields: 'all' },
					'orders.notes': { fields: 'all' }
				}
			},
			create: { columns: { orders: ['code', 'note', 'status'] } },
			update: {
				columns: {
					orders: ['code', 'note', 'status'],
					'orders.lines': ['qty', 'stage'],
					'orders.notes': ['body']
				}
			}
		}
	},
	integrations: {},
	policies: {
		clerk: {
			audience: 'member',
			description: '',
			grants: {
				orders: {
					queries: { default: {} },
					create: {},
					update: { moves: { status: ['draft->sent'] } }
				}
			}
		}
	},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};
const cat = catalog_of(m);
const actor: EngineActor = {
	kind: 'member',
	id: 'u1',
	email: 'a@x.io',
	phone: null,
	external: false,
	teams: [],
	team_path: [],
	admin: false,
	party: null
};
const authority = (over: Partial<Holder> = {}) =>
	Effect.runSync(compile_authority(m, { actor, admin: false, policies: ['clerk'], ...over }, 'k'));
const ORDER = '0199a000-0000-7000-8000-000000000001',
	LINE = '0199a000-0000-7000-8000-000000000002';
const stored = (status: string): ReadonlyMap<string, RowData> =>
	new Map([
		[k('orders', ORDER), { id: ORDER, revision: 3, code: 'A-1', note: null, status }],
		[k('lines', LINE), { id: LINE, revision: 1, order: ORDER, qty: 1, stage: 'open' }]
	]);
/** Every stored row within the writer's read scope and its update grant's. */
const scope = {
	visibility: new Map([[k('orders', ORDER), true]]),
	writable: new Map([[k('update', k('orders', ORDER)), true]])
};
const CREATE = layerSel(m, cat, { orders: ['code', 'note', 'status'] }, 'create', 'orders'),
	UPDATE = layerSel(
		m,
		cat,
		{
			orders: ['code', 'note', 'status'],
			'orders.lines': ['qty', 'stage'],
			'orders.notes': ['body']
		},
		'update',
		'orders'
	);
const flattened = (build: (f: Flattener) => void): readonly Item[] => {
	const f = new Flattener(m, cat, () => '0199a000-0000-7000-8000-00000000000f');
	build(f);
	expect(f.problems).toEqual([]);
	return f.items;
};
/** An import's row as the act holds it once its key found the stored order: an upsert named by that row's id. */
const imported = (
	row: { readonly [field: string]: string },
	on_conflict: 'update' | 'keep' = 'update'
): readonly Item[] => {
	const items = flattened((f) =>
		f.create('orders', CREATE, row, [0], undefined, { on: ['code'], on_conflict })
	);
	for (const item of items) item.change.id = ORDER;
	return items;
};

describe('engine/write: admission', () => {
	it('an import that finds its row needs the state move an update needs', () => {
		const items = imported({ code: 'A-1', status: 'paid' });
		expect(admit(m, cat, authority(), 'orders', items, stored('sent'), scope)).toMatchObject({
			kind: 'refused',
			code: 'forbidden',
			message: "You may not move status to 'paid'.",
			field: 'status',
			row: 0
		});
		// the edge its policy grants, the state it already holds, and an administrator
		const granted = admit(
			m,
			cat,
			authority(),
			'orders',
			imported({ code: 'A-1', status: 'sent' }),
			stored('draft'),
			scope
		);
		expect(granted).toMatchObject({ update: [{ policy: 'clerk' }] });
		expect(admit(m, cat, authority(), 'orders', items, stored('paid'), scope)).toMatchObject({
			update: [{ policy: 'clerk' }]
		});
		expect(
			admit(m, cat, authority({ admin: true }), 'orders', items, stored('sent'), scope)
		).toBeUndefined();
	});

	it('an import that keeps the row it finds writes nothing: no move is asked', () => {
		const items = imported({ code: 'A-1', status: 'paid' }, 'keep');
		expect(admit(m, cat, authority(), 'orders', items, stored('sent'), scope)).not.toMatchObject({
			code: 'forbidden'
		});
	});

	it('an import that finds no row creates it: no move is asked', () => {
		const items = flattened((f) =>
			f.create('orders', CREATE, { code: 'B-2', status: 'paid' }, [0], undefined, {
				on: ['code'],
				on_conflict: 'update'
			})
		);
		expect(admit(m, cat, authority(), 'orders', items, new Map(), scope)).toMatchObject({
			create: [{ policy: 'clerk' }]
		});
	});

	it('an update is told as before: its move, its row and the line its order holds', () => {
		const moved = (status: string) =>
			flattened((f) => f.update('orders', UPDATE, ORDER, { status }, null, [0]));
		expect(
			admit(m, cat, authority(), 'orders', moved('paid'), stored('sent'), scope)
		).toMatchObject({ code: 'forbidden', message: "You may not move status to 'paid'." });
		expect(
			admit(m, cat, authority(), 'orders', moved('sent'), stored('draft'), {
				...scope,
				writable: new Map()
			})
		).toMatchObject({ code: 'forbidden', message: 'You may not change this record.' });
		expect(admit(m, cat, authority(), 'orders', moved('sent'), new Map(), scope)).toMatchObject({
			code: 'not_found',
			message: 'The record does not exist.'
		});
		// a line is written through its order: its order's arm names its path, and no `moves` of its own is asked
		const line = flattened((f) =>
			f.update(
				'orders',
				UPDATE,
				ORDER,
				{ lines: { update: [{ target: LINE, set: { stage: 'packed' } }] } },
				null,
				[0]
			)
		);
		expect(admit(m, cat, authority(), 'orders', line, stored('draft'), scope)).toMatchObject({
			update: [{ policy: 'clerk' }]
		});
		const elsewhere = new Map(stored('draft')).set(k('lines', LINE), {
			id: LINE,
			revision: 1,
			order: '0199a000-0000-7000-8000-000000000009',
			qty: 1,
			stage: 'open'
		});
		expect(admit(m, cat, authority(), 'orders', line, elsewhere, scope)).toMatchObject({
			code: 'not_found',
			message: 'The record does not belong here.'
		});
	});

	it('a link takes in a child the writer reads, that no other order holds', () => {
		const NOTE = '0199a000-0000-7000-8000-000000000003',
			OTHER = '0199a000-0000-7000-8000-000000000009';
		const link = flattened((f) =>
			f.update('orders', UPDATE, ORDER, { notes: { link: [NOTE] } }, null, [0])
		);
		const holding = (order: string | null) =>
			new Map(stored('draft')).set(k('notes', NOTE), { id: NOTE, revision: 1, order, body: 'x' });
		const reading = { ...scope, visibility: new Map(scope.visibility).set(k('notes', NOTE), true) };
		// a free note the writer reads, and one already this order's
		for (const order of [null, ORDER])
			expect(admit(m, cat, authority(), 'orders', link, holding(order), reading)).toMatchObject({
				update: [{ policy: 'clerk' }]
			});
		// a note the writer does not read is no record to it, whoever holds it
		expect(admit(m, cat, authority(), 'orders', link, holding(null), scope)).toMatchObject({
			code: 'not_found',
			message: 'The record does not exist.'
		});
		// one another order holds stays there, unless the writer may itself update it
		expect(admit(m, cat, authority(), 'orders', link, holding(OTHER), reading)).toMatchObject({
			code: 'not_found',
			message: 'The record does not belong here.'
		});
		expect(
			admit(m, cat, authority(), 'orders', link, holding(OTHER), {
				...reading,
				writable: new Map(reading.writable).set(k('update', k('notes', NOTE)), true)
			})
		).toMatchObject({ update: [{ policy: 'clerk' }] });
		expect(
			admit(m, cat, authority({ admin: true }), 'orders', link, holding(OTHER), scope)
		).toBeUndefined();
	});

	it('a nested upsert by id changes only a child its parent holds', () => {
		const upsert = flattened((f) =>
			f.update('orders', 'any', ORDER, { lines: { upsert: [{ id: LINE, qty: 5 }] } }, null, [0])
		);
		expect(admit(m, cat, authority(), 'orders', upsert, stored('draft'), scope)).toMatchObject({
			update: [{ policy: 'clerk' }]
		});
		const elsewhere = new Map(stored('draft')).set(k('lines', LINE), {
			id: LINE,
			revision: 1,
			order: '0199a000-0000-7000-8000-000000000009',
			qty: 1,
			stage: 'open'
		});
		expect(admit(m, cat, authority(), 'orders', upsert, elsewhere, scope)).toMatchObject({
			code: 'not_found',
			message: 'The record does not belong here.'
		});
	});
});
