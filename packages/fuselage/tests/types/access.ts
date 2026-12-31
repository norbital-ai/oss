import { id_of } from '../../src/decl/id.ts';
import { Schema } from 'effect';
// Type corpus for access. Each `@ts-expect-error` line is a planted mistake; a
// clean tsc proves every valid literal compiles and every mistake is refused at its literal.
import { policy, workspace } from '../../src/index.ts';
import type { Actor } from '../../src/index.ts';
import './registry.ts';
import type { CreateVerdict, UpdateVerdict } from '../../src/decl/ctx.ts';
import type { Edge, Grant } from '../../src/decl/access/policy.ts';
import type { LayerColumn } from '../../src/decl/names.ts';
import type { LimitKey } from '../../src/decl/runtime/app.ts';
import type { Id } from '../../src/decl/values.ts';

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const is = <T extends true>(..._proof: T extends true ? [] : never): void => {};

is<Eq<Edge<'orders', 'status'>, 'draft->submitted' | 'submitted->ordered' | 'submitted->draft'>>();
// a write grant's root columns are the model's declared root columns; a layer is its own path, never a column
is<Eq<LayerColumn<'orders', 'create', 'orders'>, 'customer' | 'note' | 'due'>>();
is<Eq<LayerColumn<'orders', 'update', 'orders'>, 'status' | 'note' | 'due' | 'placed_at'>>();
is<Eq<LayerColumn<'orders', 'create', 'orders.lines'>, 'item' | 'qty' | 'price'>>();
// no declared queries: no `'<model>.<query>'` limit keys
is<Eq<Extract<LimitKey, `orders.${string}`>, never>>();
is<Eq<'queries' extends keyof Grant<'notices'> ? 1 : 0, 1>>();

// a team is held as an id read from a row
declare const sales: Id<'sys_team'>;
declare const finance: Id<'sys_team'>;
// @ts-expect-error a string literal is no team id
export const literal_team: Id<'sys_team'> = 'sales';

