// When a workspace's runs start: the real run queue over a queue kept in memory and the host's own timer. A run starts
// when it is due whatever else runs, none starts once its generation was told to close, and no work that is removed (a
// deadline, a schedule, a whole automation switched off) loses the wake of what someone else queued meanwhile.
import * as BunCrypto from '@effect/platform-bun/BunCrypto';
import { describe, expect, it } from '@effect/vitest';
import { DbError, off, type Rows, scope_deadlines, type Sql } from '@norbital-ai/host-api';
import { Clock, Context, Deferred, Effect, Fiber, Layer, Option, PubSub, Result } from 'effect';
import { TestClock } from 'effect/testing';
import { memory_audit } from '../../fuselage-cli/src/test/audit.ts';
import { TURN_RUN } from '../src/engine/agent/turns.ts';
import { Audit, audit_shape } from '../src/engine/audit.ts';
import type { Authority } from '../src/engine/contracts.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { DELIVER } from '../src/engine/integrations/outbound.ts';
import { decode_projected_manifest, layered } from '../src/engine/manifest.ts';
import { WorkspaceNotices } from '../src/engine/notifications/workspace.ts';
import { bindingsAt } from '../src/engine/query/reader.ts';
import {
	Ai,
	Browser,
	Convert,
	Drivers,
	Files,
	Logs,
	Render,
	Transport
} from '../src/engine/ports.ts';
import { RenderGrants } from '../src/engine/render.ts';
import { setAutomationEnabled } from '../src/engine/runs/automation-control.ts';
import { disabledSql } from '../src/engine/runs/disabled.sql.ts';
import { RunHandlersLive, RunsLive } from '../src/engine/runs/index.ts';
import { scheduleVersionSql } from '../src/engine/runs/invoke.sql.ts';
import { AutomationsLive } from '../src/engine/runs/invoke.ts';
import { boot_triggers } from '../src/engine/runs/queue.ts';
import { retentionStateSql } from '../src/engine/runs/retention.sql.ts';
import {
	branchNextDueSql,
	dueGroupsSql,
	liveTimerRecordsSql
} from '../src/engine/runs/timers.sql.ts';
import {
	Activation,
	Automations,
	Callables,
	Facilities,
	Guest,
	Identity,
	Live,
	Manifest,
	Reads,
	RunEnds,
	RunHandlers,
	Runs,
	Turns,
	Wake
} from '../src/engine/services.ts';
import { committed } from '../src/engine/write/commit.ts';

const MINUTE = 60_000,
	LEASE = 30 * MINUTE,
	START = Date.parse('2026-09-25T10:00:00.000Z');
const iso = (at: number) => new Date(at).toISOString();
/** What began goes on until it waits for the clock. */
const settled = Effect.repeat(Effect.yieldNow, { times: 50 });
/** Time passes second by second, and what each second brings is done before the next. */
const pass = (ms: number) =>
	Effect.andThen(
		settled,
		Effect.forEach(
			Array.from({ length: ms / 1_000 }),
			() => Effect.andThen(TestClock.adjust(1_000), settled),
			{ discard: true }
		)
	);
const job = { policies: ['books'], input: {} };
const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {
			orders: {
				description: 'What a customer ordered',
				record_label: 'record.code',
				fields: { code: { kind: 'text' }, due: { kind: 'date', optional: true } }
			}
		},
		relationships: {},
		exposures: { orders: { queries: { default: { orders: { fields: 'all' } } } } },
		integrations: {},
		policies: { books: { audience: 'system', description: 'Keeps the books.', grants: {} } },
		automations: {
			import: { ...job, description: 'Brings in a catalogue.' },
			invoice: { ...job, description: 'Sends an invoice.' },
			tidy: {
				...job,
				description: 'Takes back an invoice that is no longer to be sent.',
				on: [{ cron: '0 * * * *' }]
			},
			cancel: { ...job, mode: 'call', description: 'Takes back an invoice, from its page.' },
			remind: {
				...job,
				description: 'Reminds of an order that is due.',
				on: [{ model: 'orders', at: 'due', time: '09:00' }]
			}
		},
		apps: {},
		custom_fields: {},
		agent: { internal: 'This workspace runs a shop.', skills: {} }
	})
);

