// Atomic maps correlate statically known results; dynamic maps retain native schema validation.
import { expectTypeOf } from '@effect/vitest';
import type { Effect } from 'effect';
import type { Act, Committed, PendingApproval, WriteTarget } from '../../src/decl/ctx.ts';
import type { ActConflict, ActRefused } from '../../src/decl/errors.ts';
import type { ActUnknown } from '../../src/decl/errors/act.ts';
import type { Row } from '../../src/index.ts';
import type { Json } from '../../src/decl/values.ts';
import './registry.ts';

declare const act: Act;
declare const target: Row<'orders'>;
declare const dynamic: Readonly<Record<string, Json>>;
const checked = act(dynamic);
expectTypeOf<Effect.Success<typeof checked>>().toEqualTypeOf<
	Committed<Readonly<Record<string, Json>>> | PendingApproval
>();
expectTypeOf<Effect.Error<typeof checked>>().toEqualTypeOf<ActRefused | ActConflict | ActUnknown>();
declare const result: Effect.Success<typeof checked>;
// @ts-expect-error a held batch has no committed output
void result.output;
if (result.kind === 'committed') expectTypeOf(result.output).toEqualTypeOf<Readonly<Record<string, Json>>>();
const correlated = act({ 'orders.delete': [{ target }] });
expectTypeOf<Effect.Success<typeof correlated>>().toEqualTypeOf<
	Committed<{ readonly 'orders.delete': null }> | PendingApproval
>();
act({ 'orders.update': [{ target, set: { note: 'checked' } }] }, { key: 'save-order' });
// @ts-expect-error delete requires a selected row
act({ 'orders.delete': [{}] });
// @ts-expect-error string ids carry no observed revision
act({ 'orders.delete': [{ target: target.id }] });
// @ts-expect-error a dynamic map must contain JSON
act({ [String(target.id)]: new Date() });

// a batch built from rows keeps the literals its callback writes, as one written out does
declare const customers: readonly WriteTarget<'customers'>[];
declare const optional: { readonly email?: string };
act({
	'customers.update': customers.map((target) => ({ target, set: { tier: 'gold', ...(optional.email == null ? {} : { email: optional.email }) } }))
});
// @ts-expect-error a value the field does not hold is refused there too
act({ 'customers.update': customers.map((target) => ({ target, set: { tier: 'platinum' } })) });