// ── valid: today's template behaviour as literals ──
const ownOrders = { owner: { eq: { var: 'actor.id' } } } as const;
export const salesRep = policy({
	audience: 'member',
	description: 'Sell to our customers',
	grants: {
		orders: {
			queries: { default: { history: true, where: ownOrders } },
			create: {
				fields: ['customer', 'note'],
				lines: { fields: ['item', 'qty'] },
				// one read over the batch, never a relation-hop `where`; steps in order, `if` adds one only when it
				// holds, finance may decide in any step's place
				verdict: function* (rows, ctx) {
					const customers = yield* ctx.query.customers({
						name: 'default',
						where: { id: { in: rows.map((r) => r.after.customer) } }
					});
					if (customers.rows.some((c) => c.tier !== 'gold'))
						return yield* ctx.refuse('errors.refused', { field: 'customer' });
					return ctx.approve({
						steps: [
							{ name: 'Sales review', teams: [sales] },
							...(rows.some((row) => row.after.note != null)
								? [{ name: 'Finance sign-off', teams: [finance] as const }]
								: [])
						],
						superseded_by: [finance]
					});
				}
			},
			update: {
				fields: ['status', 'note'],
				moves: { status: ['draft->submitted', 'submitted->draft'] },
				// a pre-image check; the owner's team reviews a status change
				verdict: function* (changes, ctx) {
					if (changes.some((c) => c.before.status === 'ordered'))
						return yield* ctx.refuse('errors.refused', { field: 'status' });
					if (changes.every((c) => c.set.status === undefined)) return ctx.allow();
					const owner = changes[0]?.before.owner ?? null;
					const step = { name: 'Finance', teams: [finance] } as const;
					return ctx.approve({
						steps: owner === null ? [step] : [{ name: 'Owner team', teams: [sales] }, step]
					});
				}
			},
			delete: {
				verdict: function* (rows, ctx) {
					if (rows.some((r) => r.before.status !== 'draft'))
						return yield* ctx.refuse('errors.refused', { row: 0 });
					return ctx.actor.kind === 'member' && ctx.actor.teams.includes(finance)
						? ctx.allow()
						: ctx.approve({ steps: [{ name: 'Finance', teams: [finance] }] });
				}
			}
		},
		// a narrow named query: the shape is the model's, the grant only filters rows
		customers: {
			queries: { directory: { where: { orders: { some: ownOrders } } } },
			update: {}
		},
		notices: { queries: { default: {} } },
		sites: {
			queries: { summary: { where: { customer: { eq: { var: 'actor.party' } } } } }
		},
		sys_user: { queries: { directory: { where: { team: { in: { var: 'actor.team_tree' } } } } } }
	},
	tools: ['browser']
});
// Date membership is checked on the workspace clock, only for declared read scopes.
policy({
	audience: 'member',
	description: 'Open sites',
	grants: {
		sites: { queries: { summary: { where: { open: { contains: { var: 'today' } } } } } },
		customers: { read: { where: { sites: { some: { open: { contains: { var: 'today' } } } } } } }
	}
});
// @ts-expect-error Write predicates still require materialized date bounds.
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { sites: { update: { where: { open: { contains: { var: 'today' } } } } } } });
// A visitor policy: the shape is ordinary; what a public policy may hold is the build's `access/visitor-grant`.
export const applicant = policy({
	audience: 'visitor',
	description: 'Anyone may apply',
	grants: {
		customers: { queries: { directory: { where: { tier: { eq: 'gold' } } } } },
		orders: { create: { fields: ['customer'] } }
	}
});
// A system policy forbids person actor.* vars in where scopes
policy({
	audience: 'system',
	description: 'System worker',
	grants: {
		// @ts-expect-error system policies cannot scope by person actor.id
		orders: { queries: { default: { where: { owner: { eq: { var: 'actor.id' } } } } } }
	}
});
// Same-audience extends check
policy({
	audience: 'member',
	extends: ['sales_rep'],
	description: 'Senior sales',
	grants: {}
});
policy({
	audience: 'member',
	// @ts-expect-error cannot extend a policy from a different audience
	extends: ['portal_visitor'],
	description: 'Bad extends',
	grants: {}
});
// A system policy may extend member policies, and no other audience
policy({
	audience: 'system',
	extends: ['sales_rep'],
	description: 'Files for the sales team',
	grants: {}
});
policy({
	audience: 'system',
	// @ts-expect-error a system policy extends system or member policies only
	extends: ['portal_visitor'],
	description: 'Bad system extends',
	grants: {}
});
// Rate limits per policy are the workspace's.
workspace({
	tz: 'Asia/Singapore',
	locale: 'en-SG',
	limits: {
		sales_rep: {
			act: '600/min',
			agent: { rate: '100/h', per: 'actor' },
			read: [
				{ rate: '3000/min', per: 'actor' },
				{ rate: '600/min', per: 'ip' }
			],
			convert: '10/min',
			'envoys.receive': [
				{ rate: '8/min', per: 'sender' },
				{ rate: '300/min', per: 'subject' }
			]
		},
		auditor: { register: { rate: '10/h', per: 'ip' } }
	}
});
// A kiosk-style pre-image scope (once `previous` + `where`) is the update check over `before` and `set`; `moves: 'all'`.
export const clerk = policy({
	audience: 'kiosk',
	description: 'Place orders',
	grants: {
		orders: {
			update: {
				moves: 'all',
				verdict: function* (changes, ctx) {
					return changes.every((c) => c.before.placed_at === null && c.set.placed_at != null)
						? ctx.allow()
						: yield* ctx.refuse('errors.refused', { field: 'placed_at' });
				}
			}
		}
	}
});
// the check callbacks are part of the literal policy() returns, typed from the model's declaration
export const createCheck: CreateVerdict<'orders'> = salesRep.grants.orders.create.verdict;
export const updateCheck: UpdateVerdict<'orders'> = salesRep.grants.orders.update.verdict;

