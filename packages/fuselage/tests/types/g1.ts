import { Effect } from 'effect';
// G1: the families the per-area corpora (data.ts, access.ts, runtime.ts) leave open, one clean case and at least
// one planted mistake each. Each `@ts-expect-error` line is a planted mistake.
import { automation, model, policy } from '../../src/index.ts';
import type { Decimal, Id, InputOf, InstanceId, ListRow, Row, Where } from '../../src/index.ts';
import type { RowState, StoredRow } from '../../src/decl/names.ts';
import * as rt from './fixture/runtime.ts';
import * as m from './fixture/models.ts';
import './registry.ts';

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const is = <T extends true>(..._proof: T extends true ? [] : never): void => {};
declare const erp_account: InstanceId<'erp'>;

// ── union and record input kinds ──
type Payment = {
	kind: 'union';
	by: 'method';
	arms: {
		card: { last4: { kind: 'text' } };
		bank: { iban: { kind: 'text' }; ref: { kind: 'int'; optional: true } };
	};
};
is<
	Eq<
		InputOf<{ p: Payment }>['p'],
		| { readonly method: 'card'; readonly last4: string }
		| { readonly method: 'bank'; readonly iban: string; readonly ref?: number | null }
	>
>();
is<
	Eq<
		InputOf<{ r: { kind: 'record'; of: { kind: 'decimal'; scale: 2 } } }>['r'],
		{ readonly [key: string]: Decimal }
	>
>();

automation({
	...rt.order_lines_pay.spec,
	run: function* ({ p, split }) {
		return (p.method === 'card' ? p.last4 : p.iban) + Object.keys(split).join();
	}
});
automation({
	...rt.order_lines_pay.spec,
	run: function* ({ p }) {
		// @ts-expect-error U1 a union member is read without narrowing on its tag
		return p.last4;
	}
});
automation({
	...rt.nightly.spec,
	// @ts-expect-error U2 a record of an unknown kind
	input: { r: { kind: 'record', of: { kind: 'txt' } } },
	run: function* () {
		return 0;
	}
});
automation({
	...rt.nightly.spec,
	// @ts-expect-error U3 a union arm member of an unknown kind
	input: { u: { kind: 'union', by: 't', arms: { a: { x: { kind: 'strng' } } } } },
	run: function* () {
		return 0;
	}
});
automation({
	...rt.nightly.spec,
	// @ts-expect-error U4 a union without its tag field
	input: { u: { kind: 'union', arms: { a: {} } } },
	run: function* () {
		return 0;
	}
});
model('probe', {
	description: 'x',
	record_label: 'record.a',
	// @ts-expect-error U5 `record` is an input-only kind
	fields: { a: { kind: 'record', of: { kind: 'int' } } }
});
model('probe', {
	description: 'x',
	record_label: 'record.a',
	// @ts-expect-error U6 model fields use their closed stored descriptor kinds
	fields: { a: { kind: 'union', by: 't', arms: {} } }
});
automation({
	...rt.nightly.spec,
	// @ts-expect-error U7 a union option misspelt (exact at depth)
	input: { u: { kind: 'union', by: 't', arms: {}, strict: true } },
	run: function* () {
		return 0;
	}
});

