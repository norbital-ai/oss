// Type corpus for reads: a model's declared queries are its only reads, the name fixes the row, `omit` takes away from
// it. Each `@ts-expect-error` line is a planted mistake.
import type { Id, Instant, QueryAnswer, QueryRow } from '../../src/index.ts';
import type { Decimal } from '@norbital-ai/store';
import type { Eff, WriteTarget } from '../../src/decl/ctx.ts';
import './registry.ts';
import type { CallerQuery, WorkspaceQuery, Writer } from '../../src/decl/ctx.ts';

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const is = <T extends true>(..._proof: T extends true ? [] : never): void => {};

declare const ctx: CallerQuery & Writer;
declare const then: Instant;
type Success<X> = X extends Eff<infer A, infer _E> ? A : never;
type State = '$sync' | '$approval' | '$label' | '$i18n';

// ── a row: the fields the query declares, each joined relation under its name, `id` and `revision` ──
type Order = QueryRow<'orders', 'logistics'>;
is<
	Eq<Exclude<keyof Order, State>, 'id' | 'revision' | 'number' | 'status' | 'customer' | 'lines'>
>();
is<Eq<Order['id'], Id<'orders'>>>();
is<Eq<Order['revision'], number>>();
// a link the query does not join is its id; one it joins is the row or null
is<Eq<Order['customer'], Id<'customers'>>>();
type Whole = QueryRow<'orders', 'default'>;
is<Eq<Extract<Whole['customer'], null>, null>>();
is<Eq<NonNullable<Whole['customer']>['id'], Id<'customers'>>>();
is<Eq<NonNullable<Whole['customer']>['tier'], 'basic' | 'gold'>>();
is<Eq<Exclude<keyof NonNullable<Whole['customer']>, State>, 'id' | 'revision' | 'name' | 'tier'>>();
is<Eq<Exclude<keyof Order['lines'][number], State>, 'id' | 'revision' | 'item' | 'qty'>>();
is<Eq<Order['lines'][number]['id'], Id<'order_lines'>>>();
is<Eq<Order['lines'][number]['qty'], Decimal>>();
// the system columns come with every field, or when the query names them
is<Eq<Whole['created_at'], Instant>>();
is<Eq<'created_at' extends keyof Order ? 1 : 0, 0>>();
// a request's own row names every row of its model it holds; no other model's row has the member
is<Eq<QueryRow<'approval_request'>['$records'], readonly string[]>>();
is<Eq<'$records' extends keyof Order ? 1 : 0, 0>>();

// ── `omit`: a field, a joined relation, or a field of one; the row has none of it ──
type Trimmed = QueryRow<'orders', 'default', 'note' | 'lines' | 'customer.tier'>;
is<Eq<'note' extends keyof Trimmed ? 1 : 0, 0>>();
is<Eq<'lines' extends keyof Trimmed ? 1 : 0, 0>>();
is<Eq<Exclude<keyof NonNullable<Trimmed['customer']>, State>, 'id' | 'revision' | 'name'>>();
const trimmed = ctx.query.orders({ name: 'default', omit: ['note', 'customer.tier'] });
is<Eq<'note' extends keyof Success<typeof trimmed>['rows'][number] ? 1 : 0, 0>>();
is<Eq<Success<typeof trimmed>['rows'][number]['lines'][number]['item'], string>>();
// a read that writes nothing does without the revision; the id always comes
const unwritten = ctx.query.orders({ name: 'default', omit: ['revision', 'customer.revision'] });
is<Eq<'revision' extends keyof Success<typeof unwritten>['rows'][number] ? 1 : 0, 0>>();
is<
	Eq<
		Exclude<keyof NonNullable<Success<typeof unwritten>['rows'][number]['customer']>, State>,
		'id' | 'name' | 'tier'
	>
>();
// @ts-expect-error a row always has its id
ctx.query.orders({ name: 'default', omit: ['id'] });

// ── a page counts every row it matches; totals answer in place of rows ──
const page = ctx.query.orders({ name: 'logistics', limit: 5 });
is<Eq<Success<typeof page>['total'], number>>();
is<Eq<Success<typeof page>['rows'][number]['number'], string>>();
type Grouped = QueryAnswer<
	'orders',
	{ readonly name: 'default'; readonly aggregate: { readonly by: 'status' } }
