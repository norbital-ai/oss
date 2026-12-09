// The permission benchmark: what a read that asks for its rows' permissions (`WireRead.permissions`) costs the reads
// around it. One in-process workspace through the test kit (PGlite, so every statement and guest run shares one thread:
// the worst case for interference) and its real routes: `/live` opened as a page opens it, its frames timed as they
// arrive. Each scenario runs with the option (`on`), without it (`off`) and without it again (`off'`), in turn and in a
// fresh order each time, so `off' − off` is the machine's own noise and `on − off` is the option's cost; `call` judges the
// same rows by a request of its own once they are in, as a page did before the option.
import { parseArgs } from 'node:util';
import * as NodeRuntime from '@effect/platform-node/NodeRuntime';
import { Context, Deferred, Effect, Layer, Runtime, Schema, Scope, Stream } from 'effect';
import { route_fixture, act_reply, q_reply, type FixtureRoute } from '../tests/support/route-fixture.ts';
import { teams_sql } from '../tests/support/teams.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { TestWorkspace, type WorkspaceServices } from '../../fuselage-cli/src/test/index.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import type { Authority } from '../src/engine/contracts.ts';
import { Frame } from '../src/protocol/schema.ts';
import type { Json } from '../src/decl/values.ts';

const ROWS = 50;
const HELD = 10;
const orders = { title: { kind: 'text' }, note: { kind: 'text', optional: true }, amount: { kind: 'decimal', scale: 2 } } as const;
const all = { outputs: { default: {} } } as const;
const manifest = {
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		regions: { description: 'A region', record_label: 'record.name', fields: { name: { kind: 'text' } } },
		staff: {
			description: 'A region’s staff',
			record_label: 'record.member',
			fields: { member: { kind: 'text' } }
		},
		accounts: { description: 'A customer', record_label: 'record.name', fields: { name: { kind: 'text' } } },
		orders: { description: 'An order', record_label: 'record.title', fields: orders },
		lines: {
			description: 'An order line',
			record_label: 'record.label',
			fields: { label: { kind: 'text' }, amount: { kind: 'decimal', scale: 2 } }
		}
	},
	relationships: {
		'staff.region': { to: 'regions', inverse: 'staff' },
		'accounts.region': { to: 'regions', inverse: 'accounts' },
		'orders.account': { to: 'accounts', inverse: 'orders' },
		'lines.order': { to: 'orders', inverse: 'lines', owned: true }
	},
	exposures: {
		regions: { outputs: { default: { regions: { fields: 'all' } } }, create: { columns: { regions: ['name'] } } },
		staff: { outputs: { default: { staff: { fields: 'all' } } }, create: { columns: { staff: ['member', 'region'] } } },
		accounts: {
			outputs: { default: { accounts: { fields: 'all' } } },
			create: { columns: { accounts: ['name', 'region'] } }
		},
		orders: {
			outputs: { default: { orders: { fields: 'all' }, 'orders.lines': { fields: 'all' } } },
			create: { columns: { orders: ['title', 'note', 'amount', 'account'], 'orders.lines': ['label', 'amount'] } },
			update: { columns: { orders: ['title', 'note', 'amount'], 'orders.lines': ['label', 'amount'] } },
			delete: {}
		},
		lines: { outputs: { default: { lines: { fields: 'all' } } } }
	},
	integrations: {},
	policies: {
		// every grant unconditional: no verdict, no filter
		simple: {
			description: 'Sales',
			grants: { orders: { ...all, create: {}, update: {}, delete: {} }, lines: all, accounts: all, regions: all }
		},
		// reads through three relations and a quantified child, update and delete judged by tenant code that reads, rows
		// held by open approval requests
		deep: {
			description: 'Sales, by region',
			grants: {
				orders: {
					outputs: {
						default: {
							scopes: {
								orders: {
									and: [
										{
											account: {
												is: { region: { is: { staff: { some: { member: { eq: { var: 'actor.id' } } } } } } }
											}
										},
										{ lines: { some: { amount: { gte: '1' } } } },
										{ lines: { none: { amount: { gt: '1000000' } } } }
									]
								}
							}
						}
					},
					create: { verdict: true },
					update: { verdict: true },
					delete: { verdict: true }
				},
				lines: all,
				accounts: all,
				regions: all
			}
		}
	},
	automations: {},
	mcp: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} },
	needs: []
} satisfies EngineManifest;
const GUEST = `
const judged = function* (changes, ctx) {
	const ids = changes.map((change) => change.before.id);
	const read = yield* ctx.query({ lines: { where: { order: { in: ids } }, fields: ['amount', 'order'], limit: 500 } });
	const accounts = yield* ctx.query({ accounts: { fields: ['name', 'region'], limit: 100 } });
	let total = 0;
	for (const line of read.lines.rows) total += Number(line.amount);
	return total / Math.max(1, changes.length) < 500000 && accounts.accounts.rows.length > 0
		? ctx.allow()
		: ctx.approve({ steps: [{ name: 'Finance', teams: ['finance'] }] });
};
export default { policy: { deep: { grants: { orders: {
	create: { verdict: function* (_changes, ctx) { return ctx.approve({ steps: [{ name: 'Finance', teams: ['finance'] }] }); } },
	update: { verdict: judged },
	delete: { verdict: judged }
} } } } };`;

