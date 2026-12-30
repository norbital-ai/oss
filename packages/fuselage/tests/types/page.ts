// Type corpus for the page context and ui's view props over the fixture's names: a page's reads, acts and `t`,
// and a view's `of`, `columns`, `values` and `record`, checked like `ctx`. Each `@ts-expect-error` is a planted mistake.
import { Effect } from 'effect';
import { Form, Table, type UiContext } from '@norbital-ai/ui';
import type {
	AdminPageContext,
	AppPageContext,
	PageContext,
	RecordView
} from '../../src/page/index.ts';
import type { WriteOutput, Id, MessageKey, PlainDate, Row } from '../../src/index.ts';
import type { Decimal } from '@norbital-ai/store';
import type { WriteInput, Callable, Committed, PendingApproval } from '../../src/decl/ctx.ts';
import './registry.ts';
import type { RowApproval, RowState } from '../../src/decl/names.ts';
import type { Running } from '../../src/decl/ctx.ts';

declare const ctx: AdminPageContext;
declare const ui: UiContext;

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const is = <T extends true>(..._proof: T extends true ? [] : never): void => {};
declare const order: Row<'orders'>, customer: Id<'customers'>, since: PlainDate;

// ── reads: a model's named queries ──
ctx.query.orders({
	name: 'default',
	where: { status: { eq: 'draft' } },
	order_by: { due: 'asc' },
	limit: 10
});
// @ts-expect-error P1 an unknown field in where
ctx.query.orders({ name: 'default', where: { nope: { eq: 'draft' } }, limit: 10 });
// @ts-expect-error P2 an unknown sort key
ctx.query.orders({ name: 'default', order_by: { nope: 'asc' }, limit: 10 });
// @ts-expect-error P3 an unknown model
ctx.query.orderz({ name: 'default', limit: 10 });
ctx.query.customers({ name: 'directory', limit: 1 }).pipe(
	Effect.map((customers) => {
		type Picked = (typeof customers.rows)[number];
		is<Eq<keyof Picked, 'id' | 'revision' | 'name' | 'tier' | keyof RowState<'customers'>>>();
		is<Eq<Picked['id'], Id<'customers'>>>();
		is<Eq<Picked['name'], string>>();
		// @ts-expect-error P5 a field the query does not have
		void customers.rows[0]?.email;
	})
);
// every field of its query: a policy filters rows, never masks a field
ctx.query.sites({ name: 'default', limit: 10 }).pipe(
	Effect.map((sites) => {
		for (const row of sites.rows) {
			is<Eq<typeof row.rating, { readonly score: number; readonly note?: string | null } | null>>();
			is<Eq<typeof row.checklist, readonly { readonly item: string; readonly done: boolean }[]>>();
			is<Eq<typeof row.$approval, RowApproval | undefined>>();
			is<Eq<typeof row.$sync, RowState['$sync']>>();
		}
	})
);
ctx.query.orders({ name: 'default', where: { id: { eq: order.id } }, limit: 1 }).pipe(
	Effect.map((orders) => {
		const row = orders.rows[0];
		if (row !== undefined) is<Eq<typeof row.total, Decimal>>();
	})
);
// the relations its query joins come with it
ctx.query.orders({ name: 'default', where: { due: { gte: since } } }).pipe(
	Effect.map((answer) => {
		const row = answer.rows[0];
		if (row !== undefined) {
			is<Eq<typeof row.total, Decimal>>();
			is<Eq<(typeof row.lines)[number]['qty'], Decimal>>();
		}
	})
);
// @ts-expect-error P6 an operand of the wrong kind
ctx.query.orders({ name: 'default', where: { due: { gte: 5 } } });
// permissions ride with a read that asks for them, and only with one that does
const judged = ctx.query.orders({ name: 'default', limit: 1 }, { permissions: true });
is<Eq<NonNullable<typeof judged.current>['rows'][number]['note'], string | null>>();
judged.permissions.rows['orders']?.[order.id]?.update.allowed;
ctx.query.orders(
	{ name: 'default' },
	{ permissions: { parent: { model: 'customers', id: customer, relation: 'orders' } } }
);
// @ts-expect-error a read that did not ask carries none
void ctx.query.orders({ name: 'default' }).permissions;
// the approval list is a live read like any other
const requests: readonly { readonly id: string }[] | undefined = ctx.approvals.list({
	model: 'orders'
}).current;
void requests;
// @ts-expect-error P7 an unknown model
ctx.query.nope({ name: 'default' });
const live = ctx.query.customers({ name: 'default' });
void live.current;
void live.loading;
void live.error;

