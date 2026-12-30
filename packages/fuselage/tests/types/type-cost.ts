// The strictness the type-cost work keeps: a cheaper Fuselage type
// must answer the same types and refuse the same mistakes. Each `@ts-expect-error` line is a planted mistake.
import type { Cursor, Id, PlainDate, QueryAnswer, Where, WorkspaceQuery } from '../../src/index.ts';
import type { Read, ReadBase } from '../../src/decl/ctx.ts';
import type { ReadableName } from '../../src/decl/names.ts';
import type { ModelWhere } from '../../src/decl/where.ts';
import type { Eff } from '../../src/decl/ctx.ts';
import './registry.ts';
import type { CallerQuery } from '../../src/decl/ctx.ts';

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const is = <T extends true>(value: T): T => value;
type Answer<X> = X extends Eff<infer A, unknown> ? A : never;

declare const caller: CallerQuery;
declare const db: WorkspaceQuery;
/** A template's reader over both native reads: one model's read, either answer. */
declare const both: <const R extends ReadBase<'orders'>>(
	read: Read<'orders', R>
) => Eff<QueryAnswer<'orders', R>>;
declare const customer: Id<'customers'>;
declare const after: Cursor;

// ── a read answers its query's rows; a joined link is the row, not its id ──
const layered = caller.query.orders({
	name: 'default',
	where: { status: { eq: 'draft' } },
	limit: 5,
	after
});
type LayeredOrder = Answer<typeof layered>['rows'][number];
is<Eq<LayeredOrder['number'], string>>(true);
is<Eq<LayeredOrder['due'], PlainDate | null>>(true);
is<Eq<NonNullable<LayeredOrder['customer']>['name'], string>>(true);
is<Eq<NonNullable<LayeredOrder['customer']>['id'], Id<'customers'>>>(true);
is<Eq<Answer<typeof layered>['next'], Cursor | null>>(true);
// @ts-expect-error K0 there is no `query(model, args)` form
caller.query('orders', { limit: 1 });

const stored = db.query.customers({ name: 'directory', where: { id: { eq: customer } } });
is<Eq<Answer<typeof stored>['rows'][number]['name'], string>>(true);

const joint = both({ name: 'logistics', where: { status: { eq: 'draft' } } });
is<Eq<'note' extends keyof Answer<typeof joint>['rows'][number] ? 1 : 0, 0>>(true);
// an option a condition adds is checked like any other
declare const maybe: boolean;
const optional = caller.query.orders({
	name: 'default',
	limit: 10,
	...(maybe ? {} : { where: { number: { eq: 'x' } } })
});
void [layered, stored, joint, optional];

// ── a predicate over a generic name (a template helper's `C extends ReadableName`) ──
declare const readWhere: <C extends ReadableName>(model: C, where: ModelWhere<C> & Where<C>) => C;
readWhere('orders', { status: { eq: 'draft' }, customer: { is: { tier: { eq: 'gold' } } } });
// @ts-expect-error W1 a field of another model
readWhere('orders', { name: { eq: 'x' } });
// @ts-expect-error W2 an operand of the wrong kind
readWhere('orders', { due: { eq: 5 } });
// @ts-expect-error W3 a related predicate is the target's
readWhere('orders', { customer: { is: { due: { eq: 'x' } } } });
// a predicate distributes over a union of names, and there is none over no name
is<Eq<Where<'orders' | 'customers'>, Where<'orders'> | Where<'customers'>>>(true);
is<Eq<ModelWhere<'orders' | 'customers'>, ModelWhere<'orders'> | ModelWhere<'customers'>>>(true);
is<Eq<Where<never>, never>>(true);

// ── the mistakes a read is refused for, through each reader ──
// @ts-expect-error K2 an unknown model
caller.query.nope({ name: 'default' });
// @ts-expect-error K4 an operand of the wrong kind
caller.query.orders({ name: 'default', where: { due: { eq: 5 } } });
// @ts-expect-error K6 there is no `all`: a list defaults to 10,000
caller.query.orders({ name: 'default', all: true });
// @ts-expect-error K7 an absent optional is absent, not `undefined` (exactOptionalPropertyTypes)
caller.query.orders({ name: 'default', limit: 1, after: undefined });
declare const answer: Answer<typeof stored>;
// @ts-expect-error K9 a row has only its query's fields
void answer.rows[0]?.email;
// @ts-expect-error K2 workspace
db.query.nope({ name: 'default' });
// @ts-expect-error K4 workspace
db.query.orders({ name: 'default', where: { due: { eq: 5 } } });
// @ts-expect-error K6 workspace
db.query.orders({ name: 'default', all: true });
// @ts-expect-error K7 workspace
db.query.orders({ name: 'default', limit: 1, after: undefined });
// @ts-expect-error K1 joint
both({ name: 'nope' });
// @ts-expect-error K4 joint
both({ name: 'default', where: { due: { eq: 5 } } });
// @ts-expect-error K6 joint
both({ name: 'default', all: true });
// @ts-expect-error K7 joint
both({ name: 'default', limit: 1, after: undefined });
