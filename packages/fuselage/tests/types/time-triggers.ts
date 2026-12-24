// Type corpus for time triggers, write triggers, dynamic-zone crons, `ctx.schedule` (`Instant | LocalTime`, `grain`),
// branded `PlainDate` / `Instant` / `Zone`, and all compiler refusals (`@ts-expect-error`).
import { automation, Instant, PlainDate, type Id, type Zone } from '../../src/index.ts';
import './registry.ts';

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const is = <T extends true>(..._proof: T extends true ? [] : never): void => {};

// ── accepted: all three trigger shapes, narrowing, multi-field discrimination, zone paths, schedules ──

// Fixed-zone cron with `rest`
automation({
	description: 'Weekly statutory research',
	policies: ['sales_rep'],
	on: [{ cron: '0 3 * * 6', zone: 'Asia/Singapore', rest: '7d' }],
	run: function* (_, ctx) {
		if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'cron') {
			const zone: Zone = ctx.trigger.zone;
			const at: Instant = ctx.trigger.at;
			void zone;
			void at;
		}
	}
});

// Dynamic-zone cron reading a `format: 'zone'` field on a model
automation({
	description: 'Annual notice per user time zone',
	policies: ['sales_rep'],
	on: [{ cron: '0 9 1 1 *', zone: { model: 'sys_user', field: 'time_zone' } }],
	run: function* () {}
});

// Date ladder with 1-hop zone path (`owner.time_zone`), local time, local `where`, narrowed offset union
automation({
	description: 'Order due reminders',
	policies: ['sales_rep'],
	on: [
		{
			model: 'orders',
			at: 'due',
			offset: ['-1d', '0d', '1d', '3d'],
			time: '09:00',
			zone: 'owner.time_zone',
			where: { status: { eq: 'submitted' } }
		}
	],
	run: function* (_, ctx) {
		if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'time') {
			is<Eq<typeof ctx.trigger.field, 'due'>>();
			is<Eq<typeof ctx.trigger.offset, '-1d' | '0d' | '1d' | '3d'>>();
			is<Eq<typeof ctx.trigger.records, readonly Id<'orders'>[]>>();
			const rung = ctx.trigger.offset;
			switch (rung) {
				case '-1d':
				case '0d':
				case '1d':
				case '3d':
					break;
				default:
					rung satisfies never;
			}
		}
	}
});

// Date period bounds (`open.from`, `open.to`), recurring `every`, and multi-field discrimination on one model
automation({
	description: 'Multi-field orders and site period triggers',
	policies: ['sales_rep'],
	on: [
		{ model: 'orders', at: 'placed_at', offset: '30min', grain: '5min', where: { status: { in: ['draft', 'submitted'] } } },
		{ model: 'orders', at: 'due', offset: ['-14d', '0d'], every: '1mo', time: '08:00', zone: 'owner.time_zone' },
		{ model: 'sites', at: 'open.to', offset: '-60d', time: '09:00', zone: 'Asia/Singapore' }
	],
	run: function* (_, ctx) {
		if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'time') {
			if (ctx.trigger.model === 'orders') {
				switch (ctx.trigger.field) {
					case 'placed_at': {
						is<Eq<typeof ctx.trigger.offset, '30min'>>();
						break;
					}
					case 'due': {
						is<Eq<typeof ctx.trigger.offset, '-14d' | '0d'>>();
						break;
					}
					default:
						ctx.trigger satisfies never;
				}
			} else {
				is<Eq<typeof ctx.trigger.model, 'sites'>>();
				is<Eq<typeof ctx.trigger.field, 'open.to'>>();
				is<Eq<typeof ctx.trigger.offset, '-60d'>>();
			}
		}
	}
});

// Write triggers: `changed`, `where` + `enters: true`, top-level `batch` coalescing across models
automation({
	description: 'Coalesced write triggers with enters and changed',
	policies: ['sales_rep'],
	on: [
		{ model: 'orders', verbs: ['create', 'update'], changed: ['due', 'owner'] },
		{ model: 'orders', changed: ['status'], where: { status: { eq: 'submitted' } }, enters: true },
		{ model: 'sites', changed: ['open'] }
	],
	batch: '0s',
	run: function* (_, ctx) {
		if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'write')
			for (const change of ctx.trigger.changes) {
				if (change.model === 'orders') {
					is<Eq<typeof change.id, Id<'orders'>>>();
				} else {
					is<Eq<typeof change.model, 'sites'>>();
					is<Eq<typeof change.id, Id<'sites'>>>();
				}
			}
	}
});

// `ctx.schedule` with `LocalTime`, branded `Instant`, `grain`, `conflict`, and `Eff<void>` return
automation({
	description: 'Schedule look-ahead and cancel',
	policies: ['sales_rep'],
	on: [{ cron: '0 0 1 1 *' }],
	run: function* (_, ctx) {
		const res = yield* ctx.schedule(
			'nightly',
			{},
			{ at: { day: PlainDate.make('2027-03-05'), time: '09:00', zone: 'Asia/Singapore' }, key: 'next', conflict: 'earliest' }
		);
		is<Eq<typeof res, void>>();
		yield* ctx.schedule('nightly', {}, { at: ctx.now, key: 'now', grain: '1min' });
		yield* ctx.unschedule('nightly', 'now');
		// @ts-expect-error conflict resolution needs a schedule key
		yield* ctx.schedule('nightly', {}, { conflict: 'keep' });
	}
});

