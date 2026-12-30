// Live views follow a commit by the columns their statements read, on PGlite. A commit no view reads costs the database
// nothing; one that moves rows in or out of views whose scope JavaScript cannot judge costs one statement, however many
// people watch; a delivery moves a view filtered on `$sync` by its record's state, its count included, without reading
// the view; and whatever the commits, every view holds what a fresh read answers.
// The commits are drawn from a fixed seed: draw (or replay) another with LIVE_SEED=<n>.
import { expect, layer } from '@effect/vitest';
import { Context, Deferred, Effect, Layer, Queue, Schema, Stream } from 'effect';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { Captured as CapturedRow, capturedFields } from '../src/engine/db/captured.ts';
import { Live, Reads, type LiveView } from '../src/engine/services.ts';
import { lower_read } from '../src/engine/query/engine.ts';
import { bindingsAt } from '../src/engine/query/reader.ts';
import { patched } from '../src/page/fuselage.ts';
import type { Authority, Captured } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import type { Frame } from '../src/protocol/wire.ts';
import type { Json } from '../src/decl/values.ts';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const exposed = {
	queries: {
		default: {
			tasks: { fields: 'all' },
			'tasks.project': { fields: 'all' },
			'tasks.parent': { fields: 'all' }
		}
	},
	create: { columns: { tasks: ['title', 'note', 'rank', 'done', 'project', 'parent'] } },
	update: { columns: { tasks: ['title', 'note', 'rank', 'done', 'project', 'parent'] } },
	delete: {}
} as const;
/**
 * Projects owned by a person; tasks under them, each perhaps under a parent task. A member reads the tasks of the projects
 * they own: across a relation.
 */
const manifest: EngineManifest = {
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		projects: {
			description: 'A project',
			record_label: 'record.name',
			fields: { name: { kind: 'text' }, owner: { kind: 'text' } }
		},
		tasks: {
			description: 'A task',
			record_label: 'record.title',
			fields: {
				title: { kind: 'text' },
				note: { kind: 'text', optional: true },
				rank: { kind: 'int' },
				done: { kind: 'bool', default: false }
			}
		}
	},
	relationships: {
		'tasks.project': { to: 'projects', inverse: 'tasks' },
		'tasks.parent': { to: 'tasks', inverse: 'children', optional: true, on_delete: 'set_null' }
	},
	exposures: {
		projects: {
			queries: { default: { projects: { fields: 'all' } } },
			create: { columns: { projects: ['name', 'owner'] } },
			update: { columns: { projects: ['name', 'owner'] } }
		},
		tasks: exposed
	},
	policies: {
		member: {
			audience: 'member',
			description: 'Reads the tasks of the projects they own',
			grants: {
				projects: { queries: { default: {} } },
				tasks: {
					queries: {
						default: {
							scopes: { tasks: { project: { is: { owner: { eq: { var: 'actor.id' } } } } } }
						}
					}
				}
			}
		}
	},
	integrations: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} },
	needs: []
};
/** The same workspace whose tasks a sync writes to a mail system: each change of a task queues its delivery. */
const synced: EngineManifest = {
	...manifest,
	exposures: {
		...manifest.exposures,
		tasks: { ...exposed, syncs: { mail: { with: 'mail', write: true } } }
	},
	integrations: {
		mail: { description: 'Mail', driver: 'http', http: { base_url: 'https://mail.test' } }
	}
};
/** The mail system's one connection. */
const MAIL = '01990000-0000-7000-8000-000000000001';
/** An ad hoc manifest's acts: no generated callable names type them. */
const acts = (input: Readonly<Record<string, Json>>) => input;
const Targets = Schema.Struct({
	rows: Schema.Array(Schema.Struct({ id: Schema.String, revision: Schema.Number }))
});
/** Each created row's own name, so its id is found again. */
let named = 0;

