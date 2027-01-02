// How each thing an agent started reaches it again: once, as it ended, and through to the customer it works for. The real
// agents, turns and jobs run over tables kept in memory; the model and the channel are scripted, and a host may die.
import * as BunCrypto from '@effect/platform-bun/BunCrypto';
import { describe, expect, it } from '@effect/vitest';
import { DbError, type Rows, type Sql, uuidv7 } from '@norbital-ai/host-api';
import {
	Context,
	Deferred,
	Effect,
	Exit,
	FiberSet,
	Layer,
	PubSub,
	Result,
	Scope,
	Stream
} from 'effect';
import type { Json } from '../src/decl/values.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import type { AgentEngine } from '../src/engine/agent/config.ts';
import { agents } from '../src/engine/agent/index.ts';
import { unwatched } from '../src/engine/agent/lifecycle.kernel.ts';
import type { As } from '../src/engine/agent/schema.ts';
import { smartThrottle, THROTTLE_RUN } from '../src/engine/agent/throttle.ts';
import { runJob } from '../src/engine/agent/tools/automations.ts';
import { jobs, type JobLine } from '../src/engine/agent/tools/jobs.ts';
import { TurnsLive } from '../src/engine/agent/turns.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { envoys } from '../src/engine/envoys/index.ts';
import { decode_projected_manifest, layered } from '../src/engine/manifest.ts';
import { Ai, Drivers, Logs } from '../src/engine/ports.ts';
import { bindingsAt } from '../src/engine/query/reader.ts';
import {
	Approvals,
	Automations,
	Callables,
	Live,
	Manifest,
	Reads,
	Turns,
	Wake
} from '../src/engine/services.ts';
import { required } from './support/required.ts';

const ROOT = '0199a000-0000-7000-8000-0000000000a1';
const manifest = layered(
	Result.getOrThrow(
		decode_projected_manifest({
			workspace: { tz: 'UTC', locale: 'en' },
			models: {},
			relationships: {},
			exposures: {},
			integrations: {},
			policies: {},
			automations: {},
			apps: {},
			custom_fields: {},
			agent: { internal: 'This workspace runs a shop.', skills: {} }
		})
	)
);
const administrator = compile_authority(
	manifest,
	{
		actor: {
			kind: 'member',
			id: ROOT,
			email: null,
			phone: null,
			external: false,
			teams: [],
			team_path: [],
			admin: true,
			party: null
		},
		policies: [],
		admin: true,
		teamTree: [],
		personalMcp: false
	},
	'test'
);
/** What began goes on until it waits for something that is not there. */
const settled = Effect.repeat(Effect.yieldNow, { times: 400 });

type Run = { readonly id: string; state: string; readonly error?: string };
type Row = { [column: string]: Json };
type Tables = {
	readonly conversations: Row[];
	readonly messages: Row[];
	readonly runs: Run[];
	/** What the channel sent. */
	readonly sent: Json[];
};
const tables = (): Tables => ({ conversations: [], messages: [], runs: [], sent: [] });
const conversation = (id: string, more: Row = {}): Row => ({
	id,
	title: null,
	owner: ROOT,
	envoy: null,
	integration: null,
	thread: null,
	kind: null,
	parent: null,
	status: 'idle',
	lease_turn: null,
	model: 'default',
	plan: null,
	run: null,
	...more
});