/** One run of the queue: what it runs, how long after the start it is due, and how long its body takes. */
type Queued = { readonly automation: string; readonly due: number; readonly takes?: number };
/**
 * A workspace whose queue holds `queued` and whose host wakes it. `slow`: how long the database takes over the settings a
 * day's first wake reads, over a claim and over the records a timed run is about.
 */
const workspace = Effect.fnUntraced(function* (
	queued: readonly Queued[],
	slow: { readonly settings?: number; readonly claim?: number; readonly records?: number } = {},
	/** Queued by someone else as the host is about to be told what `tidy` left due; `cut`: and that is all `tidy` says. */
	meanwhile?: Queued & { readonly cut: boolean }
) {
	yield* TestClock.setTime(START);
	yield* boot_triggers(manifest);
	const now = Clock.currentTimeMillis;
	const waiting = ({ automation, due, takes = 0 }: Queued) => ({
		id: `${automation}@${due / MINUTE}`,
		automation,
		due: START + due,
		takes,
		state: 'queued',
		at: 0
	});
	const rows = queued.map(waiting);
	/** Each body that began, and what the host and the database were asked, in order. */
	const began: [id: string, after: number][] = [],
		told: string[] = [],
		asked: string[] = [];
	const busy = (automation: string) =>
		rows.some((row) => row.automation === automation && row.state === 'running');
	const next = () => {
		const dues = rows.flatMap((row) =>
			row.state === 'running'
				? [row.at + LEASE]
				: row.state === 'queued' && !busy(row.automation)
					? [row.due]
					: []
		);
		return dues.length === 0 ? null : iso(Math.min(...dues));
	};
	const claim = Effect.gen(function* () {
		const at = yield* now,
			runs = rows.filter((row) => {
				if (row.state !== 'queued' || row.due > at || busy(row.automation)) return false;
				Object.assign(row, { state: 'running', at });
				return true;
			});
		const answer = {
			captured: [],
			failed: [],
			stopped: [],
			more: false,
			next: next(),
			runs: runs.map(({ id, automation, due }) => ({
				id,
				automation,
				input: {},
				due_at: iso(due),
				run_key: null,
				cause: automation === 'remind' ? 'time' : 'cron',
				depth: 0,
				attempts: 1,
				leases: 0,
				actor: null,
				starter: null,
				trigger:
					automation === 'remind'
						? {
								kind: 'system',
								cause: 'time',
								model: 'orders',
								field: 'due',
								offset: '0',
								at: iso(due),
								records: ['o1']
							}
						: { kind: 'system', cause: 'cron', zone: 'UTC', at: iso(due) }
			}))
		};
		yield* Effect.sleep(slow.claim ?? 0);
		return [answer];
	});
	const ends = (state: string, { params }: Sql) => {
		for (const row of rows)
			if (params.some((value) => typeof value === 'string' && value.startsWith(`{"${row.id}"`)))
				row.state = state;
	};
	const rowsOf = (statement: Sql): Effect.Effect<Rows['rows']> => {
		const { text } = statement;
		asked.push(text);
		if (text.includes('queue_head')) return claim;
		if (text.startsWith('WITH busy AS')) return Effect.sync(() => [{ next: next() }]);
		if (text === retentionStateSql().text)
			return Effect.as(Effect.sleep(slow.settings ?? 0), [{ settings: '{}', pass: '2026-09-25' }]);
		if (text === dueGroupsSql('').text) return Effect.succeed([]);
		if (text === liveTimerRecordsSql('', 1).text)
			return Effect.as(Effect.sleep(slow.records ?? 0), [{ row_id: 'o1' }]);
		// a lease renewed, and the audit's own statements
		if (
			text.startsWith('UPDATE sys_run s SET started_at') ||
			/fuselage\.audit|fus_audit/.test(text)
		)
			return Effect.succeed([]);
		if (text.includes('interrupted AS')) {
			ends('handed back', statement);
			return Effect.succeed([{ captured: [], stopped: [] }]);
		}
		if (text.includes('done AS')) {
			ends('done', statement);
			if (!text.includes('cancelled_schedules')) return Effect.succeed([{ captured: [] }]);
			untold = true;
			return Effect.succeed([{ captured: [], next_queued: next() }]);
		}
		if (text === disabledSql().text) return Effect.succeed([{ value: '[]' }]);
		// a boot that finds an import whose host was lost once too often, and nothing else to do
		if (text.includes('AS dirty'))
			return Effect.succeed([{ dirty: true, next: next(), scope: null }]);
		if (text.includes('AS released')) {
			const failed = [{ id: 'import@0', automation: 'import', message: 'It lost its host.' }];
			return Effect.succeed([{ captured: [], next: next(), failed, stopped: [], released: [] }]);
		}
		// a cron's slot, recorded as it first writes
		if (text.includes(`'cron'::text AS cause`)) return Effect.succeed([{ captured: [], n: 1 }]);
		return Effect.die(new Error(`no answer to: ${text}`));
	};
	const answer = (statement: Sql): Effect.Effect<Rows> =>
		Effect.map(rowsOf(statement), (found) => ({ rows: found, affected: found.length }));
	const db = TenantDb.typed({
		read: (statements) => Effect.forEach(statements, answer),
		write: answer,
		transaction: ({ statements }) => Effect.forEach(statements, answer)
	});
	const body = (id: string) =>
		Effect.gen(function* () {
			began.push([id, (yield* now) - START]);
			yield* Effect.sleep(rows.find((row) => row.id === id)?.takes ?? 0);
		});
	/** `tidy` is written, and its host is still to hear of it. */
	let untold = false;
	const word = (said: string, tell: Effect.Effect<void>) =>
		Effect.gen(function* () {
			told.push(said);
			if (!untold || meanwhile === undefined) return yield* tell;
			untold = false;
			rows.push(waiting(meanwhile));
			yield* host.announce('w', iso(START + meanwhile.due));
			yield* tell;
			if (meanwhile.cut) yield* Effect.interrupt;
		});
	const queue = yield* Deferred.make<Runs['Service']>();
	const host = yield* scope_deadlines({
		wake: () => Effect.flatMap(Deferred.await(queue), ({ tick }) => tick),
		pulse: () => Effect.flatMap(Deferred.await(queue), ({ pulse }) => pulse)
	});
	/** Someone queues a run that is due now, or `later`, and tells the host. */
	const queues = (automation: string, later = 0) =>
		Effect.gen(function* () {
			const due = (yield* now) + later;
			rows.push(waiting({ automation, due: due - START }));
			yield* host.announce('w', iso(due));
		});
	const none = {};
	const services = yield* Layer.build(
		RunsLive.pipe(
			Layer.provideMerge(RunHandlersLive),
			Layer.provide(
				Layer.mergeAll(
					Layer.succeed(Manifest, layered(manifest)),
					Layer.succeed(TenantDb, db),
					Layer.succeed(Wake, {
						at: (at) => word(`at ${at}`, host.announce('w', at)),
						settle: (at) => word(`settle ${at}`, host.settle('w', at))
					}),
					Layer.mock(Live, { publish: () => 0, identityEpoch: () => 0, written: () => 0 }),
					Layer.mock(Automations, {
						invoke: ({ id, automation }, _holder, _input, job) => {
							if (automation === 'tidy')
								job?.schedules.push({
									kind: 'cancel',
									automation: 'invoice',
									key: 'k',
									version: 'v'
								});
							return Effect.as(body(id), { kind: 'ok', output: null });
						}
					}),
					Layer.mock(Drivers, { available: false }),
					Layer.mock(Logs, { write: () => Effect.void }),
					Layer.effect(Audit, audit_shape(memory_audit().port)),
					// administrators are sent what failed, which a host whose clock is a second behind has yet to reach
					Layer.mock(WorkspaceNotices, { failed: () => queues(DELIVER, 1_000) }),
					Layer.mock(Identity, none),
					Layer.mock(Callables, none),
					Layer.mock(Reads, none),
					Layer.mock(Guest, none),
					Layer.mock(Facilities, none),
					Layer.mock(Activation, {
						scope: 'w',
						epoch: '1',
						release: 'r1',
						public_url: 'https://workspace.test',
						guest: Option.none()
					}),
					Layer.mock(Ai, { models: [], maxChoices: undefined }),
					Layer.mock(Files, none),
					Layer.mock(Transport, none),
					Layer.mock(Convert, { targets: [] }),
					Layer.effect(RunEnds, PubSub.unbounded<readonly string[]>())
				).pipe(Layer.provideMerge(BunCrypto.layer))
			)
		)
	);
	const runs = Context.get(services, Runs);
	const answers = (_input: unknown, { id }: { readonly id: string }) => Effect.as(body(id), {});
	yield* Context.get(services, RunHandlers).register({ [TURN_RUN]: answers, [DELIVER]: answers });
	yield* Deferred.succeed(queue, runs);
	yield* host.announce('w', iso(START));
	return {
		runs,
		began,
		told,
		asked,
		queues,
		states: () => Object.fromEntries(rows.map(({ id, state }) => [id, state]))
	};
});