// ── write callbacks and workspace reads ──
model('orders', {
	...m.orders.spec,
	create: {
		...m.orders.spec.create,
		transform: function* (inputs, ctx) {
			const stored = yield* ctx.query.orders({
				name: 'default',
				where: { status: { eq: 'draft' } },
				limit: 10
			});
			// a workspace read is unmasked
			is<Eq<(typeof stored.rows)[number]['note'], string | null>>();
			is<Eq<'due_soon' extends keyof StoredRow<'orders'> ? 1 : 0, 0>>(); // never computed, seq or roll-up
			return inputs.map(({ set }) => set);
		}
	}
});
model('orders', {
	...m.orders.spec,
	create: {
		...m.orders.spec.create,
		// @ts-expect-error T1 a payload value of the wrong kind
		transform: function* (inputs) {
			return inputs.map((i) => ({ ...i.set, note: 5 }));
		}
	}
});
model('orders', {
	...m.orders.spec,
	create: {
		...m.orders.spec.create,
		// @ts-expect-error T2 a payload writing a roll-up
		transform: function* (inputs) {
			return inputs.map((i) => ({ ...i.set, total: '0' }));
		}
	}
});
model('orders', {
	...m.orders.spec,
	create: {
		...m.orders.spec.create,
		transform: function* (inputs, ctx) {
			return inputs.length > 9
				? // @ts-expect-error T3 refuse naming a field the payload cannot hold
					yield* ctx.refuse('errors.refused', { field: 'total' })
				: inputs.map(({ set }) => set);
		}
	}
});
model('orders', {
	...m.orders.spec,
	update: {
		...m.orders.spec.update,
		transform: function* (changes) {
			const before = changes[0]?.before;
			// @ts-expect-error T4 an update's before row has no computed fields
			const derived = before?.due_soon;
			void derived;
			return changes.map(({ set }) => set);
		}
	}
});
model('orders', {
	...m.orders.spec,
	create: {
		...m.orders.spec.create,
		transform: function* (inputs, ctx) {
			return (
				// @ts-expect-error T5 a transform has no I/O facility
				yield* ctx.ai.sys_2.infer({ mode: 'single', prompt: 'x' }),
				inputs.map(({ set }) => set)
			);
		}
	}
});
// T6 the transform's workspace reads pick the fields they need (read only the needed columns)
model('orders', {
	...m.orders.spec,
	create: {
		...m.orders.spec.create,
		transform: function* (inputs, ctx) {
			return (
				(yield* ctx.query.orders({ name: 'default', limit: 1 })).rows[0]?.note,
				inputs.map(({ set }) => set)
			);
		}
	}
});
model('orders', {
	...m.orders.spec,
	create: {
		...m.orders.spec.create,
		transform: function* (inputs, ctx) {
			// T6b a read request reads what the root layer declares, roll-ups included (`read: 'all'`)
			const read = yield* ctx.query.orders({ name: 'default', limit: 1 });
			is<Eq<(typeof read.rows)[number]['total'], Decimal>>();
			return inputs.map(({ set }) => set);
		}
	}
});
// A workspace read keeps the generated sequence and id.
model('orders', {
	...m.orders.spec,
	create: {
		...m.orders.spec.create,
		transform: function* (inputs, ctx) {
			const selected = yield* ctx.query.customers({ name: 'directory', limit: 1 });
			is<
				Eq<
					(typeof selected.rows)[number],
					{
						readonly id: Id<'customers'>;
						readonly revision: number;
						readonly name: string;
						readonly tier: 'basic' | 'gold';
					} & RowState<'customers'>
				>
			>();
			return inputs.map(({ set }) => set);
		}
	}
});
policy({
	audience: 'member',
	description: 'x',
	grants: {
		customers: { read: true },
		orders: {
			create: {
				verdict: function* (_, ctx) {
					// @ts-expect-error T7 a policy check has no I/O facility
					yield* ctx.request(erp_account, { method: 'GET', path: 'x', output: { kind: 'json' } });
					return ctx.allow();
				}
			}
		}
	}
});

