// A write answers its own output; a transaction answers each write's, in the order given.
import { expectTypeOf } from '@effect/vitest';
import type { Effect } from 'effect';
import type {
	Committed,
	ImportReport,
	PendingApproval,
	Write,
	Writer,
	WriteTarget
} from '../../src/decl/ctx.ts';
import type { ActConflict, ActRefused } from '../../src/decl/errors.ts';
import type { ActUnknown } from '../../src/decl/errors/act.ts';
import type { Id, Row } from '../../src/index.ts';
import './registry.ts';

declare const ctx: Writer;
/** The rows a receipt lists, of these models. */
type Receipt<C extends 'orders' | 'order_lines' | 'notices'> = readonly {
	[M in C]: { readonly model: M; readonly id: Id<M>; readonly revision: number };
}[C][];
// a write lists rows of the models it writes alone: one that nests none names its own row
declare const site: Effect.Success<ReturnType<typeof ctx.create.customers>>;
expectTypeOf(site.records[0]?.id).toEqualTypeOf<Id<'customers'> | undefined>();
declare const target: Row<'orders'>;
declare const customer: Id<'customers'>;
const removed = ctx.delete.orders([{ target }]);
expectTypeOf(removed).toEqualTypeOf<Write<'orders.delete'>>();
expectTypeOf<Effect.Success<typeof removed>>().toEqualTypeOf<
	| Committed<null, Receipt<'orders' | 'order_lines'>>
	| PendingApproval<Receipt<'orders' | 'order_lines'>>
>();
expectTypeOf<Effect.Error<typeof removed>>().toEqualTypeOf<ActRefused | ActConflict | ActUnknown>();
declare const outcome: Effect.Success<typeof removed>;
// @ts-expect-error a held write has no committed output
void outcome.output;

const together = ctx.transaction([
	ctx.create.orders([{ customer }]),
	ctx.import.notice_notes({ rows: [], on_conflict: 'keep' }),
	...(customer === '' ? [] : [ctx.delete.orders([{ target }])])
]);
expectTypeOf<Effect.Error<typeof together>>().toEqualTypeOf<
	ActRefused | ActConflict | ActUnknown
>();
const pair = ctx.transaction([
	ctx.create.orders([{ customer }]),
	ctx.import.notice_notes({ rows: [], on_conflict: 'keep' })
]);
expectTypeOf<Effect.Success<typeof pair>>().toEqualTypeOf<
	Committed<readonly [null, ImportReport<'notice_notes'>]> | PendingApproval
>();
ctx.transaction(
	[customer].map((id) => ctx.create.orders([{ customer: id }])),
	{ key: 'one' }
);
// @ts-expect-error a transaction takes writes, never what one answered
ctx.transaction([outcome]);

ctx.update.orders([{ target, set: { note: 'checked' } }], { key: 'save-order' });
// @ts-expect-error delete requires a selected row
ctx.delete.orders([{}]);
// @ts-expect-error string ids carry no observed revision
ctx.delete.orders([{ target: target.id }]);
// @ts-expect-error one row is a list of one
ctx.delete.orders({ target });

// a batch built from rows keeps the literals its callback writes, as one written out does
declare const customers: readonly WriteTarget<'customers'>[];
declare const optional: { readonly email?: string };
ctx.update.customers(
	customers.map((target) => ({
		target,
		set: { tier: 'gold', ...(optional.email == null ? {} : { email: optional.email }) }
	}))
);
// @ts-expect-error a value the field does not hold is refused there too
ctx.update.customers(customers.map((target) => ({ target, set: { tier: 'platinum' } })));