// ── grants ──
// @ts-expect-error A1 an unknown model
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { oders: { queries: { default: {} } } } });
// @ts-expect-error A2 a read grant never names fields: the query's shape is the model's
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { sites: { queries: { default: { sites: { fields: ['name'] } } } } } });
// @ts-expect-error A2b nor does a named query's grant
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { sites: { queries: { summary: { sites: { fields: ['name'] } } } } } });
// @ts-expect-error A2c a query the model does not declare
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { sites: { queries: { full: {} } } } });
// The default query uses the same grant form as named queries.
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { sites: { queries: { default: {} } } } });
// @ts-expect-error A2e a grant path outside its query (logistics has no orders.customer layer)
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { queries: { logistics: { customer: { where: { tier: { eq: 'gold' } } } } } } } });
// @ts-expect-error A2f a history-enabled query grants its model-defined shape
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { queries: { default: { history: true, where: { note: { is_null: true } }, fields: ['note'] } } } } });
// @ts-expect-error A2g an identity grant names no fields beside its read
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { sys_user: { queries: { default: {} }, fields: ['name'] } } });
// a named query's layer filter names that query's paths
policy({
	audience: 'member',
	description: 'x',
	grants: { orders: { queries: { logistics: { lines: { where: { qty: { gt: 0 } } } } } } }
});
// @ts-expect-error A3 a layer scope naming an unknown field
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { queries: { default: { where: { nope: { eq: 1 } } } } } } });
// @ts-expect-error A3b a bare `Where` is wrapped in the query's `where`
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { queries: { default: { owner: { eq: { var: 'actor.id' } } } } } } });
// @ts-expect-error A4 a create column outside the declared create columns
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { customers: { read: true }, orders: { create: { fields: ['status'] } } } });
// A6b declarative write `where` is typed against the model's fields
policy({
	audience: 'member',
	description: 'x',
	grants: { customers: { read: true }, orders: { create: { where: { note: { is_null: true } } } } }
});
// @ts-expect-error A6c write `where` naming an unknown field is rejected
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { customers: { read: true }, orders: { create: { where: { nope: { is_null: true } } } } } });
// @ts-expect-error A8 a write layer is a declared write path (orders.customer is a query layer only)
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { customers: { read: true }, orders: { create: { fields: ['customer'], customer: { fields: ['name'] } } } } });
// @ts-expect-error A9 a move along an undeclared edge
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { update: { moves: { status: ['draft->ordered'] } } } } });
// @ts-expect-error A10 moves on a field that is not a state
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { update: { moves: { note: ['a->b'] } } } } });
// @ts-expect-error A12 capabilities has been removed from policies
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: {}, capabilities: { automations: ['orders_ship'] } });
// @ts-expect-error A13 `erase` on a model that does not opt into it
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { queries: { default: {} }, erase: {} } } });
// a model that opts into erasure grants it as `{}`
policy({
	audience: 'member',
	description: 'x',
	grants: { customers: { queries: { default: {} }, erase: {} } }
});
// @ts-expect-error A13b an erase grant has no predicate, verdict or flow
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { customers: { queries: { default: {} }, erase: { where: { tier: { eq: 'gold' } } } } } });
// @ts-expect-error A14 a create grant on a model that declares no create
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { products: { queries: { default: {} }, create: {} } } });
// @ts-expect-error A15 a sync-owned model without a declared create takes no create grant
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { notices: { queries: { default: {} }, create: {} } } });
// @ts-expect-error A16 identity-field-write: sys_user grants read only
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { sys_user: { queries: { default: {} }, update: {} } } });
// @ts-expect-error A18 an unknown grant key
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { mutate: true } } });

// ── verdicts and approval flows of a write check ──
policy({
	audience: 'member',
	description: 'x',
	grants: {
		orders: {
			update: {
				// A named team decides when the condition holds.
				verdict: function* (changes, ctx) {
					return changes[0]?.before.status === 'draft'
						? ctx.approve({ steps: [{ name: 'Sales', teams: [sales] }] })
						: yield* ctx.refuse('errors.refused');
				}
			}
		}
	}
});
policy({
	audience: 'member',
	description: 'x',
	grants: {
		orders: {
			queries: {
				default: {
					// @ts-expect-error AP1 a verdict on a query grant
					verdict: function* (_: unknown, ctx: { allow(): unknown }) {
						return ctx.allow();
					}
				}
			}
		}
	}
});
// @ts-expect-error AP2 a step naming a team by a literal
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { update: { verdict: function* (_, ctx) { return ctx.approve({ steps: [{ name: 'x', teams: ['legal'] }] }); } } } } });
// @ts-expect-error AP3 a check returns a verdict, nothing else
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { update: { verdict: function* () { return true; } } } } });
// @ts-expect-error AP3b a plain object is no verdict
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { update: { verdict: function* () { return { kind: 'allow' }; } } } } });
// @ts-expect-error AP5 `set` names the declared update columns
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { update: { verdict: function* (changes, ctx) { return changes[0]?.set.nte === undefined ? ctx.allow() : yield* ctx.refuse('errors.refused'); } } } } });
// @ts-expect-error AP6 a superseder is a team id
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { update: { verdict: function* (_, ctx) { return ctx.approve({ steps: [{ name: 'x', teams: [sales] }], superseded_by: ['board'] }); } } } } });
// @ts-expect-error AP7 a flow needs at least one step
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { update: { verdict: function* (_, ctx) { return ctx.approve({ steps: [] }); } } } } });
// @ts-expect-error AP8 approval steps accept teams
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { update: { verdict: function* (_, ctx) { return ctx.approve({ steps: [{ name: 'x', users: ['bob'] }] }); } } } } });
// @ts-expect-error AP11 a row field the model lacks
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { customers: { read: true }, orders: { create: { verdict: function* (rows, ctx) { return rows[0]?.after.amount === null ? ctx.allow() : yield* ctx.refuse('errors.refused'); } } } } });
// @ts-expect-error AP12 a refusal names a row and a root column, never a write path
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { customers: { read: true }, orders: { create: { verdict: function* (_, ctx) { return yield* ctx.refuse('errors.refused', { path: 'orders.lines' }); } } } } });
// @ts-expect-error AP12b a refusal message is a catalogue key, never free text
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { customers: { read: true }, orders: { create: { verdict: function* (_, ctx) { return yield* ctx.refuse('Only drafts.'); } } } } });
// @ts-expect-error AP12c a grant is an object: `{}` grants every row or column
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { queries: { default: true }, update: true } } });
// @ts-expect-error AP13 a check's ctx holds no `act`
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { delete: { verdict: function* (_, ctx) { yield* ctx.delete.orders([]); return ctx.allow(); } } } } });