describe('a run that is due', () => {
	it.effect('starts on time while another is still going, and the host is told nothing of it', () =>
		Effect.gen(function* () {
			const { began, told, states } = yield* workspace([
				{ automation: 'import', due: 0, takes: 11 * MINUTE },
				{ automation: 'invoice', due: MINUTE },
				{ automation: 'invoice', due: 3 * MINUTE }
			]);
			yield* pass(10 * MINUTE);
			expect(began).toEqual([
				['import@0', 0],
				['invoice@1', MINUTE],
				['invoice@3', 3 * MINUTE]
			]);
			expect(told.filter((word) => word.startsWith('settle'))).toEqual([]);
			yield* pass(MINUTE);
			expect(told.at(-1)).toBe('settle null');
			expect(Object.values(states())).toEqual(['done', 'done', 'done']);
		})
	);

	it.effect('starts as it is queued, though others were queued as the wake began', () =>
		Effect.gen(function* () {
			const { began, queues } = yield* workspace(
				[{ automation: 'import', due: 0, takes: 11 * MINUTE }],
				{ settings: 500 }
			);
			yield* settled;
			yield* queues(DELIVER);
			yield* pass(2 * MINUTE);
			yield* queues('invoice');
			yield* pass(MINUTE);
			expect(began.map(([id]) => id)).toEqual(['import@0', `${DELIVER}@0`, 'invoice@2']);
			expect(began.at(-1)).toEqual(['invoice@2', 2 * MINUTE]);
		})
	);

	it.effect('waits for room where its automation runs one at a time', () =>
		Effect.gen(function* () {
			const { began } = yield* workspace([
				{ automation: 'import', due: 0, takes: 4 * MINUTE },
				{ automation: 'import', due: MINUTE }
			]);
			yield* pass(5 * MINUTE);
			expect(began).toEqual([
				['import@0', 0],
				['import@1', 4 * MINUTE]
			]);
		})
	);

	it.effect(
		'is waited for asleep: a workspace with nothing to do asks neither its host nor its database',
		() =>
			Effect.gen(function* () {
				const { began, told, asked } = yield* workspace([
					{ automation: 'invoice', due: 90 * MINUTE }
				]);
				yield* pass(MINUTE);
				expect(told).toEqual([`settle ${iso(START + 90 * MINUTE)}`]);
				const before = asked.length;
				yield* pass(88 * MINUTE);
				expect([told.length, asked.length - before]).toEqual([1, 0]);
				yield* pass(MINUTE);
				expect(began).toEqual([['invoice@90', 90 * MINUTE]]);
			})
	);
});