const fixture = (manifest: EngineManifest) =>
	Effect.gen(function* () {
		let statements = 0;
		/** What the hub asked of the database in the last flush, statement by statement. */
		const asked: string[] = [];
		const inner = Context.get(yield* Layer.build(TestDb.layer(manifest)), TenantDb);
		const counted = TenantDb.typed({
			read: (batch) =>
				Effect.suspend(() => {
					statements += batch.length;
					asked.push(...batch.map(({ text }) => text));
					return inner.read(batch);
				}),
			write: inner.write,
			transaction: inner.transaction
		});
		const context = yield* Layer.build(
			TestWorkspace.layer({
				manifest,
				now: NOW,
				seed: 'none',
				db: Layer.succeed(TenantDb, counted)
			})
		);
		const t = Context.get(context, TestWorkspace),
			live = Context.get(context, Live),
			reads = Context.get(context, Reads);
		const admin = yield* t.as(t.admin);
		// a synced workspace's one mail connection: each change of a task queues its delivery
		if (Object.keys(manifest.integrations).length > 0)
			yield* inner.write({
				text: `INSERT INTO sys_integration (id, integration, name, active) VALUES ($1, 'mail', 'Mail', true)`,
				params: [MAIL]
			});
		// a commit reaches the lane when the test publishes it: what the lane then reads is the hub's alone
		const held: (readonly Captured[])[] = [];
		const publish = live.publish;
		const own = { configurable: true, writable: true };
		Object.defineProperty(live, 'publish', {
			...own,
			value: (captured: readonly Captured[]) => {
				held.push(captured);
				return 0;
			}
		});
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => Object.defineProperty(live, 'publish', { ...own, value: publish }))
		);

		type Watcher = {
			readonly authority: Authority;
			readonly conn: string;
			readonly views: Map<
				string,
				{ readonly read: LiveView['read']; readonly kind: 'page' | 'get'; image: Json | undefined }
			>;
			readonly frames: Frame[];
			readonly received: Queue.Queue<Frame>;
		};
		const watchers: Watcher[] = [];
		const watch = (authority: Authority) =>
			Effect.gen(function* () {
				const views: Watcher['views'] = new Map(),
					frames: Frame[] = [],
					received = yield* Queue.unbounded<Frame>(),
					hello = yield* Deferred.make<string>();
				yield* live.connect(authority).pipe(
					Stream.runForEach((frame) =>
						Effect.gen(function* () {
							frames.push(frame);
							if (frame.t === 'hello') yield* Deferred.succeed(hello, frame.conn);
							const view = 'view' in frame ? views.get(frame.view) : undefined;
							if (view !== undefined && frame.t === 'answer') view.image = frame.value;
							if (view !== undefined && frame.t === 'delta')
								view.image = patched(view.image, frame.ops, view.kind);
							yield* Queue.offer(received, frame);
						})
					),
					Effect.forkScoped
				);
				const watcher: Watcher = {
					authority,
					conn: yield* Deferred.await(hello),
					views,
					frames,
					received
				};
				watchers.push(watcher);
				yield* Effect.addFinalizer(() =>
					Effect.sync(() => void watchers.splice(watchers.indexOf(watcher), 1))
				);
				return watcher;
			});
		/** Every frame the lane has sent a watcher so far has reached it. */
		const heard = (w: Watcher) =>
			Effect.gen(function* () {
				const v = yield* live.v;
				yield* live.reached(w.authority);
				while (!w.frames.some((frame) => 'v' in frame && frame.v >= v))
					yield* Queue.take(w.received);
			});
		const register = (w: Watcher, view: string, m: 'view' | 'get', args: readonly Json[]) =>
			Effect.gen(function* () {
				const read = yield* lower_read(manifest, m, args);
				w.views.set(view, { read, kind: m === 'get' ? 'get' : 'page', image: undefined });
				yield* live.register(w.conn, view, { read });
				yield* heard(w);
			});
		/** Publishes what was committed since the last flush (its first `commits` alone); the statements the hub asked for it. */
		const flushing = (commits?: number) =>
			Effect.gen(function* () {
				yield* t.settled();
				statements = 0;
				asked.length = 0;
				for (const captured of held.splice(0, commits ?? held.length)) publish(captured);
				yield* live.settled;
				const count = statements;
				for (const w of watchers) yield* heard(w);
				return count;
			});
		const flush = flushing();
		/** Each view of each watcher holds what a fresh read by its reader answers now: one read of all its views. */
		const fresh = Effect.gen(function* () {
			for (const w of watchers) {
				const views = [...w.views];
				const answers = yield* reads.run(
					views.map(([, view]) => view.read),
					{ as: 'caller', authority: w.authority },
					bindingsAt(Date.now(), 'UTC')
				);
				for (const [i, [name, view]] of views.entries())
					expect(
						view.image,
						`${name} of ${w.authority.actor.kind === 'member' ? w.authority.actor.id : 'someone'}`
					).toEqual(answers[i]);
			}
		});
		/** Creates the rows, each named afresh; their ids, in order. */
		const create = (
			model: 'projects' | 'tasks',
			rows: readonly { readonly [field: string]: Json }[]
		) =>
			Effect.gen(function* () {
				const field = model === 'projects' ? 'name' : 'title';
				const names = rows.map(() => `${model} ${named++}`);
				yield* admin.wire_act(
					acts({ [`${model}.create`]: rows.map((row, i) => ({ ...row, [field]: names[i] ?? '' })) })
				);
				const answer = yield* admin.wire_query({
					[model]: {
						where: { [field]: { in: names } },
						fields: [field, 'revision'],
						limit: names.length
					}
				});
				const found = Schema.decodeUnknownSync(
					Schema.Struct({ rows: Schema.Array(Schema.Record(Schema.String, Schema.Json)) })
				)(answer[model]).rows;
				return names.map((name) => {
					const id = found.find((row) => row[field] === name)?.['id'];
					if (typeof id !== 'string') throw new Error(`no ${model} named ${name}`);
					return id;
				});
			});
		const target = (model: 'projects' | 'tasks', id: string) =>
			Effect.gen(function* () {
				const answer = yield* admin.wire_query({
					[model]: { where: { id: { eq: id } }, fields: ['revision'], limit: 1 }
				});
				const [row] = Schema.decodeUnknownSync(Targets)(answer[model]).rows;
				if (row === undefined) return yield* Effect.die(`no ${model} ${id}`);
				return row;
			});
		const update = (
			model: 'projects' | 'tasks',
			id: string,
			set: { readonly [field: string]: Json }
		) =>
			Effect.flatMap(target(model, id), (row) =>
				admin.wire_act(acts({ [`${model}.update`]: [{ target: row, set }] }))
			);
		const remove = (id: string) =>
			Effect.flatMap(target('tasks', id), (row) =>
				admin.wire_act(acts({ 'tasks.delete': [{ target: row }] }))
			);
		/** A member who owns one project. */
		const member = Effect.gen(function* () {
			const authority = (yield* t.as(t.member(['member']))).authority;
			const id = authority.actor.kind === 'member' ? authority.actor.id : 'none';
			const [project] = yield* create('projects', [{ owner: id }]);
			if (project === undefined) return yield* Effect.die('no project');
			return { authority, project };
		});
		/**
		 * The deliverer's commit for a task's latest delivery: claimed (`sending`), refused for good (`dead`, `failed`),
		 * acknowledged (`acked`, retiring the older ones it supersedes, as `write.ts` settles it) or retired by an operator.
		 */
		const deliver = (task: string, to: 'sending' | 'dead' | 'failed' | 'acked' | 'retired') =>
			Effect.gen(function* () {
				const latest = `SELECT id FROM sys_outbox WHERE record = $1 ORDER BY seq DESC LIMIT 1`;
				const set =
					to === 'sending'
						? `status = 'sending', attempts = o.attempts + 1`
						: to === 'acked'
							? `status = 'acked', error = NULL, acked_at = $2::timestamptz`
							: to === 'retired'
								? `status = 'skipped', error = '{"message":"Retired","retired":true}'::jsonb`
								: `status = '${to}', error = '{"message":"Refused"}'::jsonb`;
				const statements = [
					`UPDATE sys_outbox o SET ${set} WHERE o.id = (${latest}) RETURNING ${capturedFields("'sys_outbox'")}`,
					...(to === 'acked'
						? [
								`UPDATE sys_outbox o SET status = 'skipped', error = '{"message":"A newer change has already been delivered."}'::jsonb
						WHERE o.record = $1 AND o.id <> (${latest}) AND o.status IN ('queued', 'sending', 'dead') RETURNING ${capturedFields("'sys_outbox'")}`
							]
						: [])
				];
				const rows: Captured[] = [];
				for (const [i, text] of statements.entries()) {
					const { rows: found } = yield* inner.write({
						text,
						params: to === 'acked' && i === 0 ? [task, NOW] : [task]
					});
					rows.push(...Schema.decodeUnknownSync(Schema.Array(CapturedRow))(found));
				}
				if (rows.length > 0) held.push(rows);
			});
		return {
			t,
			admin,
			watch,
			register,
			flush,
			flushing,
			asked,
			fresh,
			create,
			update,
			remove,
			deliver,
			member
		};
	});
