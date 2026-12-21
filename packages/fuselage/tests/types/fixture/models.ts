import { install } from '../../../src/decl/runtime/guest.ts';
install();
// A hand-written workspace for the type corpus: the `+model.ts` and `+<sync>.sync.ts` literals a template writes, every
// body inline. `../registry.ts` is what `fuselage sync` prints for them: each body is typed from it by the model's name.
import { custom_field, model, sync } from '../../../src/index.ts';
import type { Finding, Id, InstanceId, SyncRow } from '../../../src/index.ts';

// a runtime conversation instance (never evaluated here)
declare const whatsapp_account: InstanceId<'whatsapp'>;
declare const finance: Id<'sys_team'>;

export const customers = model('customers', {
	description: 'Buyers',
	record_label: 'record.name',
	fields: {
		name: { kind: 'text' },
		email: { kind: 'text', format: 'email', optional: true },
		tier: { kind: 'enum', values: ['basic', 'gold'], default: 'basic' },
		tags: { kind: 'text', many: true, optional: true },
		order_count: { kind: 'count', of: 'orders' },
		hotline: {
			kind: 'ref',
			to: 'sys_integration',
			optional: true,
			where: { integration: { eq: 'whatsapp' } }
		},
		name_upper: { kind: 'text', computed: 'upper(name)' },
		email_lower: { kind: 'text', computed: 'lower(email)' },
		email_label: { kind: 'text', computed: "email + ' contact'" },
		email_default: { kind: 'text', computed: "coalesce(email, 'unknown')" },
		email_chain: { kind: 'text', computed: 'upper(email_lower)' }
	},

	outputs: { default: { fields: 'all' }, directory: { fields: ['name', 'tier'] } },
	create: {
		fields: ['name', 'email', 'tier'],
		filled: { fields: ['name'] },
		transform: function* (rows) {
			return rows.map(({ set }) => (set.name === undefined ? { ...set, name: set.email ?? 'unknown' } : set));
		}
	},
	update: { fields: ['name', 'email', 'tier', 'tags'] },
	delete: {},
	// a buyer's personal data: the model opts into erasure
	erase: { fields: ['name', 'email', 'tags'] },
	indexes: { find: { text: ['name'] } }
});

// two ways with the ERP: `read` pulls changed customers, `write` sends each committed change
export const customers_crm = sync('customers', 'crm', {
	with: 'erp',
	policies: ['sales_rep'],
	every: '1h',
	read: function* ({ cursor }, ctx) {
		const page = yield* ctx.request({
			method: 'GET',
			path: 'customers',
			query: { since: String(cursor ?? '') },
			output: {
				kind: 'object',
				fields: { id: { kind: 'text' }, name: { kind: 'text' }, updated: { kind: 'text' } },
				many: true
			}
		});
		return {
			rows: page.map((c) => ({ $id: c.id, $version: c.updated, name: c.name })),
			cursor: page.length,
			more: false
		};
	},
	write: function* (changes, ctx) {
		const acks = [];
		for (const { op, row, $id, $version } of changes) {
			const sent = yield* ctx.request({
				method: op === 'create' ? 'POST' : op === 'update' ? 'PATCH' : 'DELETE',
				path: $id === null ? 'customers' : `customers/${$id}`,
				headers: $version === null ? {} : { 'If-Match': $version },
				body: { name: row.name },
				output: { kind: 'object', fields: { id: { kind: 'text' }, updated: { kind: 'text' } } }
			});
			acks.push({ id: row.id, $id: sent.id, $version: sent.updated });
		}
		return acks;
	}
});