describe('a generation told to close', () => {
	it.effect('starts no run whose records are still read, and hands it to the next one', () =>
		Effect.gen(function* () {
			const { runs, began, states } = yield* workspace([{ automation: 'remind', due: 0 }], {
				records: 500
			});
			yield* settled;
			yield* TestClock.adjust(100);
			yield* settled;
			yield* runs.park;
			yield* pass(MINUTE);
			expect(began).toEqual([]);
			expect(states()).toEqual({ 'remind@0': 'handed back' });
		})
	);

	it.effect('starts no reply and no delivery it had just taken', () =>
		Effect.gen(function* () {
			const { runs, began, states } = yield* workspace(
				[
					{ automation: TURN_RUN, due: 0 },
					{ automation: DELIVER, due: 0 }
				],
				{ claim: 500 }
			);
			yield* settled;
			yield* TestClock.adjust(100);
			yield* settled;
			yield* runs.park;
			yield* pass(MINUTE);
			expect(began).toEqual([]);
			expect(Object.values(states())).toEqual(['handed back', 'handed back']);
		})
	);

	it.effect('waits for the automation inside, which ends as it would have', () =>
		Effect.gen(function* () {
			const { runs, began, states } = yield* workspace([
				{ automation: 'import', due: 0, takes: 2 * MINUTE },
				{ automation: 'invoice', due: MINUTE }
			]);
			yield* pass(MINUTE / 2);
			const close = yield* Effect.forkChild(Effect.andThen(runs.park, Clock.currentTimeMillis));
			yield* pass(5 * MINUTE);
			expect((yield* Fiber.join(close)) - START).toBe(2 * MINUTE);
			expect(began).toEqual([['import@0', 0]]);
			expect(states()).toEqual({ 'import@0': 'done', 'invoice@1': 'queued' });
		})
	);
});