class Fixture extends Context.Service<Fixture, Effect.Success<ReturnType<typeof fixture>>>()(
	'test/LiveRelevance'
) {}

/** The page a member watches: their tasks, highest rank first, and how many there are. */
const tasks = [
	{
		tasks: { fields: ['title', 'rank', 'done', 'project'], order_by: [{ rank: 'desc' }], limit: 50 }
	}
];

layer(Layer.effect(Fixture, fixture(manifest)), { excludeTestServices: true })(
	'live views by the columns they read',
	(it) => {
		it.effect(
			'N watchers: a commit no view reads asks nothing; one moving a row out of every view JavaScript cannot judge asks one statement',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const f = yield* Fixture;
						const nobody = yield* f.create('projects', [{ owner: 'nobody' }]);
						for (const n of [1, 6]) {
							const people = yield* Effect.forEach(Array.from({ length: n }), () => f.member);
							const ids = yield* f.create(
								'tasks',
								people.flatMap(({ project }) => [
									{ rank: 2, project },
									{ rank: 1, project }
								])
							);
							const moved = ids[0];
							if (moved === undefined) return yield* Effect.die('no task');
							for (const person of people)
								yield* f.register(yield* f.watch(person.authority), 'tasks', 'view', tasks);
							yield* f.flush;
							// a column no view reads
							yield* f.update('tasks', moved, { note: 'seen' });
							expect(yield* f.flush, `${n} watchers, an unread column`).toBe(0);
							// a column the views show and nothing decides: patched from the commit's image
							yield* f.update('tasks', moved, { title: 'renamed' });
							expect(yield* f.flush, `${n} watchers, a shown column`).toBe(0);
							// the scope crosses to the project: one statement judges every watcher's view
							yield* f.update('tasks', moved, { project: nobody[0] ?? null });
							expect(yield* f.flush, `${n} watchers, a row leaving a view`).toBe(1);
							yield* f.fresh;
						}
					})
				)
		);

		const SEED = Number(process.env['LIVE_SEED'] ?? 1);
		const upTo = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }));
		/**
		 * One commit: a task created, renamed (a shown column, and its children's parent layer), edited (an unread column, its
		 * filter), ranked (its order), moved (its scope), given a parent or deleted; or a project renamed (a layer) or handed to
		 * another owner (the scope of every task under it).
		 */
		const Op = Schema.Union([
			Schema.Struct({
				op: Schema.Literal('create'),
				project: upTo(1),
				rank: upTo(5),
				parent: upTo(9)
			}),
			Schema.Struct({ op: Schema.Literal('rename'), task: upTo(9) }),
			Schema.Struct({
				op: Schema.Literal('edit'),
				field: Schema.Literals(['note', 'done']),
				task: upTo(9)
			}),
			Schema.Struct({ op: Schema.Literal('rank'), task: upTo(9), rank: upTo(5) }),
			Schema.Struct({ op: Schema.Literal('move'), task: upTo(9), project: upTo(1) }),
			Schema.Struct({ op: Schema.Literal('adopt'), task: upTo(9), parent: upTo(9) }),
			Schema.Struct({ op: Schema.Literal('delete'), task: upTo(9) }),
			Schema.Struct({ op: Schema.Literal('name'), project: upTo(1) }),
			Schema.Struct({ op: Schema.Literal('reown'), project: upTo(1) })
		]);
		it.effect.prop(
			'any commits: every view of every reader holds what a fresh read answers',
			{ ops: Schema.Array(Op).check(Schema.isBetweenLength(1, 8)) },
			({ ops }) =>
				Effect.scoped(
					Effect.gen(function* () {
						const f = yield* Fixture;
						const one = yield* f.member;
						const projects = [one.project, ...(yield* f.create('projects', [{ owner: 'nobody' }]))];
						const owner = one.authority.actor.kind === 'member' ? one.authority.actor.id : 'nobody';
						const live = yield* f.create(
							'tasks',
							projects.map((project, i) => ({ rank: i, project }))
						);
						const [watched, other] = live;
						if (watched === undefined || other === undefined) return yield* Effect.die('no task');
						// each the other's parent: a title edit of either shows in the other's layer
						yield* f.update('tasks', watched, { parent: other });
						yield* f.update('tasks', other, { parent: watched });
						// a reader whose scope JavaScript cannot judge (the probe does), and one who reads every row
						for (const authority of [one.authority, f.admin.authority]) {
							const w = yield* f.watch(authority);
							yield* f.register(w, 'tasks', 'view', tasks);
							// a filter, and layers: the project, and the parent task, of the model itself
							yield* f.register(w, 'open', 'view', [
								{
									tasks: {
										where: { done: { eq: false } },
										fields: ['title', 'rank'],
										project: { fields: ['name'] },
										parent: { fields: ['title'] },
										limit: 50
									}
								}
							]);
							// ordered by text too, which only the store places
							yield* f.register(w, 'ranked', 'view', [
								{
									tasks: {
										fields: ['title'],
										order_by: [{ rank: 'desc' }, { title: 'asc' }],
										limit: 50
									}
								}
							]);
							// a search in an order of its own: its total counts the rows its words find, never those its filter alone keeps
							yield* f.register(w, 'found', 'view', [
								{
									tasks: {
										search: 'edited',
										fields: ['title'],
										order_by: [{ rank: 'asc' }],
										limit: 50
									}
								}
							]);
							yield* f.register(w, 'one', 'get', [
								'tasks',
								watched,
								{ fields: ['title', 'done'], parent: { fields: ['title'] } }
							]);
						}
						yield* f.flush;
						const at = (i: number) => live[i % live.length];
						for (const [n, op] of ops.entries()) {
							switch (op.op) {
								case 'create':
									live.push(
										...(yield* f.create('tasks', [
											{
												rank: op.rank,
												project: projects[op.project] ?? null,
												parent: at(op.parent) ?? null
											}
										]))
									);
									break;
								case 'name':
								case 'reown': {
									const project = projects[op.project];
									if (project !== undefined)
										yield* f.update(
											'projects',
											project,
											op.op === 'name'
												? { name: `renamed ${n}` }
												: { owner: n % 2 === 0 ? 'nobody' : owner }
										);
									break;
								}
								case 'delete': {
									const task = at(op.task);
									if (task === undefined || task === watched) break;
									yield* f.remove(task);
									live.splice(live.indexOf(task), 1);
									break;
								}
								case 'rename': {
									const task = at(op.task);
									if (task !== undefined) yield* f.update('tasks', task, { title: `edited ${n}` });
									break;
								}
								case 'edit': {
									const task = at(op.task);
									if (task !== undefined)
										yield* f.update(
											'tasks',
											task,
											op.field === 'note' ? { note: `${n}` } : { done: n % 2 === 0 }
										);
									break;
								}
								case 'rank': {
									const task = at(op.task);
									if (task !== undefined) yield* f.update('tasks', task, { rank: op.rank });
									break;
								}
								case 'move': {
									const task = at(op.task);
									if (task !== undefined)
										yield* f.update('tasks', task, { project: projects[op.project] ?? null });
									break;
								}
								case 'adopt': {
									const task = at(op.task),
										parent = at(op.parent);
									if (task !== undefined)
										yield* f.update('tasks', task, {
											parent: parent === task ? null : (parent ?? null)
										});
									break;
								}
							}
							yield* f.flush;
							yield* f.fresh;
						}
					})
				),
			{ arbitrary: { runs: 10, seed: SEED } }
		);
	}
);