export const orders = model('orders', {
	description: 'Sales orders',
	record_label:
		"[record.number != null ? string(record.number) : '', record.customer != null ? string(record.customer) : ''].filter(part, part != '').join(' · ')",
	fields: {
		number: { kind: 'seq', pattern: 'SO-{0000}' },
		customer: { kind: 'ref', to: 'customers', inverse: 'orders' },
		owner: { kind: 'ref', to: 'sys_user', optional: true, default: { var: 'actor.id' } },
		ledger: {
			kind: 'ref',
			to: 'sys_integration',
			optional: true,
			where: { integration: { eq: 'kingdee' } }
		},
		status: {
			kind: 'state',
			initial: 'draft',
			states: {
				draft: { to: ['submitted'] },
				submitted: { to: ['ordered', 'draft'] },
				ordered: {}
			}
		},
		note: { kind: 'text', optional: true },
		due: { kind: 'date', optional: true },
		placed_at: { kind: 'instant', optional: true },
		total: { kind: 'sum', of: 'lines.amount', where: { qty: { gt: 0 } } },
		line_count: { kind: 'count', of: 'lines' },
		colour: { kind: 'vector', dim: 3, metric: 'l2', optional: true },
		due_soon: { kind: 'date', computed: 'plus_days(due, -7)' }
	},

	constraints: {
		has_customer: { check: { customer: { is_null: false } } },
		submitted: { locked: { status: { eq: 'submitted' } }, except: ['status', 'note', 'lines'] },
		ordered: { locked: { status: { eq: 'ordered' } } }
	},

	outputs: {
		default: { fields: 'all', customer: { fields: ['name', 'tier'] }, lines: { fields: 'all' } },
		logistics: { fields: ['number', 'status', 'customer'], lines: { fields: ['item', 'qty'] } }
	},
	create: {
		fields: ['customer', 'note', 'due'],
		lines: { fields: ['item', 'qty', 'price'] },
		transform: function* (rows, ctx) {
			const known = yield* ctx.query({
				customers: {
					where: { id: { in: rows.map((r) => r.after.customer) } },
					fields: ['tier']
				}
			});
			const at = rows.findIndex((r) => !known.customers.rows.some((c) => c.id === r.after.customer));
			if (at >= 0) return yield* ctx.refuse('errors.refused', { field: 'customer', row: at });
			return rows.map(({ set }) => ({ ...set, placed_at: ctx.now }));
		},
		effect: function* (changes, ctx) {
			if (ctx.event.kind !== 'write') return;
			const buyers = yield* ctx.query({ customers: {
				where: { id: { in: changes.map(({ after }) => after.customer) } }, fields: ['name']
			} });
			for (const { after } of changes) yield* ctx.notify({
				title: `New order ${after.number}`,
				description: buyers.customers.rows.find((c) => c.id === after.customer)?.name ?? '',
				to: [{ team: finance }, 'requester'], via: [whatsapp_account],
				attachments: [{ document: { html: `<h1>${after.number}</h1>` }, to: 'pdf', name: 'order.pdf' }],
				link: { model: 'orders', id: after.id }
			});
			if (changes[0]?.after.number !== undefined && ctx.actor.kind === 'member')
				yield* ctx.schedule('nightly', {});
		}
	},
	update: {
		fields: ['status', 'note', 'due', 'placed_at'],
		lines: { fields: ['item', 'qty', 'price'] },
		transform: function* (changes, ctx) {
			return changes.map(({ before, set }) =>
				set.status === 'submitted' && before.status !== 'submitted'
					? { ...set, placed_at: ctx.now }
					: set
			);
		},
		effect: function* (changes, ctx) {
			const moved = changes.filter(({ before, after }) => before.status !== after.status);
			if (moved.length > 0) yield* ctx.act({
				'orders.update': moved.map(({ after }) => ({ target: after, set: { note: 'moved' } }))
			});
		}
	},
	delete: {
		effect: function* (changes, ctx) {
			yield* ctx.notify(changes.map(({ before }) => ({
				title: `Order ${before.number} removed`, to: [{ team: finance }]
			})));
		}
	},
	indexes: {
		by_customer: { on: ['customer'] },
		by_due: { on: ['due'] },
		find: { text: ['note'] },
		by_colour: {
			description: 'Orders of a similar colour',
			dim: 3,
			metric: 'l2',
			vector: 'colour',
			input: { lab: { kind: 'vector', dim: 3, metric: 'l2' } },
			candidates: 4,
			probe: (q) => ({ vector: q.lab, where: { status: { eq: 'ordered' } } }),
			rerank: (q, row) => (Array.isArray(row.colour) ? row.colour.length - q.lab.length : undefined)
		}
	}
});

// one way out: an ordered order is submitted to the ledger
export const orders_ledger = sync('orders', 'ledger', {
	with: 'kingdee',
	policies: ['sales_rep'],
	write: function* (changes, ctx) {
		const acks = [];
		for (const { op, row, $id } of changes) {
			if (op === 'delete') {
				acks.push(null);
				continue;
			}
			yield* ctx.request({
				op: 'call',
				procedure: { schema: 'dbo', name: 'submit' },
				arguments: { reference: row.number }
			});
			acks.push({ id: row.id, $id: $id ?? row.number });
		}
		return acks;
	}
});