>;
is<Eq<Grouped['rows'][number]['count'], number>>();
type Buckets = QueryAnswer<
	'orders',
	{
		readonly name: 'default';
		readonly aggregate: {
			readonly by: readonly ['customer', 'created_by'];
			readonly sum: readonly ['total'];
			readonly min: readonly ['created_at'];
		};
	}
>['rows'][number];
is<
	Eq<
		Buckets['key'],
		{ readonly customer: Id<'customers'>; readonly created_by: Id<'sys_user'> | null }
	>
>();
is<Eq<NonNullable<Buckets['sum']>['total'], Decimal | null>>();
is<Eq<NonNullable<Buckets['min']>['created_at'], Instant | null>>();
type Ungrouped = QueryAnswer<
	'orders',
	{ readonly name: 'default'; readonly aggregate: { readonly sum: readonly ['total'] } }
>;
is<Eq<Ungrouped['count'], number | undefined>>();
is<Eq<'rows' extends keyof Ungrouped ? 1 : 0, 0>>();

declare const order: Id<'orders'>, row: Order;

// ── what a write leaves and a past instant answer the model's own fields, a link as its id ──
const left = ctx.query.orders({ name: 'default', as_of: 'write' }),
	past = ctx.query.orders({ name: 'default', where: { id: { eq: order } }, as_of: then }),
	agreed = ctx.query.orders({ name: 'default', as_of: 'approved' });
is<Eq<Success<typeof left>['rows'][number]['customer'], Id<'customers'>>>();
is<Eq<'lines' extends keyof Success<typeof past>['rows'][number] ? 1 : 0, 0>>();
// a row still being written has no number, roll-up or computed field yet; one from the past has
type Left = Success<typeof left>['rows'][number];
is<Eq<Extract<keyof Left, 'number' | 'total' | 'due_soon'>, never>>();
is<Eq<Success<typeof past>['rows'][number]['number'], string>>();
is<Eq<Left['status'], Order['status']>>();
is<Eq<NonNullable<Success<typeof agreed>['rows'][number]['customer']>['name'], string>>();

// Generic model projections retain the same concrete target brands and revision requirements.
is<Eq<WriteTarget<'orders'>['id'], Id<'orders'>>>();
is<Eq<WriteTarget<'orders'>['revision'], number>>();
is<Eq<WriteTarget<'sys_user'>['id'], Id<'sys_user'>>>();
is<Eq<WriteTarget<'sys_user'>['revision'], number | undefined>>();
is<Eq<WriteTarget<'orders'> extends WriteTarget<'customers'> ? true : false, false>>();

// ── a value written out: an id, a day or an instant is taken as text wherever a call takes one ──
const written = '019ef5bc-9b31-70a5-b2d8-600000000015';
export const written_out = [
	ctx.query.orders({
		name: 'default',
		where: {
			id: { eq: written },
			customer: { in: [written] },
			created_at: { gte: '2026-01-31T00:00:00Z' }
		}
	}),
	ctx.query.orders({
		name: 'default',
		where: { id: { eq: written } },
		as_of: '2026-01-31T00:00:00Z'
	}),
	ctx.history('orders', written),
	ctx.create.orders([{ id: written, customer: written, due: '2026-01-31' }]),
	ctx.update.orders([{ target: { id: written, revision: 3 }, set: { due: '2026-01-31' } }]),
	ctx.delete.orders([{ target: { id: written, revision: 3 } }]),
	// a team, a file or a user has any text for its id
	ctx.query.sys_team({ name: 'default', where: { id: { in: ['sales'] } } })
];
declare const customer: Id<'customers'>, text: string;
// @ts-expect-error a model's id is none of another's
ctx.history('orders', customer);
// @ts-expect-error nor in a `where`
ctx.query.orders({ name: 'default', where: { id: { eq: customer } } });
// @ts-expect-error nor as a write's target
ctx.delete.orders([{ target: { id: customer, revision: 3 } }]);
// @ts-expect-error nor a team's, though that is any text
ctx.query.sys_team({ name: 'default', where: { id: { eq: customer } } });
// @ts-expect-error text a program made is no id: `id_of` decodes it
ctx.query.orders({ name: 'default', where: { id: { eq: text } } });
// @ts-expect-error a word is no id
ctx.query.orders({ name: 'default', where: { id: { eq: 'PO-1' } } });