const promised: PromiseLike<unknown> = ctx.query.orders({ name: 'default', limit: 1 });
void promised;
ctx.query.orders({ name: 'default', limit: 1 }).then(() => {});

// ── writes ──
type Written = readonly {
	[M in 'orders' | 'order_lines']: {
		readonly model: M;
		readonly id: Id<M>;
		readonly revision: number;
	};
}['orders' | 'order_lines'][];
ctx.update
	.orders([{ target: order, set: { note: 'x' } }])
	.pipe(
		Effect.map((outcome) =>
			is<Eq<typeof outcome, Committed<null, Written> | PendingApproval<Written> | Running>>()
		)
	);
ctx.create.orders([{ customer, note: 'x' }]).pipe(
	Effect.map((o) => {
		if (o.kind === 'committed')
			for (const record of o.records) {
				if (record.model === 'orders') is<Eq<typeof record.id, Id<'orders'>>>();
			}
	})
);
// an import is one act: its rows and how it meets the stored rows its key matches
declare const notice: Id<'notices'>;
ctx.import
	.notice_notes({
		rows: [{ notice, note: 'x' }],
		on_conflict: 'update',
		dry_run: true
	})
	.pipe(
		Effect.map((o) => {
			if (o.kind === 'committed') is<Eq<typeof o.output, WriteOutput<'notice_notes.import'>>>();
		})
	);
// @ts-expect-error P11 an import is not a bare batch of rows
ctx.import.notice_notes([{ notice, note: 'x' }]);
// @ts-expect-error P12 an import names how it meets a stored row
ctx.import.notice_notes({ rows: [{ notice, note: 'x' }] });
// @ts-expect-error P8 an automation's input
ctx.run('orders_renote', { ids: [order.id], note: 5 });
// @ts-expect-error P9 a write the model does not declare
ctx.import.orders({ rows: [], on_conflict: 'keep' });
// erase is a callable of a model that opts into it alone: its declared personal fields, a row or rows
declare const buyer: Row<'customers'>;
ctx.erase.customers({ target: buyer });
ctx.erase.customers({ target: [buyer], set: { name: 'Erased', email: null } });
is<Eq<WriteOutput<'customers.erase'>, null>>();
is<Eq<Extract<Callable, `${string}.erase`>, 'customers.erase'>>();
is<Eq<WriteInput<'orders.erase'>, never>>();
// @ts-expect-error P13 a model that declares no erase has none
ctx.erase.orders({ target: order });
// @ts-expect-error P14 an anonymised field takes its own kind's value
ctx.erase.customers({ target: buyer, set: { name: 5 } });
ctx.update.orders([{ target: order, set: { note: 'x' } }]);
// @ts-expect-error P10 a field the update allowlist leaves out
ctx.update.orders([{ target: order, set: { number: 'x' } }]);
ctx.run('nightly', {});
ctx.run('nightly', [{}, {}]);
declare const nightlyInputs: readonly Record<string, never>[];
ctx.run('nightly', nightlyInputs);
// @ts-expect-error a literal empty batch can never start a job
ctx.run('nightly', []);
// @ts-expect-error each batch member must be a valid input
ctx.run('orders_renote', [{ ids: [order.id], note: 5 }]);
// a file sync's export input, one or a batch (`to` selects the export format)
ctx.sync_control('orders', 'sheet', { mode: 'export', to: 'json' });
ctx.sync_control('orders', 'sheet', { mode: 'export', to: 'csv' });
ctx.run('orders_renote', { ids: [order.id], note: 'x' }).pipe(
	Effect.map((outcome) => {
		is<
			Eq<
				typeof outcome,
				Committed<{
					readonly id: Id<'sys_run'>;
					readonly ids: readonly Id<'sys_run'>[];
					readonly automation: 'orders_renote';
				}>
			>
		>();
		is<Eq<typeof outcome.output.id, Id<'sys_run'>>>();
		// @ts-expect-error queue admission never pretends to be the automation's eventual number output
		const result: number = outcome.output;
		void result;
	})
);
// ── the run ledger: `where` on a run's id, its status or the whole input its automation declares ──
ctx.runs.list({ automation: 'follow_up', where: { input: { eq: { ids: [order.id] } } }, limit: 1 });
ctx.runs.list({
	automation: 'orders_renote',
	where: { id: { eq: 'run' }, status: { eq: 'succeeded' } },
	limit: 5
});
ctx.runs.list({
	automation: 'follow_up',
	// @ts-expect-error R1 an input key the automation does not declare
	where: { input: { eq: { nope: [order.id] } } },
	limit: 1
});
ctx.runs.list({
	automation: 'orders_renote',
	// @ts-expect-error R2 an input value of the wrong type
	where: { input: { eq: { ids: [order.id], note: 5 } } },
	limit: 1
});
// @ts-expect-error R3 a condition runs do not filter on
ctx.runs.list({ where: { automation: { eq: 'follow_up' } }, limit: 1 });
// @ts-expect-error R4 an unknown automation
ctx.runs.list({ automation: 'nope', limit: 1 });
// ── i18n: a key of the catalogue, and the values its text names ──
declare const which: MessageKey,
	short: boolean,
	refused: { key: string; values?: { [name: string]: string | number } };