// ── refused: compiler must catch every mistake ──

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error `status` is not a date or instant field
	on: [{ model: 'orders', at: 'status' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error no such field on orders
	on: [{ model: 'orders', at: 'due_date' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error minutes are not a calendar offset from a date
	on: [{ model: 'orders', at: 'due', offset: '30min' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error months are not an absolute offset from an instant
	on: [{ model: 'orders', at: 'placed_at', offset: '1mo' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error an instant is absolute: no local time
	on: [{ model: 'orders', at: 'placed_at', time: '09:00' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error an instant is absolute: no zone
	on: [{ model: 'orders', at: 'placed_at', zone: 'Asia/Singapore' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error not a time of day
	on: [{ model: 'orders', at: 'due', time: '25:00' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error not a valid IANA zone
	on: [{ model: 'orders', at: 'due', zone: 'Asia/Singapur' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error `note` holds no zone
	on: [{ model: 'orders', at: 'due', zone: 'note' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error a date period has `from` and `to`, not `start`
	on: [{ model: 'sites', at: 'open.start' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error `archived` is not an order status
	on: [{ model: 'orders', at: 'due', where: { status: { eq: 'archived' } } }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error `enters` requires `where`
	on: [{ model: 'orders', changed: ['status'], enters: true }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error unknown field in `changed`
	on: [{ model: 'orders', changed: ['nope'] }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error a write trigger has no `offset`
	on: [{ model: 'orders', changed: ['due'], offset: '1d' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error `batch` is top-level on the automation, never per trigger
	on: [{ model: 'orders', changed: ['due'], batch: '0s' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	on: [{ model: 'orders', at: 'due' }],
	// @ts-expect-error `batch` requires at least one write trigger
	batch: '2s',
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error a cron has five fields
	on: [{ cron: '0 9 * *' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error a cron names no model
	on: [{ cron: '0 9 * * *', model: 'orders' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error dynamic cron zone field must be `format: 'zone'`
	on: [{ cron: '0 9 * * *', zone: { model: 'sys_user', field: 'name' } }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error a recurrence period must be positive
	on: [{ model: 'orders', at: 'due', every: '-1mo' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error an instant does not recur by the calendar
	on: [{ model: 'orders', at: 'placed_at', every: '1mo' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error a grain is seconds, minutes, or hours (never months)
	on: [{ model: 'orders', at: 'placed_at', offset: '30min', grain: '1mo' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error a grain is never zero
	on: [{ model: 'orders', at: 'placed_at', grain: '0s' }],
	run: function* () {}
});

automation({
	description: 'refused',
	policies: ['sales_rep'],
	// @ts-expect-error a write trigger has no `grain`
	on: [{ model: 'orders', changed: ['due'], grain: '5min' }],
	run: function* () {}
});

automation({
	description: 'refused: schedule and trigger narrowing',
	policies: ['sales_rep'],
	on: [
		{ model: 'orders', at: 'placed_at', offset: '30min' },
		{ model: 'orders', at: 'due', offset: ['-14d', '0d'] }
	],
	run: function* (_, ctx) {
		// @ts-expect-error plain string is not a branded PlainDate
		yield* ctx.schedule('nightly', {}, { at: { day: '2027-03-05' } });
		// @ts-expect-error plain string is not a branded Instant
		yield* ctx.schedule('nightly', {}, { at: '2027-03-05T00:00:00.000Z' });
		// @ts-expect-error CEL `{ var }` is removed from `ctx.schedule`
		yield* ctx.schedule('nightly', {}, { at: { var: 'now + minutes(1)' } });
		// @ts-expect-error `'latest'` is not a valid conflict rule
		yield* ctx.schedule('nightly', {}, { key: 'k', conflict: 'latest' });
		// @ts-expect-error `ctx.schedule` returns `void`, not a RunHandle
		const handle: { id: string } = yield* ctx.schedule('nightly', {});
		void handle;

		if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'time') {
			// @ts-expect-error `due_soon` was not declared on this automation
			if (ctx.trigger.field === 'due_soon') void ctx.trigger.records;
			if (ctx.trigger.field === 'placed_at') {
				// @ts-expect-error `placed_at` only declared `'30min'`, not `'-14d'`
				const wrong: '-14d' = ctx.trigger.offset;
				void wrong;
			}
			// @ts-expect-error records are `orders`, not `customers`
			const bad: readonly Id<'customers'>[] = ctx.trigger.records;
			void bad;
		}
		// @ts-expect-error nothing here starts on a write
		if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'write') void ctx.trigger.changes;
	}
});

automation({
	description: 'Automatic starts have no caller to supply a required input',
	policies: ['sales_rep'],
	input: { title: { kind: 'text' } },
	// @ts-expect-error automatic starts must accept an empty input
	on: [{ cron: '@daily' }],
	run: function* () {}
});

automation({
	description: 'Automatic starts accept defaults',
	policies: ['sales_rep'],
	input: { title: { kind: 'text', default: 'Today' } },
	on: [{ cron: '@daily' }],
	run: function* (input, ctx) {
		void input.title.toLowerCase();
		if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'effect') void ctx.trigger.records;
	}
});