describe('a generation as it starts', () => {
	it.effect('sends what it says of a run the last one lost', () =>
		Effect.gen(function* () {
			const { runs, began } = yield* workspace([]);
			yield* pass(MINUTE - 1_000);
			yield* runs.boot();
			yield* pass(1_000);
			expect(began).toEqual([[`${DELIVER}@1`, MINUTE]]);
		})
	);
});

describe('a run that takes back a schedule', () => {
	const later = { automation: 'invoice', due: 2 * MINUTE };
	it.effect('leaves the wake of what is queued as it ends, run by the queue', () =>
		Effect.gen(function* () {
			const { began } = yield* workspace(
				[{ automation: 'tidy', due: 0 }],
				{},
				{ ...later, cut: false }
			);
			yield* pass(3 * MINUTE);
			expect(began).toEqual([
				['tidy@0', 0],
				['invoice@2', 2 * MINUTE]
			]);
		})
	);

	it.effect('leaves it too, run by its cron, even one cut as it tells the host', () =>
		Effect.gen(function* () {
			for (const cut of [false, true]) {
				const { runs, began } = yield* workspace([], {}, { ...later, cut });
				yield* pass(1_000);
				yield* Effect.exit(runs.fire('tidy', iso(START)));
				yield* pass(3 * MINUTE);
				expect(began.at(-1), `cut: ${cut}`).toEqual(['invoice@2', 2 * MINUTE]);
			}
		})
	);
});

/** A host that keeps when it woke, and someone who queues work due at `meanwhile` as it is about to be told of `queued`. */
const listener = Effect.fnUntraced(function* (queued: string[], meanwhile: string | null) {
	const woken: string[] = [],
		told: string[] = [];
	const host = yield* scope_deadlines({
		wake: () =>
			Effect.map(Clock.currentTimeMillis, (at) => {
				woken.push(iso(at));
			}),
		pulse: () => Effect.succeed(false)
	});
	let late = meanwhile;
	const word = (said: string, tell: Effect.Effect<void>) =>
		Effect.gen(function* () {
			told.push(said);
			if (late !== null) {
				queued.push(late);
				yield* host.announce('w', late);
				late = null;
			}
			yield* tell;
		});
	return {
		woken,
		told,
		wake: {
			at: (at: string) => word(`at ${at}`, host.announce('w', at)),
			settle: (at: string | null) => word(`settle ${at}`, host.settle('w', at))
		}
	};
});

