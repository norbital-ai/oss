// A small workspace for the query engine's tests: accounts ← orders ← lines, an arc on notes, and a narrower `brief`
// read query of accounts and orders (no `secret`, no `total`).
import type { Authority, Bindings, ModelAuthority } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { search_functions } from '@norbital-ai/store';
import type { Pred } from '@norbital-ai/store';

const sys = { description: 'x' };
export const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'Asia/Kuala_Lumpur', locale: 'en' },
	models: {
		accounts: {
			...sys,
			record_label: 'record.name',
			fields: {
				name: { kind: 'text' },
				region: { kind: 'text', optional: true },
				secret: { kind: 'text', optional: true }
			},
			computed: { shout: { kind: 'text', expr: { upper: { field: 'name' } } } },
			search: { text: ['name'] }
		},
		orders: {
			...sys,
			record_label: 'record.status',

			fields: {
				status: { kind: 'enum', values: ['open', 'closed', 'held'] },
				total: { kind: 'decimal', scale: 2 },
				qty: { kind: 'int' },
				email: { kind: 'text', format: 'email', optional: true },
				placed: { kind: 'date' },
				at: { kind: 'instant' },
				tags: { kind: 'text', many: true },
				note: { kind: 'text', optional: true },
				span: { kind: 'period', of: 'date', optional: true },
				doc: { kind: 'json', optional: true },
				color: { kind: 'vector', dim: 3, metric: 'l2', optional: true },
				spot: { kind: 'point', optional: true }
			},
			search: {
				text: [],
				indexes: {
					hue: {
						description: 'Nearest colour',
						dim: 3,
						metric: 'l2',
						field: 'color',
						input: {},
						candidates: 3,
						rerank: true
					}
				}
			}
		},
		lines: {
			...sys,
			fields: {
				sku: { kind: 'text' },
				amount: { kind: 'decimal', scale: 2 },
				slot: { kind: 'period', of: 'instant', optional: true }
			}
		},
		notes: { ...sys, record_label: 'record.body', fields: { body: { kind: 'text' } } }
	},
	relationships: {
		'orders.account': { to: 'accounts', inverse: 'orders' },
		'lines.order': { to: 'orders', inverse: 'lines', owned: true },
		'notes.about': { to: ['accounts', 'orders'], inverse: 'notes' }
	},
	exposures: {
		accounts: {
			queries: {
				default: {
					accounts: { fields: 'all' },
					'accounts.orders': { fields: 'all' },
					'accounts.orders.lines': { fields: 'all' }
				},
				brief: { accounts: { fields: ['name', 'region'] } }
			}
		},
		orders: {
			queries: {
				default: {
					orders: { fields: 'all' },
					'orders.account': { fields: 'all' },
					'orders.lines': { fields: 'all' }
				},
				brief: {
					orders: { fields: ['status', 'qty', 'placed', 'account'] },
					'orders.account': { fields: ['name', 'region'] }
				}
			}
		},
		lines: { queries: { default: { lines: { fields: 'all' }, 'lines.order': { fields: 'all' } } } },
		notes: { queries: { default: { notes: { fields: ['body', 'about'] } } } }
	},
	integrations: {},
	policies: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};

/** The DDL the schema area emits for this manifest, reduced to what reads touch. */
export const DDL = `
create extension if not exists vector;
${search_functions()
	.map((f) => `${f.sql};`)
	.join('\n')}
create table accounts (id uuid primary key, revision int not null default 1, created_at timestamptz not null default now(),
	created_by text, updated_at timestamptz not null default now(), updated_by text,
	name text not null, region text, secret text, shout text generated always as (upper(name)) stored,
	fus_record_label text generated always as (name) stored,
	fus_search tsvector generated always as (fus_search_document(coalesce(name::text, ''))) stored);
create table orders (id uuid primary key, revision int not null default 1, created_at timestamptz not null default now(),
	created_by text, updated_at timestamptz not null default now(), updated_by text,
	account uuid not null references accounts, status text not null, total numeric not null, qty int not null, email text, placed date not null,
	at timestamptz not null, tags text[] not null default '{}', note text, span daterange, doc jsonb, color vector(3), spot point,
	fus_record_label text generated always as (status) stored);
create table lines (id uuid primary key, revision int not null default 1, created_at timestamptz not null default now(),
	created_by text, updated_at timestamptz not null default now(), updated_by text,
	"order" uuid not null references orders, sku text not null, amount numeric not null, slot tstzrange);
create table notes (id uuid primary key, revision int not null default 1, created_at timestamptz not null default now(),
	created_by text, updated_at timestamptz not null default now(), updated_by text,
	about__accounts uuid references accounts, about__orders uuid references orders, body text not null,
	fus_record_label text generated always as (body) stored);
`;

export const bindings: Bindings = {
	now: '2026-09-25T04:00:00.000Z',
	today: '2026-09-25',
	tz: 'Asia/Kuala_Lumpur'
};

const eq = (field: string, value: string): Pred => ({
	t: 'cmp',
	field,
	op: 'eq',
	arg: { _tag: 'Lit', value }
});
const TRUE: Pred = { t: 'const', value: true };
/** Read-only access points of policy `rep`: per query, one arm per read path (its `where`). */
const arm = (
	read: { readonly [path: string]: Pred },
	query = 'default',
	policy = 'rep'
): ModelAuthority => ({
	read: {
		[query]: Object.fromEntries(
			Object.entries(read).map(([path, where]) => [path, [{ policy, where }]])
		)
	},
	create: [],
	update: [],
	delete: [],
	erase: [],
	moves: {}
});
const north = eq('region', 'north');
/**
 * A rep: reads the `default` query of the northern accounts and their orders. Each root's own arms scope its layers:
 * `orders.account` repeats the northern scope.
 */
export const rep: Authority = {
	key: 'rep',
	admin: false,
	policies: ['rep'],
	actor: {
		kind: 'member',
		id: 'u1',
		email: 'A@X.io',
		phone: null,
		external: false,
		teams: ['t1'],
		team_path: ['t1'],
		admin: false,
		party: null
	},
	models: {
		accounts: arm({ accounts: north, 'accounts.orders': TRUE, 'accounts.orders.lines': TRUE }),
		orders: arm({
			orders: { t: 'one', rel: 'account', target: 'accounts', pred: north },
			'orders.account': north,
			'orders.lines': TRUE
		}),
		lines: arm({ lines: TRUE, 'lines.order': TRUE }),
		notes: arm({ notes: TRUE })
	},
	automations: [],
	capabilities: { apps: [], syncs: [], tools: [], personal_connections: [] },
	limits: [],
	teamTree: ['t1', 't2']
};
/** A clerk: reads only the `brief` query of the northern accounts and their orders, never `default`. */
export const clerk: Authority = {
	...rep,
	key: 'clerk',
	policies: ['clerk'],
	models: {
		accounts: arm({ accounts: north }, 'brief', 'clerk'),
		orders: arm(
			{
				orders: { t: 'one', rel: 'account', target: 'accounts', pred: north },
				'orders.account': north
			},
			'brief',
			'clerk'
		)
	}
};