// @ts-expect-error P11 an unknown message key
ctx.t('hello');
ctx.t('errors.refused');
ctx.t('errors.short', { have: 1, need: 2, item: 'pens' });
// a caller may leave them all out: the message rules say so where it is wrong
ctx.t('errors.short');
// @ts-expect-error P12 a value the text does not name
ctx.t('errors.short', { have: 1, need: 2, item: 'pens', left: 1 });
// @ts-expect-error P13 a value the text names, left out
ctx.t('errors.short', { have: 1, need: 2 });
// a key picked at run time takes any
ctx.t(short ? 'errors.short' : 'errors.shape', refused.values);
ctx.t(which, refused.values);
const say: (key: MessageKey, values?: { readonly [name: string]: string | number }) => string =
	ctx.t;
say(which, { have: 1 });

// ── ui views: `of`, `columns`, `values`, `record` per model ──
// type-only: the components' call signature is the one the check holds a page's props against
const table: typeof Table = Table,
	form: typeof Form = Form;
table(null, {
	ctx: ui,
	of: 'orders',
	columns: ['number', 'status', { field: 'due', label: 'Due' }]
});
// @ts-expect-error U1 an unknown model
table(null, { ctx: ui, of: 'orderz', columns: ['number'] });
// @ts-expect-error U2 an unknown column
table(null, { ctx: ui, of: 'orders', columns: ['number', 'nope'] });
// @ts-expect-error U3 a where over an unknown field
table(null, { ctx: ui, of: 'orders', columns: ['number'], where: { nope: { eq: 1 } } });
table(null, { ctx: ui, of: [{ id: 'a', n: 1 }], columns: ['n'] });
// @ts-expect-error U4 a local array's column
table(null, { ctx: ui, of: [{ id: 'a', n: 1 }], columns: ['m'] });
form(null, { ctx: ui, of: 'orders', mode: 'create', values: { note: 'x' } });
// @ts-expect-error U5 a create value outside the model's input
form(null, { ctx: ui, of: 'orders', mode: 'create', values: { number: 'x' } });
// @ts-expect-error U6 a create value of the wrong type
form(null, { ctx: ui, of: 'orders', mode: 'create', values: { note: 5 } });
form(null, { ctx: ui, of: { automation: 'orders_renote' }, values: { note: 'x' } });

// ── RFC 0002 Typed Policy Surfaces: dual lattice, narrowing, field subsets, UI primitives ──
declare const bareCtx: PageContext;
declare const salesOrdersCtx: AppPageContext<'sales', 'orders'>;
declare const repOnlyCtx: PageContext<'sales_rep'>;
declare const auditorOnlyCtx: PageContext<'auditor'>;
declare const salesView: RecordView<'orders', 'sales_rep' | 'auditor'>;

// Covariance: narrower policy contexts assign into wider contexts; AdminPageContext assigns into all
const widen1: PageContext<'sales_rep' | 'auditor'> = repOnlyCtx;
const widen2: PageContext<'sales_rep' | 'auditor'> = ctx;
const widen3: PageContext = repOnlyCtx;
void widen1;
void widen2;
void widen3;

// Bare PageContext has zero data grants
// @ts-expect-error bare PageContext cannot read orders
bareCtx.query.orders({ name: 'default' });
// @ts-expect-error bare PageContext cannot mount a model Table
table(null, { ctx: bareCtx, of: 'orders', columns: ['number'] });
// Local arrays stay allowed on bare PageContext
table(null, { ctx: bareCtx, of: [{ id: 'a', n: 1 }], columns: ['n'] });

// Shared intersection across `sales_rep | auditor` exposes ONLY `logistics` query and shared fields
salesOrdersCtx.query.orders({ name: 'logistics', limit: 10 });
// @ts-expect-error auditor does not hold orders.default
salesOrdersCtx.query.orders({ name: 'default', limit: 10 });
// @ts-expect-error auditor cannot update orders
salesOrdersCtx.update.orders([]);
// @ts-expect-error auditor cannot read audit log
salesOrdersCtx.audit.list();

