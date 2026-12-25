// A workspace whose layers answer less of a joined record than its own read does.
import type { EngineManifest } from '../../src/engine/manifest.ts';

export const shop = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en', agent: { triage: false } },
	models: {
		orders: {
			description: 'An order',
			record_label: 'record.title',
			fields: { title: { kind: 'text' }, net: { kind: 'number' }, due_on: { kind: 'date', optional: true } }
		},
		lines: {
			description: 'A line of an order',
			record_label: 'record.quantity',
			fields: { quantity: { kind: 'number' } }
		},
		products: {
			description: 'A product',
			record_label: 'record.name',
			fields: { code: { kind: 'text' }, name: { kind: 'text' }, spec: { kind: 'text' } }
		},
		makers: {
			description: 'Who makes a product',
			record_label: 'record.name',
			fields: { name: { kind: 'text' }, country: { kind: 'text' } }
		},
		depots: {
			description: 'Where an order leaves from',
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		}
	},
	relationships: {
		'lines.order': { to: 'orders', on_delete: 'restrict', inverse: 'lines' },
		'lines.product': { to: 'products', on_delete: 'restrict' },
		'products.maker': { to: 'makers', on_delete: 'restrict' },
		'orders.depot': { to: 'depots', on_delete: 'restrict', optional: true }
	},
	exposures: {
		orders: {
			outputs: {
				default: {
					orders: { fields: 'all' },
					'orders.lines': { fields: ['product', 'quantity'] },
					'orders.lines.product': { fields: ['code'] }
				},
				brief: { orders: { fields: ['title'] } }
			},
			create: { columns: { orders: ['title', 'net', 'due_on', 'depot'] } }
		},
		lines: {
			outputs: { default: { lines: { fields: 'all' } } },
			create: { columns: { lines: ['order', 'product', 'quantity'] } }
		},
		products: {
			outputs: {
				default: { products: { fields: 'all' }, 'products.maker': { fields: ['name'] } }
			},
			create: { columns: { products: ['code', 'name', 'spec', 'maker'] } }
		},
		makers: {
			outputs: { default: { makers: { fields: 'all' } } },
			create: { columns: { makers: ['name', 'country'] } }
		},
		depots: {
			outputs: { default: { depots: { fields: 'all' } } },
			create: { columns: { depots: ['name'] } }
		}
	},
	policies: {
		clerk: {
			description: 'Reads orders and the products of one maker code',
			grants: {
				orders: { outputs: { default: {} } },
				products: { outputs: { default: { scopes: { products: { code: { eq: 'P-1' } } } } } }
			}
		}
	},
	agent: { internal: 'Staff brief.', external: 'Customer brief.', skills: {} },
	integrations: {},
	automations: {},
	apps: {},
	custom_fields: {}
} satisfies EngineManifest;

// An order with a state its moves stamp, and a note about an order or a product that may hold a paper.
export const desk = {
	...shop,
	models: {
		...shop.models,
		orders: {
			...shop.models.orders,
			fields: {
				...shop.models.orders.fields,
				slot: { kind: 'period', of: 'instant', optional: true },
				standing: { kind: 'state', initial: 'open', states: { open: { to: ['closed'] }, closed: { to: [], stamp: 'closed_at' } } },
				closed_at: { kind: 'instant', optional: true }
			}
		},
		notes: { description: 'A note', record_label: 'record.body', fields: { body: { kind: 'text' }, paper: { kind: 'file', accept: ['*/*'], max: '1MiB', optional: true } } }
	},
	relationships: { ...shop.relationships, 'notes.about': { to: ['orders', 'products'], on_delete: 'cascade' } },
	exposures: {
		...shop.exposures,
		orders: { ...shop.exposures.orders, update: { columns: { orders: ['title', 'net', 'due_on', 'depot', 'slot', 'standing'] } } },
		notes: { outputs: { default: { notes: { fields: 'all' } } }, create: { columns: { notes: ['body', 'about'] } } }
	}
} satisfies EngineManifest;