const Written = Schema.Struct({
	records: Schema.Array(Schema.Struct({ model: Schema.String, id: Schema.String, revision: Schema.Number }))
});
/** One page's connection over the real stream: each frame with the moment it arrived. */
const page = (route: FixtureRoute, authority: Authority) =>
	Effect.gen(function* () {
		const scope = yield* Effect.scope;
		const hello = yield* Deferred.make<string>();
		const seen: { readonly frame: Frame; readonly at: number }[] = [];
		const waiting = new Set<() => void>();
		const response = yield* route.handle(authority, new Request('http://cell/__fuselage/live'));
		const body = response.body;
		if (body === null) return yield* Effect.die('the stream has no body');
		const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Frame));
		let text = '';
		yield* Stream.fromReadableStream({ evaluate: () => body, onError: String }).pipe(
			Stream.decodeText,
			Stream.runForEach((chunk) =>
				Effect.gen(function* () {
					const at = performance.now();
					text += chunk;
					const events = text.split('\n\n');
					text = events.pop() ?? '';
					for (const event of events) {
						const data = event.split('\n').find((line) => line.startsWith('data: '));
						if (data === undefined) continue;
						const frame = decode(data.slice(6));
						seen.push({ frame, at });
						if (frame.t === 'hello') yield* Deferred.succeed(hello, frame.conn);
					}
					for (const wake of waiting) wake();
				})
			),
			Effect.forkIn(scope)
		);
		const conn = yield* Deferred.await(hello);
		/** The moment `find` first holds of a frame from `from` on. */
		const when = (from: number, find: (frame: Frame) => boolean) =>
			Effect.callback<number>((resume) => {
				const look = () => {
					const found = seen.slice(from).find(({ frame }) => find(frame));
					if (found === undefined) return;
					waiting.delete(look);
					resume(Effect.succeed(found.at));
				};
				waiting.add(look);
				look();
				return Effect.sync(() => waiting.delete(look));
			});
		const post = (body: Json) =>
			route.handle(
				authority,
				new Request('http://cell/__fuselage/live', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body)
				})
			);
		return { conn, seen, when, post };
	});
type Page = Effect.Success<ReturnType<typeof page>>;