/** The switch of `remind` over a scripted workspace: whether it is off, its one timer, and the other work queued. */
const switchboard = Effect.fnUntraced(function* (
	given: { readonly off: boolean; readonly fails?: number },
	whileTold: string | null = null
) {
	yield* TestClock.setTime(START);
	yield* boot_triggers(manifest);
	const TIMER = iso(START + 60 * MINUTE),
		queued: string[] = [],
		world = { off: given.off, timer: given.off ? null : TIMER };
	let statements = 0;
	const next = () => [...queued, ...(world.timer === null ? [] : [world.timer])].toSorted()[0];
	const answer = (sent: readonly Sql[]): Effect.Effect<readonly Rows[], DbError> =>
		Effect.suspend(() => {
			if (statements++ === given.fails) return Effect.fail(DbError.make('08006', 'gone'));
			return Effect.succeed(
				sent.map(({ text }) => {
					if (text.includes('disabled_cfg AS')) {
						Object.assign(world, { off: true, timer: null });
						const row = {
							captured: [],
							stopped_ids: [],
							dropped_timers: 1,
							next_due: next() ?? null
						};
						return { rows: [row], affected: 1 };
					}
					if (text.includes('enabled_cfg AS')) world.off = false;
					if (text.includes('INSERT INTO fus_timer (')) world.timer = TIMER;
					return text.includes('enabled_cfg AS')
						? { rows: [{ captured: [], next_due: next() ?? null }], affected: 1 }
						: {
								rows: text === branchNextDueSql().text ? [{ next: next() ?? null }] : [],
								affected: 0
							};
				})
			);
		});
	const db = TenantDb.typed({
		read: answer,
		write: (statement) =>
			Effect.map(answer([statement]), ([rows]) => rows ?? { rows: [], affected: 0 }),
		transaction: (batch) => answer(batch.statements)
	});
	const { woken, wake } = yield* listener(queued, whileTold);
	const turn = (enabled: boolean) =>
		setAutomationEnabled(
			{
				manifest: layered(manifest),
				db,
				publish: () => 0,
				wake
			},
			'remind',
			enabled
		);
	return { world, woken, turn };
});

describe('an automation switched', () => {
	it.effect('off keeps the wake of work queued as the host is told', () =>
		Effect.gen(function* () {
			const at = iso(START + 2 * MINUTE),
				{ turn, woken } = yield* switchboard({ off: false }, at);
			yield* turn(false);
			yield* pass(5 * MINUTE);
			expect(woken).toEqual([at]);
		})
	);

	it.effect('on shows as on only with its timers armed, whichever statement fails', () =>
		Effect.gen(function* () {
			for (let fails = 0; fails < 4; fails++) {
				const { turn, world } = yield* switchboard({ off: true, fails });
				yield* Effect.exit(turn(true));
				expect(world.off || world.timer !== null, `statement ${fails + 1} fails`).toBe(true);
			}
			const { turn, world, woken } = yield* switchboard({ off: true });
			yield* turn(true);
			expect(world.off).toBe(false);
			yield* pass(60 * MINUTE);
			expect(woken).toEqual([world.timer]);
		})
	);
});

/** A workspace with `queued` left due once a deadline or a schedule is removed, and its host. */
const removal = Effect.fnUntraced(function* (
	queued: string[],
	meanwhile: string | null,
	unread = false
) {
	yield* TestClock.setTime(START);
	yield* boot_triggers(manifest);
	const asked: string[] = [];
	const next = () => queued.toSorted()[0] ?? null;
	const answer = ({ text }: Sql): Effect.Effect<Rows, DbError> =>
		Effect.suspend(() => {
			asked.push(text);
			if (text === branchNextDueSql().text && unread)
				return Effect.fail(DbError.make('08006', 'gone'));
			return Effect.succeed({
				rows:
					text === branchNextDueSql().text
						? [{ next: next() }]
						: text === scheduleVersionSql('').text
							? [{ version: 'v' }]
							: text.includes('cancelled_schedules')
								? [{ captured: [], next_due: next() }]
								: [],
				affected: 0
			});
		});
	const db = TenantDb.typed({
		read: (statements) => Effect.forEach(statements, answer),
		write: answer,
		transaction: ({ statements }) => Effect.forEach(statements, answer)
	});
	const { wake, woken, told } = yield* listener(queued, meanwhile);
	const ports = Layer.mergeAll(
		Layer.succeed(TenantDb, db),
		Layer.succeed(Wake, wake),
		Layer.mock(Live, { publish: () => 0, identityEpoch: () => 0, written: () => 0 }),
		Layer.mock(Drivers, { available: false })
	);
	return { asked, told, woken, ports, next };
});
/** A save that removed a deadline (`null`: it removed none), as its statement answered. */
const saved = (left: { readonly due: string | null } | null) =>
	committed({
		captured: [],
		changed_instances: [],
		next_due: null,
		...(left === null ? {} : { timer_disarmed: true, settled_due: left.due })
	});