// ── automations: writes through `act` ──
automation({
	...rt.orders_submit.spec,
	run: function* ({ target: targetId }, ctx) {
		const target =
			(yield* ctx.query.orders({ name: 'default', where: { id: { eq: targetId } }, limit: 1 }))
				.rows[0] ?? null;
		if (target === null) return yield* ctx.refuse('errors.refused');
		yield* ctx.update.orders([
			{
				target,
				// @ts-expect-error Q1 `set` naming a computed field
				set: { due_soon: target.due_soon }
			}
		]);
	}
});
automation({
	...rt.orders_submit.spec,
	run: function* ({ target: targetId }, ctx) {
		const target =
			(yield* ctx.query.orders({ name: 'default', where: { id: { eq: targetId } }, limit: 1 }))
				.rows[0] ?? null;
		if (target === null) return yield* ctx.refuse('errors.refused');
		// @ts-expect-error Q2 a relation array never replaces a set: relation actions are explicit
		yield* ctx.update.orders([{ target, set: { lines: [] } }]);
	}
});
automation({
	...rt.orders_submit.spec,
	run: function* ({ target: targetId }, ctx) {
		const target =
			(yield* ctx.query.orders({ name: 'default', where: { id: { eq: targetId } }, limit: 1 }))
				.rows[0] ?? null;
		if (target === null) return yield* ctx.refuse('errors.refused');
		// @ts-expect-error Q3 a state value outside the state's states
		yield* ctx.update.orders([{ target, set: { status: 'shipped' } }]);
	}
});
automation({
	...rt.orders_renote.spec,
	run: function* (_, ctx) {
		const out = yield* ctx.delete
			.orders([])
			.pipe(
				Effect.catchTag('ActRefused', (refused) =>
					Effect.succeed({ kind: 'refused' as const, code: refused.code })
				)
			);
		if (out.kind === 'refused') return out.code === 'locked' ? 1 : 0;
		// @ts-expect-error Q5 the outcome union has no 'error' kind
		if (out.kind === 'error') return 2;
		return 0;
	}
});
automation({
	...rt.orders_submit.spec,
	run: function* (_, ctx) {
		const { records } = yield* ctx.create.customers([{ name: 'Acme' }]);
		for (const record of records)
			if (record.model === 'customers') is<Eq<typeof record.id, Id<'customers'>>>();
	}
});

// ── a caller row is its query's fields, plain values; policies filter rows, never mask a field ──
is<Eq<Row<'customers'>['email'], string | null>>();
is<Eq<Row<'customers', 'directory'>['name'], string>>();
// a view's row holds what every query reads; a field `directory` leaves out may be absent for its viewers
is<Eq<ListRow<'customers'>['name'], string>>();
is<Eq<ListRow<'customers'>['email'], string | null | undefined>>();
// @ts-expect-error K0 a field outside the named query is not on its row
type DirectoryEmail = Row<'customers', 'directory'>['email'];
is<Eq<StoredRow<'customers'>['email'], string | null>>();
automation({
	...rt.orders_renote.spec,
	run: function* (_, ctx) {
		const page = yield* ctx.query.customers({
			name: 'directory',
			limit: 1
		});
		const first = page.rows[0];
		const name: string | undefined = first?.name;
		// @ts-expect-error K1 the directory query carries no email
		void first?.email;
		void name;
		const orders = yield* ctx.query.orders({ name: 'logistics', limit: 1 });
		const qty = orders.rows[0]?.lines[0]?.qty;
		// @ts-expect-error K2 a layer field outside the named query (logistics lines carry item and qty)
		void orders.rows[0]?.lines[0]?.price;
		void qty;
		return 0;
	}
});

// ── state transitions and owned relationships ──
model('probe', {
	description: 'x',
	record_label: 'record.s',
	// @ts-expect-error S1 there are no state edit lists; locks are named constraints
	fields: { s: { kind: 'state', initial: 'a', states: { a: { edit: 'some' } } } }
});
model('probe', {
	description: 'x',
	record_label: 'record.s',
	// @ts-expect-error S2 `to` is a list of states
	fields: { s: { kind: 'state', initial: 'a', states: { a: { to: 'a' } } } }
});
model('probe', {
	description: 'x',
	record_label: 'record.s',
	// @ts-expect-error S3 a state takes no default (a create lands in `initial`)
	fields: { s: { kind: 'state', initial: 'a', default: 'a', states: { a: {} } } }
});
model('order_lines', {
	...m.order_lines.spec,
	queries: { default: { fields: 'all' } },
	create: { fields: ['order', 'item', 'qty', 'price'] },
	update: { fields: ['qty'] }
});
model('order_lines', {
	...m.order_lines.spec,
	queries: { default: { fields: 'all' } },
	// @ts-expect-error O1 an owned child's parent key never changes after create
	update: { fields: ['order', 'qty'] }
});
// (a write layer naming the FK that ties it to its parent, `'orders.lines': ['order']`, is `fuselage check`'s `model/layer`)