// Typed Table checks columns against shared policy fields
table(null, { ctx: salesOrdersCtx, of: 'orders', columns: ['number', 'status'] });
// @ts-expect-error auditor's logistics query does not expose `total`
table(null, { ctx: salesOrdersCtx, of: 'orders', columns: ['number', 'total'] });
// @ts-expect-error auditor cannot read customers
table(null, { ctx: salesOrdersCtx, of: 'customers', columns: ['name'] });

// RecordView field-subset safety + monotonic view.for() narrowing (and nested relation safety via ctx.query)
if (salesView.mode !== 'create') {
	void salesView.record.number;
	// @ts-expect-error total is absent from auditor's logistics query
	void salesView.record.total;
	const repGate = salesOrdersCtx.for('sales_rep');
	if (repGate !== null) {
		const repView = salesView.for(repGate);
		if (repView.mode !== 'create') {
			void repView.record.total;
		}
		const repRead = repGate.query.orders({ name: 'default', limit: 1 });
		const checkRepRow = (
			row: typeof repRead extends import('effect').Effect.Effect<
				{ readonly rows: readonly (infer R)[] },
				unknown
			>
				? R
				: never
		) => {
			void row.lines[0]?.price;
		};
		void checkRepRow;
	}
	const sharedRead = salesOrdersCtx.query.orders({ name: 'logistics', limit: 1 });
	const checkSharedRow = (
		row: typeof sharedRead extends import('effect').Effect.Effect<
			{ readonly rows: readonly (infer R)[] },
			unknown
		>
			? R
			: never
	) => {
		void row.lines[0]?.qty;
		// @ts-expect-error price is absent from auditor's logistics lines
		void row.lines[0]?.price;
	};
	void checkSharedRow;
}

// Exhaustive ctx.match with explicit 'admin' token
const matched = salesOrdersCtx.match({
	rep: ['admin', 'sales_rep'],
	audit: ['auditor']
});
if (matched.kind === 'rep') {
	matched.ctx.query.orders({ name: 'default', limit: 5 });
	matched.ctx.update.orders([]);
} else {
	matched.ctx.query.orders({ name: 'logistics', limit: 5 });
	// @ts-expect-error narrowed auditor branch still cannot read default
	matched.ctx.query.orders({ name: 'default', limit: 5 });
}
// @ts-expect-error missing 'auditor' role in match
salesOrdersCtx.match({
	rep: ['admin', 'sales_rep']
});
// @ts-expect-error missing explicit 'admin' token in match
salesOrdersCtx.match({
	rep: ['sales_rep'],
	audit: ['auditor']
});
// @ts-expect-error duplicate role across buckets
salesOrdersCtx.match({
	rep: ['admin', 'sales_rep', 'auditor'],
	audit: ['auditor']
});

// ctx.for('admin') unlocks AdminPageContext
const asAdmin = salesOrdersCtx.for('admin');
if (asAdmin !== null) {
	asAdmin.audit.list();
	asAdmin.query.orders({ name: 'default', limit: 5 });
}

// Exhaustive ctx.panels
salesOrdersCtx.panels({
	orders: ['sales_rep', 'auditor'],
	commercial: ['sales_rep']
});
// @ts-expect-error panels must cover every admitted role (auditor omitted)
salesOrdersCtx.panels({
	commercial: ['sales_rep']
});

// ScopedWhereGuard: valid `ne` on multi-value domain passes; vacuous `ne` on singleton-scoped domain fails
declare const portalVisitorCtx: PageContext<'portal_visitor'>;
portalVisitorCtx.query.customers({ name: 'directory', where: { tier: { eq: 'gold' } } });
portalVisitorCtx.query.customers({ name: 'directory', where: { tier: { ne: 'basic' } } });
// @ts-expect-error tier is singleton-scoped to 'gold' by portal_visitor, so ne: 'gold' is vacuous
portalVisitorCtx.query.customers({ name: 'directory', where: { tier: { ne: 'gold' } } });
// @ts-expect-error tier is singleton-scoped to 'gold' by portal_visitor, so eq: 'basic' is disjoint
portalVisitorCtx.query.customers({ name: 'directory', where: { tier: { eq: 'basic' } } });
repOnlyCtx.query.orders({ name: 'default', where: { status: { ne: 'draft' } } });
void auditorOnlyCtx;