// ── valid calls ──
export const reads = [
	ctx.query.orders({
		name: 'default',
		where: { status: { eq: 'draft' } },
		order_by: 'due',
		limit: 100
	}),
	ctx.query.orders({
		name: 'default',
		where: { lines: { some: { qty: { gt: 0 } } }, customer: { is: { name: { eq: 'x' } } } }
	}),
	ctx.query.orders({
		name: 'logistics',
		where: { status: { eq: 'submitted' }, created_at: { gte: then } }
	}),
	ctx.query.orders({ name: 'default', order_by: [{ id: 'desc' }, { customer: { name: 'asc' } }] }),
	ctx.query.orders({ name: 'default', aggregate: { count: true } }),
	ctx.query.orders({ name: 'logistics', omit: ['lines'] }),
	ctx.query.customers({ name: 'default', as_of: 'approved' })
];

// ── refused ──
// @ts-expect-error a model that declares no queries
ctx.query.sys_session({ name: 'default' });
// @ts-expect-error every read names its query
ctx.query.orders({ limit: 5 });
// @ts-expect-error a query the model does not declare
ctx.query.orders({ name: 'full' });
// @ts-expect-error the name fixes the fields: a read lists none
ctx.query.orders({ name: 'default', fields: ['number'] });
// @ts-expect-error nor does it add a join
ctx.query.orders({ name: 'default', lines: {} });
// @ts-expect-error there is no request of several models: call each
ctx.query({ orders: { name: 'default' } });
// @ts-expect-error an unknown option
ctx.query.orders({ name: 'default', limt: 5 });
// @ts-expect-error a field the query does not have cannot be left out
ctx.query.orders({ name: 'logistics', omit: ['note'] });
// @ts-expect-error nor a field of a relation it does not join
ctx.query.orders({ name: 'logistics', omit: ['customer.name'] });
// @ts-expect-error totals are no rows: nothing to leave out
ctx.query.orders({ name: 'default', omit: ['note'], aggregate: { count: true } });
// @ts-expect-error `as_of` is an instant, 'act' or 'approved', no other text
ctx.query.orders({ name: 'default', as_of: 'acts' });
// @ts-expect-error a read is JSON: no function value
ctx.query.orders({ name: 'default', where: () => ({}) });
// @ts-expect-error a `where` cannot name a field outside the model
ctx.query.orders({ name: 'default', where: { secret: { eq: 1 } } });
// @ts-expect-error nor a field outside the query
ctx.query.orders({ name: 'logistics', where: { note: { is_null: true } } });
// @ts-expect-error a sum requires a numeric field
ctx.query.orders({ name: 'default', aggregate: { sum: ['note'] } });
// @ts-expect-error a link is an identity, no measure
ctx.query.orders({ name: 'default', aggregate: { avg: ['customer'] } });
// @ts-expect-error a measure of a field outside the query
ctx.query.orders({ name: 'logistics', aggregate: { sum: ['total'] } });
// @ts-expect-error a field the row does not have
void row.note;
// @ts-expect-error a field the read left out
void trimmed.note;

// ── a workspace read is typed as a caller's: its `where` crosses only the relations its query joins ──
declare const db: WorkspaceQuery;
db.query.order_lines({
	name: 'default',
	// @ts-expect-error order_lines joins no `order`
	where: { order: { is: { customer: { is: { name: { eq: 'x' } } } } } }
});
ctx.query.order_lines({
	name: 'default',
	// @ts-expect-error nor for a caller
	where: { order: { is: { customer: { is: { name: { eq: 'x' } } } } } }
});
// an automation's reader is a workspace reader too
const reader: WorkspaceQuery = ctx;
void reader;