// ── the `{ var: 'actor.email' }` operand ──
const mine: Where<'customers'> = { email: { eq: { var: 'actor.email' } } };
void mine;
policy({
	audience: 'member',
	description: 'Customers read themselves',
	grants: {
		customers: { queries: { default: { where: { email: { eq: { var: 'actor.email' } } } } } }
	}
});
// @ts-expect-error E1 on text that is not an email
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { customers: { queries: { default: { where: { name: { eq: { var: 'actor.email' } } } } } } } });
policy({
	audience: 'member',
	description: 'x',
	grants: {
		// @ts-expect-error E2 on a number
		order_lines: { queries: { default: { where: { qty: { eq: { var: 'actor.email' } } } } } }
	}
});
// @ts-expect-error E3 an unknown actor operand
// prettier-ignore
policy({ audience: 'member', description: 'x', grants: { customers: { queries: { default: { where: { email: { eq: { actor: 'mail' } } } } } } } });
model('probe', {
	description: 'x',
	record_label: 'record.e',
	fields: { e: { kind: 'text', format: 'email' } },
	// @ts-expect-error E4 not in a static position (`check`)
	constraints: { mine: { check: { e: { eq: { var: 'actor.email' } } } } }
});

// ── the `{ var: 'actor.visitor' }` operand (anonymous identity) ──
const guest: Where<'customers'> = { name: { eq: { var: 'actor.visitor' } } };
void guest;
policy({
	audience: 'visitor',
	description: 'Guests read their own rows',
	grants: {
		customers: { queries: { default: { where: { name: { eq: { var: 'actor.visitor' } } } } } }
	}
});
policy({
	audience: 'visitor',
	description: 'x',
	grants: {
		// @ts-expect-error V1 on a number
		order_lines: { queries: { default: { where: { qty: { eq: { var: 'actor.visitor' } } } } } }
	}
});

// ── the run ledger: an `Id<>` target, never granted, read or written ──
const run: Id<'sys_run'> | undefined = undefined;
void run;
// @ts-expect-error L1 run-grant: no grant names sys_run
policy({ audience: 'member', description: 'x', grants: { sys_run: { queries: { default: {} } } } });
automation({
	...rt.orders_renote.spec,
	run: function* (_, ctx) {
		// @ts-expect-error L2 run-ctx-read: server code cannot read sys_run
		return (yield* ctx.query.sys_run({ name: 'default', limit: 1 })).rows.length;
	}
});
automation({
	...rt.orders_renote.spec,
	run: function* (_, ctx) {
		// @ts-expect-error L3 nor write it
		yield* ctx.create.sys_run([{}]);
		return 0;
	}
});
// @ts-expect-error L4 nor trigger on it
automation({ ...rt.nightly.spec, on: [{ created: 'sys_run' }] });
policy({
	audience: 'member',
	description: 'x',
	grants: { sys_invitation: { queries: { default: {} } } }
});
policy({
	audience: 'member',
	description: 'x',
	// @ts-expect-error Invitations remain read-only.
	grants: { sys_invitation: { queries: { default: {} }, create: {} } }
});
policy({
	audience: 'member',
	description: 'x',
	// @ts-expect-error API keys take no grant.
	grants: { sys_api_key: { queries: { default: {} } } }
});

// ── a computed field in a unique constraint and a text search index; a floored seq per series ──
model('probe_codes', {
	description: 'x',
	record_label: 'record.code',
	fields: {
		series: { kind: 'text' },
		number: { kind: 'seq', per: ['series'], start: { F: 350 } },
		code: { kind: 'text', computed: 'series + pad(number, 3)' }
	},
	constraints: { one_code: { unique: ['code'] } },
	indexes: { search: { text: ['code'] } },
	queries: { default: { fields: ['series', 'number', 'code'] } }
});