/** A task's state with the mail sync, as a filter tests it. */
const state = (status: 'failed' | 'pending' | 'ok') => ({
	$sync: { mail: { status: { eq: status } } }
});
/** What a person watches of the synced tasks: how many are refused and waiting, those to follow up, and a list of them. */
const watched = {
	refused: [{ tasks: { where: state('failed'), aggregate: { count: true } } }],
	waiting: [{ tasks: { where: state('pending'), aggregate: { count: true } } }],
	followUp: [
		{
			tasks: {
				where: { done: { eq: false }, or: [{ note: { is_null: true } }, state('failed')] },
				aggregate: { count: true }
			}
		}
	],
	listed: [
		{
			tasks: {
				where: { or: [{ done: { eq: true } }, state('failed')] },
				fields: ['title', 'rank', 'done'],
				order_by: [{ rank: 'desc' }],
				limit: 50
			}
		}
	],
	tasks
} as const;
/** A count read again: the aggregate's own column. */
const recounted = (asked: readonly string[]) => asked.filter((text) => text.includes('AS "count"'));

layer(Layer.effect(Fixture, fixture(synced)), { excludeTestServices: true })(
	'live views filtered on `$sync`',
	(it) => {
		it.effect(
			'an edit that queues a delivery, and a delivery that fails or settles, move each count without reading it again',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const f = yield* Fixture;
						const one = yield* f.member;
						const [task] = yield* f.create('tasks', [
							{ rank: 1, project: one.project, note: 'set' }
						]);
						if (task === undefined) return yield* Effect.die('no task');
						const watchers = [yield* f.watch(one.authority), yield* f.watch(f.admin.authority)];
						for (const w of watchers)
							for (const [name, args] of Object.entries(watched))
								yield* f.register(w, name, 'view', args);
						yield* f.flush;
						const counts = () =>
							watchers.map((w) =>
								Object.fromEntries(
									(['refused', 'waiting', 'followUp'] as const).map((name) => {
										const image = w.views.get(name)?.image;
										return [
											name,
											Schema.decodeUnknownSync(
												Schema.Struct({ tasks: Schema.Struct({ count: Schema.Number }) })
											)(image).tasks.count
										];
									})
								)
							);
						const both = (refused: number, waiting: number, followUp: number) => [
							{ refused, waiting, followUp },
							{ refused, waiting, followUp }
						];
						// the task as created waits for its delivery
						expect(counts()).toEqual(both(0, 1, 0));
						// its delivery is refused: refused and to follow up, one more each
						yield* f.deliver(task, 'dead');
						yield* f.flush;
						expect(recounted(f.asked), 'a count read again').toEqual([]);
						expect(counts()).toEqual(both(1, 0, 1));
						yield* f.fresh;
						// an edit queues its next delivery, in the same commit: waiting again, no longer refused
						yield* f.update('tasks', task, { note: 'edited' });
						yield* f.flush;
						expect(recounted(f.asked), 'a count read again').toEqual([]);
						expect(counts()).toEqual(both(0, 1, 0));
						yield* f.fresh;
						// that delivery fails, then a retry settles it
						yield* f.deliver(task, 'failed');
						yield* f.flush;
						expect(counts()).toEqual(both(1, 0, 1));
						yield* f.deliver(task, 'acked');
						yield* f.flush;
						expect(recounted(f.asked), 'a count read again').toEqual([]);
						expect(counts()).toEqual(both(0, 0, 0));
						yield* f.fresh;
					})
				)
		);

		it.effect('a commit the statement saw before the lane routed it reads its views again', () =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* Fixture;
					const one = yield* f.member;
					const [task] = yield* f.create('tasks', [{ rank: 1, project: one.project, note: 'set' }]);
					if (task === undefined) return yield* Effect.die('no task');
					const w = yield* f.watch(one.authority);
					for (const [name, args] of Object.entries(watched))
						yield* f.register(w, name, 'view', args);
					yield* f.flush;
					// the delivery is claimed and refused; the edit queues the next one before the refusal reaches the lane
					yield* f.deliver(task, 'sending');
					yield* f.deliver(task, 'dead');
					yield* f.update('tasks', task, { note: 'edited' });
					yield* f.flushing(2);
					yield* f.flush;
					yield* f.fresh;
					expect(recounted(f.asked).length, 'the counts read again').toBeGreaterThan(0);
				})
			)
		);

		const SEED = Number(process.env['LIVE_SEED'] ?? 1);
		const upTo = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }));
		/**
		 * One commit: a task created, edited, moved to another project or deleted (each queuing its delivery), or its latest
		 * delivery claimed, refused (`dead`, `failed`), acknowledged or retired; `held` keeps it from the lane until the next
		 * commit's flush, and `late` routes only the first of those, then the rest.
		 */
		const Op = Schema.Struct({
			op: Schema.Literals([
				'create',
				'note',
				'done',
				'move',
				'delete',
				'sending',
				'dead',
				'failed',
				'acked',
				'retired'
			]),
			task: upTo(9),
			project: upTo(1),
			rank: upTo(5),
			held: Schema.Boolean,
			late: Schema.Boolean
		});
		it.effect.prop(
			'any commits and deliveries: every view of every reader, `$sync` filters and counts included, holds what a fresh read answers',
			{ ops: Schema.Array(Op).check(Schema.isBetweenLength(1, 10)) },
			({ ops }) =>
				Effect.scoped(
					Effect.gen(function* () {
						const f = yield* Fixture;
						const one = yield* f.member;
						const projects = [one.project, ...(yield* f.create('projects', [{ owner: 'nobody' }]))];
						const live = yield* f.create(
							'tasks',
							projects.map((project, i) => ({ rank: i, project, note: i === 0 ? null : 'set' }))
						);
						// a reader whose scope JavaScript cannot judge (the probe does), and one who reads every row
						for (const authority of [one.authority, f.admin.authority]) {
							const w = yield* f.watch(authority);
							for (const [name, args] of Object.entries(watched))
								yield* f.register(w, name, 'view', args);
						}
						yield* f.flush;
						const at = (i: number) => live[i % live.length];
						for (const [n, op] of ops.entries()) {
							const task = at(op.task);
							switch (op.op) {
								case 'create':
									live.push(
										...(yield* f.create('tasks', [
											{
												rank: op.rank,
												project: projects[op.project] ?? null,
												note: op.rank % 2 === 0 ? null : 'set'
											}
										]))
									);
									break;
								case 'note':
									if (task !== undefined)
										yield* f.update('tasks', task, { note: n % 3 === 0 ? null : `edited ${n}` });
									break;
								case 'done':
									if (task !== undefined) yield* f.update('tasks', task, { done: n % 2 === 0 });
									break;
								case 'move':
									if (task !== undefined)
										yield* f.update('tasks', task, { project: projects[op.project] ?? null });
									break;
								case 'delete':
									if (task !== undefined && live.length > 1) {
										yield* f.remove(task);
										live.splice(live.indexOf(task), 1);
									}
									break;
								default:
									if (task !== undefined) yield* f.deliver(task, op.op);
							}
							if (op.held && n < ops.length - 1) continue;
							if (op.late) yield* f.flushing(1);
							yield* f.flush;
							yield* f.fresh;
						}
					})
				),
			{ arbitrary: { runs: 10, seed: SEED } }
		);
	}
);