// a sheet: import by customer name, export the open orders
export const orders_sheet = sync('orders', 'sheet', {
	with: 'file',
	parser: [
		'xlsx',
		'csv',
		{
			type: 'application/vnd.ms-excel',
			extensions: ['.xls'],
			parse: function* (file, ctx) {
				const text = new TextDecoder('utf-8', { fatal: true }).decode(
					yield* ctx.files.get(file)
				);
				return text.split('\n').map((line, i) => ({ customer: line, note: null, $at: i + 1 }));
			}
		}
	],
	schema: {
		customer: { kind: 'text' },
		note: { kind: 'text', optional: true }
	},
	context: { since: { kind: 'date' } },
	read: function* ({ records, context }, ctx) {
		const known = yield* ctx.query({
			customers: {
				where: { name: { in: records.map((r) => r.customer) } },
				fields: ['name']
			}
		});
		const id_of = (name: string) => known.customers.rows.find((c) => c.name === name)?.id;
		return {
			rows: records.flatMap((r) => {
				const customer = id_of(r.customer);
				return customer === undefined
					? []
					: [{ customer, note: r.note ?? null, due: context.since }];
			}),
			scope: { by: ['customer'], range: 'due' },
			findings: records.flatMap((r): Finding[] =>
				id_of(r.customer) === undefined
					? [{ at: r.$at, field: 'customer', message: 'Unknown customer', severity: 'refuse' }]
					: []
			)
		};
	},
	write: function* ({ context }, ctx) {
		const open = yield* ctx.query({
			orders: {
				where: { due: { gte: context.since } },
				fields: ['customer', 'note']
			}
		});
		return open.orders.rows.map((o) => ({ customer: String(o.customer), note: o.note }));
	}
});

export const order_lines = model('order_lines', {
	description: 'Lines of an order',
	record_label: 'record.item',
	fields: {
		order: { kind: 'ref', to: 'orders', inverse: 'lines', owned: true },
		item: { kind: 'text' },
		qty: { kind: 'decimal', scale: 3 },
		price: { kind: 'money' },
		amount: {
			kind: 'money',
			computed: 'round(price * qty, 2)'
		}
	},

	outputs: { default: { fields: 'all' } }
});

export const notices = model('notices', {
	description: 'Supplier notices mirrored from the inbox',
	record_label: 'record.subject',
	constraints: { one_message: { unique: ['inbox', 'message_id'], import_key: true } },
	fields: {
		inbox: { kind: 'ref', to: 'sys_integration', where: { integration: { eq: 'support_mail' } } },
		message_id: { kind: 'text' },
		subject: { kind: 'text' },
		received_at: { kind: 'instant' }
	},

	outputs: { default: { fields: 'all' } },
	indexes: {
		find: { text: ['subject'] },
		semantic: { semantic: { fields: ['subject'], model: 'text_small', dim: 1536 } }
	}
});

// one way in: the mailbox's messages are its deliveries
export const notices_mail = sync('notices', 'mail', {
	with: 'support_mail',
	policies: ['sales_rep'],
	read: function* ({ deliveries }) {
		return {
			rows: deliveries.flatMap((d): readonly SyncRow<'notices'>[] =>
				d.kind !== 'message'
					? []
					: d.message.deleted
						? [{ $id: d.message.id, $deleted: true }]
						: [
								{
									$id: d.message.id,
									$version: d.message.version,
									message_id: d.message.id,
									subject: d.message.subject || '(no subject)',
									received_at: d.message.sent_at
								}
							]
			)
		};
	}
});

export const notice_notes = model('notice_notes', {
	description: 'What we add about a notice',
	record_label: 'record.notice',
	fields: {
		notice: { kind: 'ref', to: 'notices', inverse: 'notes', owned: true },
		integration: { kind: 'ref', to: 'sys_integration', optional: true },
		note: { kind: 'text' }
	},
	constraints: { one_notice: { unique: ['notice'], import_key: true } },
	outputs: { default: { fields: 'all' } },
	create: { fields: ['notice', 'note'] },
	update: { fields: ['note'] }
});