/** What a record list's page reads: its orders (the one that may ask), and five reads beside them. */
const VIEWS: Readonly<Record<string, Json>> = {
	orders: { orders: { limit: ROWS, order_by: { title: 'asc' }, lines: {} } },
	lines: { lines: { limit: 100 } },
	accounts: { accounts: { limit: 100 } },
	regions: { regions: { limit: 100 } },
	count: { orders: { aggregate: { count: true, sum: ['amount'] } } },
	recent: { orders: { order_by: { updated_at: 'desc' }, limit: 5, fields: ['title'] } }
};
let opened = 0;
/** Opens the page's views in one wave: when its orders arrived, its last rows did, and its permissions were whole. */
const open = (p: Page, asks: boolean) =>
	Effect.gen(function* () {
		const tag = `w${++opened}`;
		const from = p.seen.length,
			start = performance.now();
		yield* p.post({
			conn: p.conn,
			add: Object.entries(VIEWS).map(([name, request]) => ({
				view: `${tag}:${name}`,
				read: { m: 'query', a: [request], ...(asks && name === 'orders' ? { permissions: true } : {}) }
			}))
		}).pipe(Effect.forkScoped({ startImmediately: true }));
		const rows = yield* Effect.forEach(
			Object.keys(VIEWS),
			(name) => p.when(from, (frame) => frame.t === 'answer' && frame.view === `${tag}:${name}`),
			{ concurrency: 'unbounded' }
		);
		return {
			tag,
			orders: (rows[0] ?? 0) - start,
			wave: Math.max(...rows) - start,
			/** How long its permissions took, every row's; nothing waits on them unless it runs this. */
			judged: p
				.when(from, () => {
					const rows = new Set(
						p.seen
							.slice(from)
							.flatMap(({ frame }) =>
								frame.t === 'permissions' && frame.view === `${tag}:orders`
									? Object.keys(frame.rows['orders'] ?? {})
									: []
							)
					);
					return rows.size >= ROWS;
				})
				.pipe(Effect.map(() => performance.now() - start)),
			drop: p.post({ conn: p.conn, drop: Object.keys(VIEWS).map((name) => `${tag}:${name}`) })
		};
	});