const SOON = iso(START + 2 * MINUTE),
	LATER = iso(START + 60 * MINUTE);

describe('a save that removes a deadline', () => {
	it.effect('keeps the wake of work queued as the host is told', () =>
		Effect.gen(function* () {
			for (const queued of [[], [LATER]]) {
				const { ports, next, woken } = yield* removal(queued, SOON);
				yield* saved({ due: next() }).pipe(Effect.provide(ports));
				yield* pass(3 * MINUTE);
				expect(woken).toEqual([SOON]);
			}
		})
	);

	it.effect('has the queue look for itself when what is due cannot be read again', () =>
		Effect.gen(function* () {
			const { ports, next, woken } = yield* removal([], SOON, true);
			yield* saved({ due: next() }).pipe(Effect.provide(ports));
			yield* pass(1_000);
			expect(woken).toEqual([iso(START)]);
		})
	);

	it.effect('costs one word and one read, and one that removes none costs neither', () =>
		Effect.gen(function* () {
			const { ports, asked, told } = yield* removal([LATER], null);
			yield* saved({ due: LATER }).pipe(Effect.provide(ports));
			expect([told, asked.length]).toEqual([[`settle ${LATER}`], 1]);
			yield* saved(null).pipe(Effect.provide(ports));
			expect([told.length, asked.length]).toEqual([1, 1]);
		})
	);
});

const caller: Authority = {
	key: 'a',
	actor: {
		kind: 'member',
		id: 'u1',
		admin: true,
		email: null,
		phone: null,
		external: false,
		teams: [],
		team_path: [],
		party: null
	},
	admin: true,
	policies: [],
	models: {},
	automations: [],
	capabilities: { apps: [], syncs: [], tools: [], personal_connections: [] },
	limits: [],
	teamTree: []
};
describe('a call that takes back a schedule', () => {
	it.effect('keeps the wake of work queued as the host is told', () =>
		Effect.gen(function* () {
			const { ports, woken } = yield* removal([], SOON);
			const none = {};
			const calls = yield* Layer.build(
				AutomationsLive.pipe(
					Layer.provide(
						Layer.mergeAll(
							ports,
							Layer.succeed(Manifest, layered(manifest)),
							Layer.mock(Guest, {
								invoke: (_body, { cross }) =>
									Effect.as(cross([{ _tag: 'unschedule', automation: 'invoice', key: 'k' }]), {
										kind: 'ok',
										output: null
									})
							}),
							Layer.mock(Callables, { admitAutomation: ({ inputs }) => Effect.succeed(inputs) }),
							Layer.mock(Identity, { authority: () => Effect.succeed(caller) }),
							Browser.fromAbi(off),
							Render.fromAbi(off),
							RenderGrants.layer,
							Layer.mock(Activation, {
								scope: 'w',
								epoch: '1',
								release: 'r1',
								public_url: 'https://workspace.test',
								guest: Option.none()
							}),
							Layer.mock(Logs, { write: () => Effect.void }),
							Layer.mock(Ai, { models: [], maxChoices: undefined }),
							Layer.mock(Reads, none),
							Layer.mock(Facilities, none),
							Layer.mock(Turns, none),
							Layer.mock(Files, none)
						).pipe(Layer.provideMerge(BunCrypto.layer))
					)
				)
			);
			const answer = yield* Context.get(calls, Automations).call({
				automation: 'cancel',
				input: {},
				authority: caller,
				bindings: bindingsAt(START, 'UTC')
			});
			expect(answer).toMatchObject({ kind: 'committed' });
			yield* pass(3 * MINUTE);
			expect(woken).toEqual([SOON]);
		})
	);
});