/** The agents' statements over `t`, as `sql-statements.test.ts` has each described; any other read finds nothing. */
const statements = (t: Tables) => {
	let seq = t.messages.length;
	const json = (value: Json | undefined): Json =>
		typeof value === 'string' && /^[[{]/.test(value) ? JSON.parse(value) : (value ?? null);
	const captured = (old: Row | null, now: Row): Row => ({
		model: 'sys_conversation',
		id: required(now['id']),
		op: 'update',
		revision: 0,
		transaction: '1',
		old: old === null ? null : { ...old },
		new: { ...now },
		cause: 'direct'
	});
	return ({ text, params }: Sql): readonly Row[] => {
		/** The value of the parameter that stands after `before`. */
		const after = (before: string): Json => {
			const at = text.indexOf(before);
			const found = at < 0 ? null : /^\$(\d+)/.exec(text.slice(at + before.length));
			return found === null ? null : (params[Number(found[1]) - 1] ?? null);
		};
		const answer = (messages: readonly Row[], changes: readonly Row[] = []): readonly Row[] => [
			{ captured: [...changes], messages: messages.map((row) => ({ ...row })), due: null }
		];
		const stored = (id: Json) => t.conversations.find((row) => row['id'] === id);
		const change = (id: Json, when: (row: Row) => boolean, to: Row) => {
			const row = stored(id);
			if (row === undefined || !when(row)) return answer([]);
			const old = { ...row };
			return answer([], [captured(old, Object.assign(row, to))]);
		};
		const of = (id: Json, state?: string) =>
			t.messages.filter(
				(row) => row['conversation'] === id && (state === undefined || row['state'] === state)
			);
		const drop = (record: Json) => {
			const at = t.messages.findIndex((row) => row['id'] === record && row['state'] === 'job');
			return at >= 0 && t.messages.splice(at, 1).length > 0;
		};

		if (text.startsWith('SELECT id, title, owner')) {
			const row = stored(params[0] ?? null);
			return row === undefined ? [] : [{ ...row }];
		}
		if (text.startsWith('SELECT u.id, u.email'))
			return [
				{
					id: ROOT,
					email: null,
					phone: null,
					kind: 'staff',
					active: true,
					admin: true,
					team: null,
					party: null,
					signup: false,
					revision: 1
				}
			];
		if (
			text.startsWith('SELECT EXISTS (SELECT 1 FROM sys_conversation WHERE id = $1 AND lease_turn')
		)
			return [{ exists: stored(params[0] ?? null)?.['lease_turn'] === params[1] }];
		if (text.startsWith(`SELECT EXISTS (SELECT 1 FROM sys_message WHERE conversation = $1`))
			return [{ exists: of(params[0] ?? null, 'queued').length > 0 }];
		if (text.startsWith('WITH claimed AS'))
			return change(after('WHERE id = '), (row) => row['status'] !== 'stopped', {
				status: 'running',
				lease_turn: after('lease_turn = ')
			});
		if (text.startsWith('WITH settled AS'))
			return change(
				after('WHERE id = '),
				(row) =>
					row['status'] === 'running' &&
					row['lease_turn'] === after('AND lease_turn = ') &&
					!(text.includes('AND NOT EXISTS') && of(row['id'] ?? null, 'queued').length > 0),
				{ status: 'idle', lease_turn: null }
			);
		if (text.startsWith('WITH stopped AS'))
			return change(after('WHERE id = '), () => true, { status: 'stopped', lease_turn: null });
		if (text.includes('queue_head')) {
			const turn = after('lease_turn = '),
				taken = of(params[0] ?? null, 'queued');
			for (const row of taken)
				Object.assign(row, { state: 'consumed', turn, delivered_turn: turn, seq: ++seq });
			return answer(taken);
		}
		if (text.includes('INSERT INTO sys_message AS m (id, conversation')) {
			const record = after('DELETE FROM sys_message m WHERE id = ');
			if (record !== null && !drop(record)) return answer([]);
			const first = Number(required(/SELECT uuidv7\(\)::text, \$(\d+)/.exec(text))[1]) - 1,
				[id, role, content, said, , state, mode, as, author, meta, turn, supersedes] =
					params.slice(first);
			const row: Row = {
				id: uuidv7(),
				seq: ++seq,
				conversation: required(id),
				role: required(role),
				content: json(content),
				text: said ?? null,
				state: state ?? null,
				mode: mode ?? null,
				as: json(as),
				author: author ?? null,
				meta: json(meta),
				turn: turn ?? null,
				supersedes: supersedes ?? null,
				files: []
			};
			t.messages.push(row);
			return answer([row]);
		}
		// a job's record: dropped, turned into input as its host died, or left for the ends of its runs
		if (text.startsWith('DELETE FROM sys_message m WHERE id = $1 AND m.conversation IS NULL'))
			return drop(params[0] ?? null) ? [{ id: params[0] ?? null }] : [];
		const records = t.messages.filter((row) => row['state'] === 'job');
		const runsOf = (row: Row) => {
			const content = row['content'];
			return content !== null && typeof content === 'object' && 'runs' in content
				? content.runs
				: undefined;
		};
		if (text.startsWith("SELECT m.id, m.content->'runs'"))
			return records.flatMap(({ id = null, ...row }) => {
				const runs = runsOf(row);
				return runs === undefined ? [] : [{ id, runs }];
			});
		if (text.includes("conversation = m.content->>'conversation'")) {
			const died = records.filter((row) => runsOf(row) === undefined);
			for (const row of died) {
				const { content } = row;
				const to =
					content !== null && typeof content === 'object' && 'conversation' in content
						? content.conversation
						: null;
				Object.assign(row, { state: 'queued', conversation: to });
			}
			return answer(died);
		}
		if (text.startsWith('SELECT r.id::text AS id, r.automation, r.state')) {
			const ids = json(params[0]);
			return t.runs.flatMap(({ id, state, error = null }) =>
				!Array.isArray(ids) ||
				!ids.includes(id) ||
				state === 'running' ||
				t.messages.some(({ meta }) => JSON.stringify(meta).includes(`"run":"${id}"`))
					? []
					: [{ id, automation: 'tally', state, error, conversation: 'c' }]
			);
		}
		if (text.startsWith('SELECT c.integration, c.thread')) {
			const row = stored(params[0] ?? null);
			return [
				{
					integration: row?.['integration'] ?? null,
					thread: '65',
					definition: 'whatsapp',
					last: null
				}
			];
		}
		if (text.includes("SET direction = 'outbound'")) {
			const ready = of(params[0] ?? null).filter(
				(row) => row['role'] === 'assistant' && row['direction'] === undefined && row['text'] !== ''
			);
			for (const row of ready) {
				Object.assign(row, { direction: 'outbound' });
				t.sent.push(row['text'] ?? null);
			}
			return [{ captured: [], n: ready.length, due: null }];
		}
		if (/ AS r\b/.test(text) && text.startsWith('SELECT')) {
			const [id = null] = params,
				first = text.includes("role = 'user' ORDER BY seq LIMIT 1");
			const rows = of(id).filter((row) => row['state'] !== 'queued');
			return (first ? rows.filter((row) => row['role'] === 'user').slice(0, 1) : rows).map((r) => ({
				r: { ...r }
			}));
		}
		if (text.startsWith('SELECT jsonb_build_array(')) return [{ value: [null, null] }];
		return text.includes(' AS captured') ? answer([]) : [];
	};
};

/**
 * One generation of a workspace's agents over `t`, open with its scope. `says` is the model: what it answers, in order.
 * `before`: what happens while the database takes a statement.
 */
const host = Effect.fnUntraced(function* (
	t: Tables,
	says: string[],
	before: (text: string, params: readonly Json[]) => Effect.Effect<void> = () => Effect.void
) {
	const rows = statements(t);
	const answer = (statement: Sql): Effect.Effect<Rows> =>
		Effect.map(
			Effect.andThen(
				before(statement.text, statement.params ?? []),
				Effect.sync(() => rows(statement))
			),
			(found) => ({ rows: [...found], affected: found.length })
		);
	const db = TenantDb.typed({
		read: (batch) => Effect.forEach(batch, answer),
		write: answer,
		transaction: ({ statements: batch }) => Effect.forEach(batch, answer)
	});
	const runEnds = yield* PubSub.unbounded<readonly string[]>();
	const services = yield* Layer.build(
		Layer.mergeAll(
			TurnsLive,
			Layer.mock(Live, { publish: () => 0, identityEpoch: () => 0, written: () => 0 }),
			Layer.mock(Drivers, { available: false }),
			Layer.mock(Logs, { write: () => Effect.void }),
			Layer.mock(Wake, { at: () => Effect.void }),
			Layer.mock(Approvals, {}),
			Layer.mock(Automations, {}),
			Layer.mock(Callables, {}),
			Layer.mock(Reads, {}),
			Layer.mock(Ai, {
				maxChoices: undefined,
				models: ['default'],
				ask: Ai.noSystem1,
				catalog: Effect.succeed({
					models: [{ id: 'default', label: 'Default' }],
					default: 'default'
				}),
				infer: () =>
					Stream.suspend(() => {
						const next = says.shift();
						if (next === undefined) return Stream.die(new Error('the model was asked once more'));
						return Stream.succeed({
							_tag: 'Response',
							response: {
								content: next,
								tool_calls: [],
								finish: 'stop',
								usage: { input: 1, output: 1 }
							}
						});
					})
			})
		)
	);
	const engine: AgentEngine = {
		manifest,
		db,
		runEnds,
		live: Context.get(services, Live),
		ai: Context.get(services, Ai),
		wake: Context.get(services, Wake),
		calls: Context.get(services, Callables),
		automations: Context.get(services, Automations),
		read: Context.get(services, Reads).run,
		approvals: Context.get(services, Approvals)
	};
	const agent = yield* agents({
		engine,
		ai: engine.ai,
		bindings: Effect.succeed(bindingsAt(Date.parse('2026-09-25T10:00:00.000Z'), 'UTC'))
	}).pipe(Effect.provideContext(services));
	const turns = Context.get(services, Turns);
	yield* turns.register('Agent', agent.drain);
	const desk = yield* envoys({
		engine,
		conversations: { send: () => Effect.succeed('sent') },
		deliver: Effect.void,
		agents: agent,
		limits: { charge: () => Effect.succeed({ ok: true }) },
		announce: () => Effect.void
	});
	yield* turns.register('Envoy', desk.drain);
	return { agent, db, runEnds };
});
const as: As = { member: ROOT };
const said = (t: Tables, id: string, role: string) =>
	t.messages
		.filter((row) => row['conversation'] === id && row['role'] === role)
		.map((row) => row['text'] ?? null);

describe('what an agent started, and how it hears of its end', () => {
	it.effect('runs started at once are told of together, once', () =>
		Effect.gen(function* () {
			const ids = ['r1', 'r2', 'r3'],
				states = new Map(ids.map((id) => [id, 'running'])),
				runEnds = yield* PubSub.unbounded<readonly string[]>(),
				watched = new Set<string>(),
				late: string[] = [];
			const answer = ({ text, params = [] }: Sql): Effect.Effect<Rows> =>
				Effect.sync(() => {
					const [id] = params;
					if (!text.endsWith('FROM sys_run WHERE id = $1') || typeof id !== 'string')
						return { rows: [], affected: 0 };
					return {
						rows: [
							{
								id,
								automation: 'tally',
								cause: 'manual',
								state: states.get(id) ?? 'gone',
								due_at: '2026-09-25T10:00:00.000Z',
								alive_at: null,
								finished_at: null,
								progress: null,
								output: null,
								error: null,
								attempts: 1,
								results: [],
								actor: null,
								starter: null,
								trigger: null,
								trigger_name: null,
								input: {}
							}
						],
						affected: 1
					};
				});
			const db = TenantDb.typed({
				read: (batch) => Effect.forEach(batch, answer),
				write: answer,
				transaction: ({ statements: batch }) => Effect.forEach(batch, answer)
			});
			const turn = yield* Scope.make();
			const work = yield* jobs({
				watched,
				late: (lines) => Effect.sync(() => void late.push(...lines.map(({ text }) => text)))
			}).pipe(Scope.provide(turn));
			yield* runJob(work, { db, runEnds }, yield* administrator, 'automation.tally', ids);
			yield* settled;
			expect(ids.map(work.has)).toEqual([true, true, true]);
			// the engine hears of each end, and notes those no job here watches
			const noted: string[] = [];
			for (const id of ids) {
				states.set(id, 'succeeded');
				noted.push(...unwatched(watched, [id]));
				yield* PubSub.publish(runEnds, [id]);
				yield* settled;
			}
			expect(noted).toEqual([]);
			expect(work.take().map(({ text }) => text)).toEqual([
				'[job r1 done] automation tally 3 runs → 3 succeeded, 0 failed'
			]);
			expect([work.take(), late]).toEqual([[], []]);
		})
	);

	it.effect('a job’s record goes with its line, whoever takes that, and never before', () =>
		Effect.gen(function* () {
			const records = new Map<string, readonly string[]>(),
				late: JobLine[] = [];
			const turn = yield* Scope.make();
			const work = yield* jobs({
				late: (lines) => Effect.sync(() => void late.push(...lines)),
				record: {
					open: (job, _label, runs) =>
						Effect.sync(() => void records.set(job, runs)).pipe(Effect.as(job)),
					drop: (record) => Effect.sync(() => void records.delete(record))
				}
			}).pipe(Scope.provide(turn));
			yield* work.add('reading a', Effect.succeed('A'), { id: 'a' });
			yield* work.add('reading b', Effect.succeed('B'), { id: 'b' });
			yield* settled;
			// both have ended, and a host that died now would leave each for the next one to tell
			expect([...records.keys()]).toEqual(['a', 'b']);
			expect(yield* work.wait(['a'], 1_000)).toMatchObject({ job: 'a', result: 'A' });
			yield* settled;
			expect([...records.keys()]).toEqual(['b']);
			// the step that takes the line writes it as it drops the record it names
			expect(work.take()).toMatchObject([{ text: '[job b done] reading b: "B"', record: 'b' }]);
			yield* work.add('reading c', Effect.succeed('C'), { id: 'c' });
			yield* settled;
			yield* Scope.close(turn, Exit.void);
			expect(late).toMatchObject([{ text: '[job c done] reading c: "C"', record: 'c' }]);
		})
	);

	it.effect(
		'a job that only its host’s close cuts is the next host’s to tell, from its record',
		() =>
			Effect.gen(function* () {
				const late: JobLine[] = [],
					dropped: string[] = [];
				const service = yield* Scope.make(),
					turn = yield* Scope.make();
				const detached = yield* FiberSet.make<unknown, never>().pipe(Scope.provide(service));
				const work = yield* jobs({
					detached,
					late: (lines) => Effect.sync(() => void late.push(...lines)),
					record: {
						open: (job) => Effect.succeed(job),
						drop: (record) => Effect.sync(() => void dropped.push(record))
					}
				}).pipe(Scope.provide(turn));
				yield* work.add('reading a', Effect.never, { id: 'a', detach: true });
				yield* work.add('checking b', Effect.never, { id: 'b' });
				yield* settled;
				yield* Scope.close(turn, Exit.void);
				expect(late).toMatchObject([
					{ text: '[job b stopped] checking b: cut short before it finished', record: 'b' }
				]);
				yield* Scope.close(service, Exit.void);
				expect([late.length, dropped]).toEqual([1, []]);
			})
	);

	it.effect('the next host tells each run that had ended, once, and any other as it ends', () =>
		Effect.gen(function* () {
			const t = tables();
			t.conversations.push(conversation('c'), conversation('d'));
			t.runs.push({ id: 'over', state: 'succeeded' }, { id: 'going', state: 'running' });
			const row = (id: string, content: Json, text: string): Row => ({
				id,
				seq: 0,
				conversation: null,
				role: 'system',
				content,
				text,
				state: 'job',
				mode: 'agent',
				as,
				author: null,
				meta: { tag: 'note' },
				turn: null,
				supersedes: null,
				files: []
			});
			t.messages.push(
				{
					...row('m1', { text: 'Tally them.' }, 'Tally them.'),
					conversation: 'c',
					role: 'user',
					state: 'consumed',
					meta: null
				},
				row('j1', { conversation: 'c', runs: ['over', 'going'] }, '[job j1 died] automation tally'),
				row('j2', { conversation: 'd' }, '[job j2 died] reading a')
			);
			const { db, runEnds } = yield* host(t, ['Heard.', 'Heard.', 'Heard.']);
			yield* db.ready;
			yield* settled;
			const notes = (id: string) =>
				said(t, id, 'system').filter((text) => /^\[(run|job)/.test(String(text)));
			expect([notes('d'), said(t, 'd', 'assistant')]).toEqual([
				['[job j2 died] reading a'],
				['Heard.']
			]);
			expect([notes('c'), said(t, 'c', 'assistant')]).toEqual([
				['[run over succeeded] automation tally'],
				['Heard.']
			]);
			expect(t.messages.filter((row) => row['state'] === 'job')).toEqual([]);
			required(t.runs[1]).state = 'failed';
			yield* PubSub.publish(runEnds, ['going']);
			yield* settled;
			expect([notes('c'), said(t, 'c', 'assistant')]).toEqual([
				['[run over succeeded] automation tally', '[run going failed] automation tally'],
				['Heard.', 'Heard.']
			]);
		})
	);

	it.effect(
		'a sub-agent stopped in the moment after it finished reports its result, and that alone',
		() =>
			Effect.gen(function* () {
				const t = tables();
				t.conversations.push(
					conversation('c', { status: 'stopped' }),
					conversation('child', { parent: 'c', title: 'Look it up' })
				);
				const stopped = yield* Deferred.make<void>();
				let stop: Effect.Effect<void> = Effect.void;
				// the stop lands once the child has settled, as its own end reads its conversation
				const { agent } = yield* host(t, ['It is 42.'], (text, [id]) =>
					Effect.suspend(() => {
						const child = required(t.conversations[1]);
						if (!text.startsWith('SELECT id, title, owner') || id !== 'child') return Effect.void;
						if (child['status'] !== 'idle' || said(t, 'child', 'assistant').length === 0)
							return Effect.void;
						return Effect.andThen(stop, Deferred.await(stopped));
					})
				);
				stop = Effect.forkDetach(
					Effect.andThen(Effect.orDie(agent.stop('child')), Deferred.succeed(stopped, undefined))
				).pipe(Effect.asVoid);
				yield* agent.post({ conversation: 'child', as, text: 'Look it up.' });
				yield* agent.drain('child');
				yield* settled;
				expect(required(t.conversations[1])['status']).toBe('stopped');
				const reports = said(t, 'c', 'user');
				expect(reports).toHaveLength(1);
				expect(reports[0]).toContain('<task id="child" state="completed">');
				expect(reports[0]).toContain('It is 42.');
			})
	);

	it.effect('what background work brings an envoy’s conversation reaches the customer', () =>
		Effect.gen(function* () {
			const t = tables();
			t.conversations.push(
				conversation('c', { owner: null, integration: 'desk', thread: '65', envoy: 'e' }),
				conversation('child', { parent: 'c', title: 'Look it up' })
			);
			const { agent } = yield* host(t, ['It is 42.', 'Your quote is 42.']);
			yield* agent.post({ conversation: 'child', as, text: 'Look up the quote.' });
			yield* agent.drain('child');
			yield* settled;
			expect(said(t, 'c', 'assistant')).toEqual(['Your quote is 42.']);
			expect(t.sent).toEqual(['Your quote is 42.']);
		})
	);
});

describe('a burst of messages', () => {
	/** The throttle over one conversation: its burst as each read finds it, and what was asked of System 1 and started. */
	const throttled = Effect.fnUntraced(function* (burst: () => Effect.Effect<Row, DbError>) {
		const asked: Json[] = [],
			started: string[] = [],
			wrote: string[] = [];
		const answer = ({ text }: Sql): Effect.Effect<Rows, DbError> => {
			if (text.includes('AS earlier'))
				return Effect.map(burst(), (row) => ({ rows: [row], affected: 1 }));
			if (!text.includes(' AS captured')) return Effect.succeed({ rows: [], affected: 0 });
			wrote.push(
				text.includes('admit') || text.includes("SET state = 'queued'") ? 'release' : 'other'
			);
			return Effect.succeed({ rows: [{ captured: [], messages: [], due: null }], affected: 1 });
		};
		const services = yield* Layer.build(
			Layer.mergeAll(
				Layer.succeed(Manifest, manifest),
				Layer.succeed(
					TenantDb,
					TenantDb.typed({
						read: (batch) => Effect.forEach(batch, answer),
						write: answer,
						transaction: ({ statements: batch }) => Effect.forEach(batch, answer)
					})
				),
				Layer.mock(Live, { publish: () => 0, identityEpoch: () => 0, written: () => 0 }),
				Layer.mock(Logs, { write: () => Effect.void }),
				Layer.mock(Wake, { at: () => Effect.void }),
				Layer.mock(Turns, {
					drain: (id) =>
						Effect.sync(() => {
							started.push(id);
							return { ran: true };
						})
				}),
				Layer.mock(Ai, {
					models: [],
					maxChoices: undefined,
					ask: (request) =>
						Effect.sync(() => {
							asked.push(Object.keys(request.questions));
							return {
								cost_usd: 0,
								provider: 'test',
								answers: {
									text: {
										type: 'choice',
										choice: 'partial',
										confidence: 1,
										probabilities: { partial: 1 }
									}
								}
							};
						})
				})
			).pipe(Layer.provideMerge(BunCrypto.layer))
		);
		const throttle = yield* smartThrottle().pipe(Effect.provideContext(services));
		const run = required(throttle.handlers[THROTTLE_RUN]);
		return { decide: (held: boolean) => run({ conversation: 'c', held }), asked, started, wrote };
	});
	const burst = (run: Row | null): Row => ({
		status: 'idle',
		files: false,
		pending: [{ id: 'm1', sender: 'Ana', text: 'So about the', at: 0 }],
		earlier: [],
		run
	});

	it.effect('is not held again while the run that ends its hold is at work', () =>
		Effect.gen(function* () {
			const { decide, asked, started, wrote } = yield* throttled(() =>
				Effect.succeed(burst({ held: true, due: null }))
			);
			yield* decide(false);
			yield* settled;
			expect([asked, started, wrote]).toEqual([[], ['c'], ['release']]);
		})
	);

	it.effect('whose decision fails is released to a turn', () =>
		Effect.gen(function* () {
			const { decide, started, wrote } = yield* throttled(() =>
				Effect.fail(DbError.make('57014', 'the read was cancelled'))
			);
			expect(yield* decide(true)).toEqual({ action: 'respond', failed: true });
			yield* settled;
			expect([wrote, started]).toEqual([['release'], ['c']]);
		})
	);
});