const quantile = (values: readonly number[], q: number) => {
	const sorted = values.toSorted((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? Number.NaN;
};
const round = (n: number) => Math.round(n * 100) / 100;
const MODES = ['off', 'on', "off'", 'call'] as const;
type Mode = (typeof MODES)[number];
type Series = Record<Mode, number[]>;
const series = (): Series => ({ off: [], on: [], "off'": [], call: [] });
/** One row of the report: each mode's p50 and p95, and the paired difference to `off` (its median) beside the noise. */
const line = (s: Series) => {
	const paired = (mode: Mode) =>
		quantile(
			s[mode].map((value, i) => value - (s.off[i] ?? value)),
			0.5
		);
	return {
		off_p50: round(quantile(s.off, 0.5)),
		on_p50: round(quantile(s.on, 0.5)),
		off_p95: round(quantile(s.off, 0.95)),
		on_p95: round(quantile(s.on, 0.95)),
		on_minus_off: round(paired('on')),
		noise: round(paired("off'")),
		call_minus_off: round(paired('call'))
	};
};

const scenario = (policy: 'simple' | 'deep', samples: number) =>
	Effect.gen(function* () {
		const guest = yield* program(GUEST);
		const context: Context.Context<TestWorkspace | WorkspaceServices> = yield* Layer.build(
			TestWorkspace.layer({ manifest, guest })
		);
		const t = Context.get(context, TestWorkspace),
			route = yield* route_fixture(context);
		yield* t.db.write({ text: teams_sql({ finance: { policies: ['simple'] } }), params: [] });
		const admin = yield* t.as(t.admin);
		const seller = t.member([policy]);
		const clerk = yield* t.as(seller);
		const write = (input: Readonly<Record<string, Json>>) =>
			Effect.flatMap(admin.act(input), Schema.decodeUnknownEffect(Written));
		const region = (yield* write({ 'regions.create': [{ name: 'North' }] })).records[0]?.id ?? '';
		const colleague = t.member([policy]);
		yield* write({ 'staff.create': [seller, colleague].map(({ id }) => ({ member: id, region })) });
		const accounts = (yield* write({
			'accounts.create': Array.from({ length: 10 }, (_, i) => ({ name: `Account ${i}`, region }))
		})).records.map((row) => row.id);
		const draft = (i: number) => ({
			title: `Order ${String(i).padStart(4, '0')}`,
			amount: '10.00',
			account: accounts[i % accounts.length] ?? '',
			lines: Array.from({ length: 3 }, (_, j) => ({ label: `Line ${j}`, amount: '10.00' }))
		});
		const made = yield* write({ 'orders.create': Array.from({ length: ROWS * 4 }, (_, i) => draft(i + HELD)) });
		// the first page's first rows are held by open approval requests (the deep policy's create verdict)
		if (policy === 'deep')
			yield* Effect.forEach(Array.from({ length: HELD }, (_, i) => i), (i) =>
				act_reply(route, clerk.authority, {
					acts: { 'orders.create': [draft(i)] },
					issued_at: new Date(t.clock.now()).toISOString()
				})
			);
		const ids = made.records.filter((row) => row.model === 'orders').map((row) => row.id);
		const revisions = new Map(made.records.map((row) => [row.id, row.revision]));
		let edits = 0;
		/** An edit of a row on the page: it reaches every open view, and empties the hub's answers so the next page reads. */
		const edit = Effect.gen(function* () {
			const id = ids[edits++ % (ROWS - HELD)] ?? '';
			const written = yield* write({
				'orders.update': [{ target: { id, revision: revisions.get(id) ?? 0 }, set: { note: `Edit ${edits}` } }]
			});
			for (const row of written.records) revisions.set(row.id, row.revision);
		});
		const settle = Effect.andThen(t.settled(), Effect.sleep('15 millis')),
			/** Any moment of the time rows are judged in, and one past all of it. */
			moment = Effect.suspend(() => Effect.sleep(`${Math.round(Math.random() * 60)} millis`)),
			quiet = Effect.sleep('150 millis');
		const viewer = yield* page(route, clerk.authority),
			other = yield* page(route, (yield* t.as(colleague)).authority);
		const first = series(),
			wave = series(),
			change = series(),
			beside = series(),
			busy = series(),
			judged: number[] = [];
		for (let i = -5; i < samples; i++) {
			for (const mode of MODES.toSorted(() => Math.random() - 0.5)) {
				const asks = mode === 'on';
				const keep = (into: Series, value: number) => {
					if (i >= 0) into[mode].push(value);
				};
				// the page opens, past the last one's rate window
				t.clock.advance('2min');
				yield* edit;
				yield* settle;
				const mine = yield* open(viewer, asks);
				// as 0.0.27 judged: a call of its own, the moment the rows are in
				if (mode === 'call')
					yield* q_reply(route, clerk.authority, {
						reads: [{ m: 'query', a: [VIEWS['orders'] ?? null], permissions: true }]
					}).pipe(Effect.forkScoped({ startImmediately: true }));
				// another member's page opens while these rows are judged, at any moment of it
				yield* moment;
				const theirs = yield* open(other, false);
				keep(first, mine.orders);
				keep(wave, mine.wave);
				keep(beside, theirs.wave);
				const changed = Effect.gen(function* () {
					const from = viewer.seen.length,
						start = performance.now();
					yield* edit;
					const arrived = yield* viewer.when(
						from,
						(frame) => (frame.t === 'delta' || frame.t === 'answer') && frame.view === `${mine.tag}:orders`
					);
					return arrived - start;
				});
				// a row changes under the open page: while its rows may be judged, then with nothing else to do
				keep(busy, yield* changed);
				if (asks) {
					const took = yield* mine.judged;
					if (i >= 0) judged.push(took);
				}
				yield* quiet;
				keep(change, yield* changed);
				yield* settle;
				yield* mine.drop;
				yield* theirs.drop;
			}
		}
		return {
			[`${policy}: the list's rows`]: line(first),
			[`${policy}: every read of the page`]: line(wave),
			[`${policy}: another page's reads meanwhile`]: line(beside),
			[`${policy}: a change reaches the page meanwhile`]: line(busy),
			[`${policy}: a change reaches the page later`]: line(change),
			[`${policy}: permissions in full`]: { on_p50: round(quantile(judged, 0.5)), on_p95: round(quantile(judged, 0.95)) }
		};
	}).pipe(Effect.scoped);

export const main = (argv: readonly string[]) => {
	const { values } = parseArgs({ args: [...argv], options: { samples: { type: 'string', default: '100' } } });
	const program = Effect.gen(function* () {
		const samples = Number(values.samples);
		console.table({ ...(yield* scenario('simple', samples)), ...(yield* scenario('deep', samples)) });
	});
	// the kit pools its PGlite databases for reuse, and their timers would hold the process open past the result
	NodeRuntime.runMain(program, {
		teardown: (exit) => Runtime.defaultTeardown(exit, (code) => process.exit(code))
	});
};