// ── the policy, tools and limits ──
// @ts-expect-error A29 a policy without a description
// prettier-ignore
policy({ audience: 'member', grants: {} });
// @ts-expect-error A30 an unknown top-level key
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: {}, elevate: true });
// @ts-expect-error A31 tools are forbidden on visitor policies
// prettier-ignore
policy({ audience: 'visitor', description: 'x', grants: {}, tools: ['browser'] });
// @ts-expect-error A32 an unknown host tool
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: {}, tools: ['teleport'] });
// @ts-expect-error A33 creating orders without reading required ref `customers` fails create-ref check
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { orders: { create: { fields: ['customer'] } } } });
// @ts-expect-error A35 an unknown limit key
// prettier-ignore
workspace({ tz: 'UTC', locale: 'en', limits: { sales_rep: { unknown_limit: '600/min' } } });
// @ts-expect-error A37 a rate outside the grammar
// prettier-ignore
workspace({ tz: 'UTC', locale: 'en', limits: { sales_rep: { act: '600/week' } } });
// @ts-expect-error A38 `per: 'sender'` on a non-envoy key
// prettier-ignore
workspace({ tz: 'UTC', locale: 'en', limits: { sales_rep: { act: { rate: '1/s', per: 'sender' } } } });
// @ts-expect-error A39 `per: 'ip'` on an envoy key
// prettier-ignore
workspace({ tz: 'UTC', locale: 'en', limits: { sales_rep: { 'envoys.receive': { rate: '1/s', per: 'ip' } } } });

// ── Actor ──
const user_id = Schema.decodeUnknownSync(id_of('sys_user'))('0199a000-0000-7000-8000-0000000000a1');
const run_id = Schema.decodeUnknownSync(id_of('sys_run'))('0199a000-0000-7000-8000-0000000000b1');
const instance_id = Schema.decodeUnknownSync(id_of('sys_integration'))(
	'0199a000-0000-7000-8000-0000000000c1'
);
const member: Actor = {
	kind: 'member',
	id: user_id,
	email: null,
	phone: null,
	external: false,
	teams: [],
	team_path: ['sales'],
	admin: false,
	party: null
};
const envoy: Actor = {
	kind: 'envoy',
	envoy: Schema.decodeUnknownSync(id_of('sys_envoy'))('0199a000-0000-7000-8000-0000000000e1'),
	instance: instance_id,
	sender: '+6590000000',
	member: null
};
const run: Actor = {
	kind: 'system',
	run: run_id,
	by: { platform: 'fuselage.index' }
};
// a sync's own writes run as the sync for one instance (never sent back through it)
const synced: Actor = {
	kind: 'system',
	run: run_id,
	by: { sync: 'products.sync.ledger', instance: instance_id }
};
// an automation run: the system identity; who started it is the run's trigger, never its actor
const automationRun: Actor = {
	kind: 'system',
	run: run_id,
	by: { automation: 'orders_submit' }
};
// @ts-expect-error A40a a run's actor carries no requestor
// prettier-ignore
const startedRun: Actor = { kind: 'system', run: run_id, by: { automation: 'orders_submit' }, requestor: member };
void startedRun;
void member;
void envoy;
void run;
void synced;
void automationRun;
// @ts-expect-error A41 a non-string team display path
// prettier-ignore
const a1: Actor = { kind: 'member', id: user_id, email: null, phone: null, external: false, teams: [], team_path: [42], admin: false, party: null };
// @ts-expect-error A42 an undeclared envoy
// prettier-ignore
const a2: Actor = { kind: 'envoy', envoy: 'dsk', instance: instance_id, sender: 'x', member: null };
// @ts-expect-error A43 a visitor of an unknown app
// prettier-ignore
const a3: Actor = { kind: 'visitor', app: 'careers', visitor: 'v' };
void a1;
void a2;
void a3;