export const sites = model('sites', {
	description: 'Customer sites',
	record_label: 'record.name',
	fields: {
		name: { kind: 'text', max: 120 },
		customer: {
			kind: 'ref',
			to: 'customers',
			optional: true,
			on_delete: 'set_null',
			inverse: 'sites',
			where: { tier: { eq: 'gold' } }
		},
		zone: { kind: 'text', format: 'zone' },
		notes: { kind: 'text', format: 'markdown', optional: true },
		location: { kind: 'point', optional: true },
		open: { kind: 'period', of: 'date' },
		opens_at: { kind: 'time', optional: true },
		slot: { kind: 'int', default: 1800 },
		photos: { kind: 'file', accept: ['image/*'], max: '5MiB', many: true, optional: true },
		checklist: {
			kind: 'json',
			shape: {
				kind: 'object',
				fields: { item: { kind: 'text' }, done: { kind: 'bool' } },
				many: true
			}
		},
		rating: { kind: 'custom', of: 'rating', optional: true },
		budget: { kind: 'money', currency: 'EUR', optional: true }
	},
	constraints: {
		no_overlapping_sites: { no_overlap: 'open', per: ['name'] },
		zoned: { locked: { zone: { is_null: false } } }
	},
	outputs: {
		default: { fields: ['name', 'location', 'customer', 'open', 'rating', 'checklist'] },
		summary: { fields: ['name', 'open'] }
	},
	update: { fields: ['name', 'location'] }
});

export const products = model('products', {
	description: 'Products from the ledger',
	record_label: 'record.name',
	constraints: { one_external: { unique: ['source', 'external_code'], import_key: true } },
	fields: {
		source: { kind: 'ref', to: 'sys_integration', where: { integration: { eq: 'kingdee' } } },
		external_code: { kind: 'text' },
		name: { kind: 'text' },
		active: { kind: 'bool', default: true },
		price: { kind: 'decimal', scale: 2, optional: true },
		commission_factor: { kind: 'decimal', scale: 4, optional: true }
	},
	outputs: { default: { fields: 'all' } },
	update: { fields: ['commission_factor'] }
});

// one way in from the ledger database, every 15 minutes by default
export const products_ledger = sync('products', 'ledger', {
	with: 'kingdee',
	policies: ['sales_rep'],
	read: function* (_, ctx) {
		const { rows } = yield* ctx.request({
			op: 'read',
			table: { schema: 'dbo', name: 'products' },
			columns: ['code', 'name']
		});
		return {
			rows: rows.map((r) => ({
				$id: String(r['code']),
				external_code: String(r['code']),
				name: String(r['name'])
			})),
			snapshot: 'end',
			more: false
		};
	}
});

export const entries = model('entries', {
	description: "Calendar entries mirrored from members' calendars",
	record_label: 'record.subject',
	constraints: { one_event: { unique: ['account', 'calendar_id', 'external_id'], import_key: true } },
	fields: {
		account: { kind: 'ref', to: 'sys_integration', where: { integration: { eq: 'calendar' } } },
		calendar_id: { kind: 'text' },
		external_id: { kind: 'text' },
		subject: { kind: 'text' },
		event_status: { kind: 'enum', values: ['confirmed', 'tentative', 'cancelled'] },
		filed: { kind: 'bool', default: false }
	},
	outputs: { default: { fields: 'all' } },
	update: { fields: ['filed'] }
});

// the calendar driver pushes events; one cursor per chosen calendar
export const entries_calendar = sync('entries', 'calendar', {
	with: 'calendar',
	policies: ['sales_rep'],
	partitions: 'calendars',
	read: function* ({ items, partition }) {
		return {
			rows: items.map((e) => ({
				$id: e.id,
				calendar_id: partition ?? '',
				external_id: e.id,
				subject: e.summary ?? '(untitled)',
				event_status: e.status
			}))
		};
	}
});

export const rating = custom_field({
	description: 'A score with an optional note',
	shape: {
		kind: 'object',
		fields: { score: { kind: 'int', min: 1, max: 5 }, note: { kind: 'text', optional: true } }
	},
	validate: (v) => (v.score === 5 && v.note === undefined ? 'A top score needs a note.' : undefined)
});

/**
 * The smallest literal a corpus case re-declares a model's bodies on: its data is checked against itself, its bodies are
 * typed by the name it is declared under.
 */
export const base = {
	description: 'x',
	record_label: 'record.note',
	fields: { note: { kind: 'text', optional: true } },
	outputs: { default: { fields: 'all' } }
} as const;
