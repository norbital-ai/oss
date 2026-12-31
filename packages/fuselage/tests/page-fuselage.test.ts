// Browser reads and operations have one Effect contract; live answers have one Stream contract.
import {
	Cause,
	Effect,
	Deferred,
	Exit,
	Fiber,
	Layer,
	ManagedRuntime,
	Queue,
	Schema,
	Stream
} from 'effect';
import { TestClock } from 'effect/testing';
import { mount_edge } from '@norbital-ai/ui/effect';
import { describe, expect, it } from '@effect/vitest';
import { sha256_hex } from '@norbital-ai/store';
import { LiveBody } from '../src/protocol/schema.ts';
import { input_schema } from '@norbital-ai/store/kind';
import { create_fuselage } from '../src/page/fuselage.ts';
import { patched } from '../src/engine/live/patch.kernel.ts';
import type { EventSourceLike } from '../src/page/stream.ts';
import { Unavailable } from '@norbital-ai/host-api';
import { ActConflict, ActRefused, ReadFailed } from '../src/decl/errors.ts';
import { TransportFailed } from '../src/decl/errors/browser.ts';
import { ActUnknown } from '../src/decl/errors/act.ts';
import { Refusal } from '../src/decl/errors/refusal.ts';
import type { ApprovalView } from '../src/engine/approvals/approvals.ts';
import { PATHS, type Frame } from '../src/protocol/wire.ts';
import type {} from './types/registry.ts';

const page = <Row extends Schema.Struct.Fields>(row: Row) =>
	Schema.Struct({
		jobs: Schema.Struct({
			rows: Schema.Array(Schema.Struct(row)),
			next: Schema.NullOr(Schema.String),
			total: Schema.Number
		})
	});
const Amounts = page({ id: Schema.String, amount: input_schema({ kind: 'decimal', scale: 2 }) });
const Ids = page({ id: Schema.String });
const decimal = (value: unknown) => {
	if (!(typeof value === 'string')) throw new Error('Expected decimal text');
	return value;
};
const all_jobs = { read: { m: 'view', a: [{ jobs: {} }] } } as const;

const client = (
	answer: (url: string, body: unknown) => Response,
	messages?: Readonly<Record<string, string>>
) =>
	Effect.gen(function* () {
		const sent: unknown[] = [];
		const fetch: typeof globalThis.fetch = async (url, init) => {
			const request = new Request(url, init);
			const body: unknown =
				request.body === null
					? null
					: request.headers.get('content-type')?.includes('application/json')
						? await request.json()
						: await request.text();
			sent.push(body);
			return answer(new URL(request.url).pathname, body);
		};
		const fuselage = yield* create_fuselage({
			operation_outputs: { automations: {} },
			actor: null,
			policies: [],
			locale: 'en',
			...(messages ? { messages } : {}),
			base: 'https://workspace.test',
			fetch,
			uuid: () => 'k1'
		});
		return { sent, fuselage };
	});
it.effect('a page reads the policies its actor holds', () =>
	Effect.gen(function* () {
		const fuselage = yield* create_fuselage({
			operation_outputs: { automations: {} },
			actor: null,
			policies: ['sales'],
			locale: 'en',
			base: 'https://workspace.test',
			fetch: () => Promise.reject(new Error('unused'))
		});
		expect(fuselage.policies).toEqual(['sales']);
	})
);
const outcome = (answer: unknown) => () => Response.json({ outcome: answer, v: 0 });

describe('reads', () => {
	it.effect('a read carries its wire form and revives its answer when run', () =>
		Effect.gen(function* () {
			const { fuselage, sent } = yield* client(() =>
				Response.json({
					answers: [{ jobs: { rows: [{ id: 'a', amount: '1.50' }], next: null, total: 1 } }]
				})
			);
			const read = fuselage.native_query({ m: 'view', a: [{ jobs: { limit: 1 } }] }, Amounts);
			expect(read.read).toEqual({ m: 'view', a: [{ jobs: { limit: 1 } }] });
			expect('then' in read).toBe(true);
			expect(sent).toHaveLength(0);
			const answer = yield* read;
			expect(answer.jobs.rows[0]?.amount).toBeTypeOf('string');
			expect(Number(decimal(answer.jobs.rows[0]?.amount)) + 1).toBe(2.5);
			expect(sent).toHaveLength(1);
			yield* Effect.acquireRelease(
				Effect.sync(() => mount_edge(ManagedRuntime.make(Layer.empty))),
				(dispose) => Effect.promise(dispose)
			);
			const awaited = yield* Effect.promise(async () => await read);
			expect(awaited.jobs.rows[0]?.amount).toBeTypeOf('string');
			expect(sent).toHaveLength(2);
		})
	);
	it.effect('a refused read is ReadFailed; a missing transport is TransportFailed', () =>
		Effect.gen(function* () {
			const { fuselage } = yield* client(() =>
				Response.json({ error: { code: 'forbidden', message: 'No access' } }, { status: 403 })
			);
			const failure = yield* Effect.flip(
				fuselage.native_query({ m: 'view', a: [{ jobs: { limit: 1 } }] }, Amounts)
			);
			expect(failure).toBeInstanceOf(ReadFailed);
			expect(failure).toMatchObject({ code: 'forbidden' });
			const offline = yield* create_fuselage({
				operation_outputs: { automations: {} },
				actor: null,
				policies: [],
				locale: 'en',
				base: 'https://workspace.test',
				fetch: async () => {
					throw new TypeError('offline');
				}
			});
			const failedRead = yield* Effect.flip(
				offline.native_query({ m: 'view', a: [{ jobs: { where: { id: { eq: 'j1' } } } }] }, Ids)
			).pipe(Effect.forkScoped);
			yield* TestClock.adjust('2 seconds');
			expect(yield* Fiber.join(failedRead)).toBeInstanceOf(TransportFailed);
		})
	);
	it.effect('live revives answers and a refusal ends the Stream', () =>
		Effect.gen(function* () {
			let source: EventSourceLike | undefined;
			const opened = yield* Deferred.make<void>();
			const registered = yield* Deferred.make<void>();
			type Jobs = typeof Amounts.Type;
			const answered = yield* Queue.unbounded<Jobs>();
			const fuselage = yield* create_fuselage({
				operation_outputs: { automations: {} },
				actor: null,
				policies: [],
				locale: 'en',
				base: 'https://workspace.test',
				fetch: async () => {
					Deferred.doneUnsafe(registered, Effect.void);
					return Response.json({ errors: [] });
				},
				open_stream: () => {
					let handler: EventSourceLike['onmessage'] = null;
					source = {
						get onmessage() {
							return handler;
						},
						set onmessage(next) {
							handler = next;
							if (next !== null) Deferred.doneUnsafe(opened, Effect.void);
						},
						onerror: null,
						close() {}
					};
					return source;
				}
			});
			const view = fuselage.observe(all_jobs, Amounts);
			const seen: Jobs[] = [];
			const fiber = yield* Stream.runForEach(view, (answer) =>
				Effect.sync(() => {
					seen.push(answer);
					Queue.offerUnsafe(answered, answer);
				})
			).pipe(Effect.forkScoped);
			yield* Deferred.await(opened);
			const push = (frame: Frame) =>
				source?.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
			push({ t: 'hello', conn: 'c1', v: 0 });
			yield* Deferred.await(registered);
			push({
				t: 'answer',
				view: 'v1',
				v: 1,
				value: { jobs: { rows: [{ id: 'a', amount: '2' }], next: null, total: 1 } }
			});
			yield* Queue.take(answered);
			expect(seen[0]?.jobs.rows[0]?.amount).toBeTypeOf('string');
			push({ t: 'error', view: 'v1', code: 'too_large', message: 'too big' });
			const exit = yield* Fiber.await(fiber);
			const failure = Exit.isFailure(exit) && Cause.squash(exit.cause);
			expect(failure).toBeInstanceOf(ReadFailed);
			expect(failure).toMatchObject({
				code: 'too_large',
				message: 'This is too much at once. Try a smaller part.'
			});
		})
	);
	it.live('a live link a release closed comes back on the next generation', () =>
		Effect.gen(function* () {
			const opened = yield* Queue.unbounded<EventSourceLike>();
			const firstRegistration = yield* Deferred.make<void>();
			const secondRegistration = yield* Deferred.make<void>();
			const registers = [firstRegistration, secondRegistration];
			const fuselage = yield* create_fuselage({
				operation_outputs: { automations: {} },
				actor: null,
				policies: [],
				locale: 'en',
				base: 'https://workspace.test',
				fetch: async () => {
					const next = registers.find((one) => !Deferred.isDoneUnsafe(one));
					if (next !== undefined) Deferred.doneUnsafe(next, Effect.void);
					return Response.json({ errors: [] });
				},
				open_stream: () => {
					let handler: EventSourceLike['onmessage'] = null;
					const source: EventSourceLike = {
						get onmessage() {
							return handler;
						},
						set onmessage(next) {
							handler = next;
							if (next !== null) Queue.offerUnsafe(opened, source);
						},
						onerror: null,
						close() {}
					};
					return source;
				}
			});
			const states: string[] = [];
			yield* Stream.runForEach(fuselage.sync, (state) =>
				Effect.sync(() => void states.push(state))
			).pipe(Effect.forkScoped);
			yield* Stream.runDrain(fuselage.observe(all_jobs, Ids)).pipe(Effect.forkScoped);
			const push = (source: EventSourceLike, frame: Frame) =>
				source.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
			const first = yield* Queue.take(opened);
			push(first, { t: 'hello', conn: 'c1', v: 0 });
			yield* Deferred.await(firstRegistration);
			push(first, { t: 'close', release: 'r1' });
			first.onerror?.(new Event('error'));
			const second = yield* Queue.take(opened);
			expect(fuselage.closed).toBe('r1');
			push(second, { t: 'hello', conn: 'c2', v: 0 });
			// the views register again on the new connection
			yield* Deferred.await(secondRegistration);
			expect(fuselage.closed).toBeNull();
			expect(states).toContain('closed');
			expect(states.at(-1)).toBe('live');
		})
	);
	it.effect('an optimistic money update keeps the decimal text of a live row', () =>
		Effect.gen(function* () {
			let source: EventSourceLike | undefined;
			const opened = yield* Deferred.make<void>();
			const registered = yield* Deferred.make<void>();
			const reply = yield* Deferred.make<Response>();
			const answered = yield* Queue.unbounded<typeof Amounts.Type>();
			const fuselage = yield* create_fuselage({
				operation_outputs: { automations: {} },
				actor: null,
				policies: [],
				locale: 'en',
				base: 'https://workspace.test',
				fetch: async (url) => {
					if (String(url).endsWith(PATHS.act)) return Effect.runPromise(Deferred.await(reply));
					Deferred.doneUnsafe(registered, Effect.void);
					return Response.json({ errors: [] });
				},
				open_stream: () => {
					let handler: EventSourceLike['onmessage'] = null;
					source = {
						get onmessage() {
							return handler;
						},
						set onmessage(next) {
							handler = next;
							if (next !== null) Deferred.doneUnsafe(opened, Effect.void);
						},
						onerror: null,
						close() {}
					};
					return source;
				}
			});
			yield* Stream.runForEach(fuselage.observe(all_jobs, Amounts), (answer) =>
				Queue.offer(answered, answer)
			).pipe(Effect.forkScoped);
			yield* Deferred.await(opened);
			const push = (frame: Frame) =>
				source?.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
			push({ t: 'hello', conn: 'c1', v: 0 });
			yield* Deferred.await(registered);
			push({
				t: 'answer',
				view: 'v1',
				v: 1,
				value: {
					jobs: { rows: [{ id: 'a', amount: '1.50' }], next: null, total: 1 }
				}
			});
			yield* Queue.take(answered);
			const act = yield* fuselage
				.native_act({
					'jobs.update': [{ target: { id: 'a', revision: 1 }, set: { amount: '0' } }]
				})
				.pipe(Effect.forkScoped);
			const painted = yield* Queue.take(answered);
			expect(painted.jobs.rows[0]?.amount).toBeTypeOf('string');
			expect(Number(decimal(painted.jobs.rows[0]?.amount))).toBe(0);
			yield* Deferred.succeed(
				reply,
				Response.json({
					outcome: { kind: 'committed', output: { 'jobs.update': null }, records: [] },
					v: 1
				})
			);
			yield* Fiber.join(act);
		})
	);
	/** A client over one hand-driven stream; `fetch` answers every request. */
	const streamed = (fetch: typeof globalThis.fetch) =>
		Effect.gen(function* () {
			let source: EventSourceLike | undefined;
			const opened = yield* Deferred.make<void>();
			const fuselage = yield* create_fuselage({
				operation_outputs: { automations: {} },
				actor: null,
				policies: [],
				locale: 'en',
				base: 'https://workspace.test',
				fetch,
				open_stream: () => {
					let handler: EventSourceLike['onmessage'] = null;
					source = {
						get onmessage() {
							return handler;
						},
						set onmessage(next) {
							handler = next;
							if (next !== null) Deferred.doneUnsafe(opened, Effect.void);
						},
						onerror: null,
						close() {}
					};
					return source;
				}
			});
			const fiber = yield* Stream.runDrain(fuselage.observe(all_jobs, Ids)).pipe(Effect.forkScoped);
			yield* Deferred.await(opened);
			const push = (frame: Frame) =>
				source?.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
			return { fuselage, fiber, push };
		});
	it.effect('a failed live registration fails the view instead of waiting', () =>
		Effect.gen(function* () {
			const { fiber, push } = yield* streamed(async () => {
				throw new TypeError('offline');
			});
			push({ t: 'hello', conn: 'c1', v: 0 });
			yield* TestClock.adjust('2 seconds');
			const exit = yield* Fiber.await(fiber);
			expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
				_tag: 'ReadFailed',
				code: 'transport'
			});
		})
	);
	it.effect('a release closes the stream and the client says so (the shell reloads on it)', () =>
		Effect.gen(function* () {
			const { fuselage, push } = yield* streamed(async () => Response.json({ errors: [] }));
			push({ t: 'hello', conn: 'c1', v: 0 });
			push({ t: 'close', release: 'r2' });
			yield* fuselage.sync.pipe(
				Stream.takeUntil((state) => state === 'closed'),
				Stream.runDrain
			);
		})
	);
});

describe('PDF preview', () => {
	it.effect('returns PDF bytes from a lazy preview', () =>
		Effect.gen(function* () {
			const pdf = new TextEncoder().encode('%PDF');
			const { fuselage, sent } = yield* client(
				() => new Response(pdf, { headers: { 'content-type': 'application/pdf' } })
			);
			const preview = fuselage.preview_pdf({ markdown: '# Report' }, { page: 'A4' });
			expect(sent).toHaveLength(0);
			expect(yield* preview).toEqual(pdf);
			expect(sent).toEqual([
				{
					callable: 'convert.previewPdf',
					input: { source: { markdown: '# Report' }, options: { page: 'A4' } },
					issued_at: expect.any(String)
				}
			]);
		})
	);
	it.effect('reports an unavailable PDF preview as a typed failure', () =>
		Effect.gen(function* () {
			const { fuselage } = yield* client(() =>
				Response.json(
					{ error: { code: 'unavailable', message: 'No document converter is bound.' } },
					{ status: 503 }
				)
			);
			const failure = yield* Effect.flip(fuselage.preview_pdf({ markdown: '# Report' }));
			expect(failure).toBeInstanceOf(Unavailable);
			expect(failure).toMatchObject({
				facility: 'convert.previewPdf',
				reason: 'No document converter is bound.',
				message: 'This is not available right now. Wait a moment and try again.'
			});
		})
	);
});

describe('acts, starts, uploads and the session', () => {
	it.effect(
		'render authored write refusals with the viewer catalogue and keep unknown fallbacks',
		() =>
			Effect.gen(function* () {
				const failure = {
					kind: 'refused',
					code: 'refused',
					key: 'errors.stale',
					values: { record: 'A-17' },
					message: 'A-17 changed.',
					field: 'price',
					row: 3
				};
				const localized = yield* client(outcome(failure), { 'errors.stale': '{record} 已更改。' });
				const original = yield* client(outcome(failure), {});
				const write = { 'jobs.create': [{}] };
				expect(yield* Effect.flip(localized.fuselage.native_act(write))).toMatchObject({
					_tag: 'ActRefused',
					key: failure.key,
					values: failure.values,
					field: 'price',
					row: 3,
					message: 'A-17 已更改。'
				});
				expect(yield* Effect.flip(original.fuselage.native_act(write))).toMatchObject({
					message: failure.message
				});
			})
	);
	it.effect('acts are lazy and their refusal carries the field', () =>
		Effect.gen(function* () {
			const { fuselage, sent } = yield* client(
				outcome({ kind: 'refused', code: 'refused', message: 'Closed', field: 'status' })
			);
			const act = fuselage.native_act({
				'jobs.update': [{ target: { id: 'j1', revision: 1 }, set: { status: 'x' } }]
			});
			expect(sent).toHaveLength(0);
			const field = yield* act.pipe(
				Effect.map(() => null),
				Effect.catchTag('ActRefused', (failure) => Effect.succeed(failure.field ?? null))
			);
			expect(field).toBe('status');
			expect(sent).toHaveLength(1);
		})
	);
	it.effect("a busy host's refusal is refused (nothing ran), not unknown", () =>
		Effect.gen(function* () {
			const busy = 'This workspace is busy. Please try again shortly.';
			const { fuselage } = yield* client(() =>
				Response.json({ error: { code: 'busy', message: busy } }, { status: 503 })
			);
			expect(
				yield* Effect.flip(
					fuselage.approvals.decide('r1', { revision: 3, decision: 'reject', reason: 'No' })
				)
			).toMatchObject({ _tag: 'ActRefused', code: 'rate_limited', message: busy });
		})
	);
	it.effect('conflicts and unconfirmed acts fail; a committed output is revived', () =>
		Effect.gen(function* () {
			const conflict = (yield* client(
				outcome({
					kind: 'conflict',
					records: [{ model: 'jobs', id: 'j1' }]
				})
			)).fuselage;
			expect(
				yield* Effect.flip(
					conflict.native_act({ 'jobs.update': [{ target: { id: 'j1', revision: 1 }, set: {} }] })
				)
			).toBeInstanceOf(ActConflict);
			const offline = yield* create_fuselage({
				operation_outputs: { automations: {} },
				actor: null,
				policies: [],
				locale: 'en',
				base: 'https://workspace.test',
				uuid: () => 'k9',
				fetch: async () => {
					throw new TypeError('offline');
				}
			});
			const unconfirmed = yield* Effect.flip(offline.native_act({ 'jobs.create': [{}] }));
			expect(unconfirmed).toBeInstanceOf(ActUnknown);
			expect(unconfirmed).toMatchObject({ invocation: 'k9' });
			const done = yield* create_fuselage({
				actor: null,
				policies: [],
				locale: 'en',
				base: 'https://workspace.test',
				operation_outputs: {
					automations: {
						total: {
							mode: 'call',
							output: {
								kind: 'object',
								fields: {
									total: {
										optional: false,
										value: { kind: 'atom', spec: { kind: 'decimal', scale: 2 } }
									}
								}
							}
						}
					}
				},
				fetch: async () =>
					Response.json({
						outcome: { kind: 'committed', output: { total: '9.00' }, records: [] },
						v: 0
					})
			});
			const call = done.run('total', {});
			if (call.mode !== 'call') throw new Error('expected an in-request call');
			expect(yield* call).toMatchObject({ total: expect.any(String) });
			const refused = (yield* client(
				outcome({ kind: 'refused', code: 'forbidden', message: 'No.' })
			)).fuselage;
			expect(yield* Effect.flip(refused.native_act({ 'jobs.create': [{}] }))).toBeInstanceOf(
				ActRefused
			);
		})
	);
	it.effect('run names its job at once and submits it when executed', () =>
		Effect.gen(function* () {
			const { fuselage, sent } = yield* client(
				outcome({
					kind: 'committed',
					output: { id: 'k1', ids: ['k1'], automation: 'sync' },
					records: []
				})
			);
			expect(() => fuselage.run('sync', [])).toThrow(
				'An automation batch needs at least one input.'
			);
			const run = fuselage.run('sync', {});
			if (run.mode !== 'job') throw new Error('expected a durable job');
			expect([run.mode, run.id, run.ids, run.automation]).toEqual(['job', 'k1', ['k1'], 'sync']);
			expect(yield* run).toMatchObject({
				kind: 'committed',
				output: { id: 'k1', ids: ['k1'], automation: 'sync' }
			});
			expect(sent).toEqual([
				{
					callable: 'run',
					input: { automation: 'sync', runs: [{ input: {}, id: 'k1' }] },
					issued_at: expect.any(String)
				}
			]);
		})
	);
	it.effect('approvals and uploads revive every answer; an upload refusal retains its code', () =>
		Effect.gen(function* () {
			const approval: ApprovalView = {
				revision: 3,
				id: 'r1',
				model: 'jobs',
				record: 'j1',
				action: 'create',
				label: null,
				at: '2026-10-13T00:00:00Z',
				status: 'Pending',
				step: 0,
				steps: [{ name: 'Review', teams: ['finance'], users: [], required: 1 }],
				superseded_by: [],
				team_names: { finance: 'Finance' },
				user_names: {},
				requester: { ref: 'member:u1', name: 'Ada' },
				log: [
					{
						move: 'request',
						by: { ref: 'member:u1', name: 'Ada' },
						at: '2026-10-13T00:00:00Z',
						from: null,
						to: 'Pending',
						step: 0,
						reason: 'Review the new job.'
					}
				],
				records: [{ model: 'jobs', id: 'j1', op: 'create' }],
				moves: [{ decision: 'approve', reason: 'optional' }],
				mine: true,
				participant: true,
				stalled: false
			};
			const file = {
				id: '0199a000-0000-7000-8000-000000000001',
				name: 'a.pdf',
				mime: 'application/pdf',
				size: 1
			};
			const { fuselage } = yield* client((url) =>
				url.startsWith(PATHS.q) ? Response.json({ answers: [[approval]] }) : Response.json(file)
			);
			const [view] = yield* fuselage.approvals.list({ model: 'jobs' });
			expect(view?.log[0]?.reason).toBe('Review the new job.');
			expect(view?.moves).toEqual([{ decision: 'approve', reason: 'optional' }]);
			expect(yield* fuselage.upload(new Blob(['x']), 'jobs.file')).toEqual(file);
			const refusing = (yield* client(() =>
				Response.json({ error: { code: 'too_large', message: 'Too large.' } }, { status: 413 })
			)).fuselage;
			expect(yield* Effect.flip(refusing.upload(new Blob(['x']), 'jobs.file'))).toMatchObject({
				_tag: 'ActRefused',
				code: 'too_large'
			});
		})
	);
	it.effect('approval reads reject malformed request views at the wire boundary', () =>
		Effect.gen(function* () {
			const malformed = { id: 'ap1', status: 'Pending' };
			const one = (yield* client(() => Response.json({ value: malformed }))).fuselage;
			const list = (yield* client(() => Response.json({ answers: [[malformed]] }))).fuselage;
			expect(yield* Effect.flip(one.approvals.get('ap1'))).toMatchObject({
				_tag: 'ProtocolFailed'
			});
			expect(yield* Effect.flip(list.approvals.list())).toMatchObject({
				_tag: 'ReadFailed',
				code: 'protocol'
			});
		})
	);

	it.effect('a decision answers what it left as it is', () =>
		Effect.gen(function* () {
			const decided = {
				request_id: 'r1',
				status: 'Rejected',
				skipped: [{ model: 'jobs', id: 'j1', field: '*', reason: 'modelRemoved' }]
			};
			const answering = (output: typeof decided | null) =>
				Effect.flatMap(
					client(outcome({ kind: 'committed', output, records: [] })),
					({ fuselage }) =>
						fuselage.approvals.decide('r1', { revision: 3, decision: 'reject', reason: 'No' })
				);
			expect(yield* answering(decided)).toMatchObject({ kind: 'committed', output: decided });
			expect(yield* Effect.flip(answering(null))).toMatchObject({ _tag: 'ProtocolFailed' });
		})
	);

	it.effect('a sign-in refusal is a Refusal with the host message', () =>
		Effect.gen(function* () {
			const { fuselage } = yield* client(() =>
				Response.json({ error: { code: 'invalid_input', message: 'Wrong code.' } }, { status: 400 })
			);
			expect(yield* Effect.flip(fuselage.session.send_code('+6590000000'))).toEqual(
				new Refusal({ message: 'Wrong code.' })
			);
		})
	);
});

describe('a live delta on a view value', () => {
	it("sets and deletes a key beside a page's rows, never `rows` itself and never on a row", () => {
		const transcript = { status: 'running', rows: [{ id: 'a' }] };
		const stopped = patched(
			transcript,
			[{ op: 'meta', path: [], key: 'status', value: 'stopped' }],
			'page'
		);
		expect(stopped).toEqual({ status: 'stopped', rows: [{ id: 'a' }] });
		expect(Schema.decodeUnknownSync(Schema.Struct({ rows: Schema.Unknown }))(stopped).rows).toBe(
			transcript.rows
		);
		expect(patched(transcript, [{ op: 'unset', path: [], key: 'status' }], 'page')).toEqual({
			rows: [{ id: 'a' }]
		});
		for (const ops of [
			[{ op: 'meta', path: [], key: 'rows', value: [] }],
			[{ op: 'unset', path: [], key: 'rows' }],
			[{ op: 'unset', path: [], key: 'absent' }]
		] as const)
			expect(patched(transcript, ops, 'page')).toBe(undefined);
		expect(
			patched(
				{ id: 'a', status: 'running' },
				[{ op: 'meta', path: [], key: 'status', value: 'stopped' }],
				'page'
			)
		).toBe(undefined);
		expect(patched(null, [{ op: 'meta', path: [], key: 'status', value: 'stopped' }], 'page')).toBe(
			undefined
		);
	});

	it('changes only the named root it targets, sharing every other row and root', () => {
		const rows = Array.from({ length: 7 }, (_, i) => ({ id: `o${i}`, title: `t${i}` }));
		const value = {
			orders: { rows, next: null, total: 7 },
			customers: { rows: [{ id: 'c1', name: 'Acme' }], next: null, total: 1 }
		};
		const edited = { id: 'o3', title: 'edited' };
		const next = patched(
			value,
			[{ op: 'upsert', path: ['orders'], index: 3, row: edited }],
			'page'
		);
		expect(next).toEqual({
			...value,
			orders: { ...value.orders, rows: rows.map((row) => (row.id === 'o3' ? edited : row)) }
		});
		const decoded = Schema.decodeUnknownSync(
			Schema.Struct({
				orders: Schema.Struct({ rows: Schema.Array(Schema.Unknown) }),
				customers: Schema.Unknown
			})
		)(next);
		// structural sharing: the untouched root and rows are the image's own objects
		expect(decoded.customers).toBe(value.customers);
		for (const i of [0, 1, 2, 4, 5, 6]) expect(decoded.orders.rows[i]).toBe(rows[i]);
		expect(value.orders.rows[3]).toEqual({ id: 'o3', title: 't3' });

		const added = { id: 'o7', title: 't7' };
		expect(
			patched(
				value,
				[
					{ op: 'meta', path: ['orders'], key: 'total', value: 8 },
					{ op: 'upsert', path: ['orders'], index: 7, row: added }
				],
				'page'
			)
		).toEqual({ ...value, orders: { rows: [...rows, added], next: null, total: 8 } });
		expect(
			patched(
				value,
				[
					{ op: 'meta', path: ['orders'], key: 'total', value: 6 },
					{ op: 'remove', path: ['orders'], id: 'o0' },
					{ op: 'upsert', path: ['customers'], index: 0, row: { id: 'c0', name: 'Zeta' } }
				],
				'page'
			)
		).toEqual({
			orders: { rows: rows.slice(1), next: null, total: 6 },
			customers: {
				rows: [
					{ id: 'c0', name: 'Zeta' },
					{ id: 'c1', name: 'Acme' }
				],
				next: null,
				total: 1
			}
		});
		// an upsert of a row the page holds moves it: dropped, then placed at `index` of what remains
		expect(
			patched(
				value,
				[{ op: 'upsert', path: ['orders'], index: 0, row: { id: 'o6', title: 'first' } }],
				'page'
			)
		).toMatchObject({ orders: { rows: [{ id: 'o6', title: 'first' }, ...rows.slice(0, 6)] } });
	});

	it('refuses the whole delta when one op does not fit the image', () => {
		const value = { orders: { rows: [{ id: 'o1' }], next: null } };
		const fits = { op: 'upsert', path: ['orders'], index: 1, row: { id: 'o2' } } as const;
		for (const misfit of [
			{ op: 'upsert', path: ['lines'], index: 0, row: { id: 'o3' } },
			{ op: 'upsert', path: ['orders', 'rows'], index: 0, row: { id: 'o3' } },
			{ op: 'upsert', path: ['toString'], index: 0, row: { id: 'o3' } },
			{ op: 'upsert', path: ['orders'], index: 3, row: { id: 'o3' } },
			{ op: 'upsert', path: ['orders'], index: 0, row: { title: 'no id' } },
			{ op: 'upsert', path: [], index: 0, row: { id: 'o3' } },
			{ op: 'remove', path: ['orders'], id: 'absent' },
			{ op: 'remove', path: [], id: 'o1' },
			{ op: 'meta', path: [], key: 'orders', value: { rows: [], next: null } }
		] as const)
			expect(patched(value, [fits, misfit], 'page')).toBe(undefined);
		expect(value).toEqual({ orders: { rows: [{ id: 'o1' }], next: null } });
		expect(patched(undefined, [fits], 'page')).toBe(undefined);
	});

	it("sets and empties a `get` view's row", () => {
		const row = { id: 'o1', title: 'desk' };
		expect(patched(null, [{ op: 'upsert', path: [], index: 0, row }], 'get')).toBe(row);
		expect(
			patched(row, [{ op: 'upsert', path: [], index: 0, row: { id: 'o1', title: 'lamp' } }], 'get')
		).toEqual({
			id: 'o1',
			title: 'lamp'
		});
		expect(patched(row, [{ op: 'remove', path: [], id: 'o1' }], 'get')).toBe(null);
		expect(patched(row, [{ op: 'remove', path: [], id: 'o2' }], 'get')).toBe(undefined);
		expect(patched(row, [{ op: 'upsert', path: [], index: 0, row: { id: 'o2' } }], 'get')).toBe(
			undefined
		);
		expect(patched(null, [{ op: 'upsert', path: [], index: 1, row }], 'get')).toBe(undefined);
		// the container's kind is the caller's, never guessed from the value: a row may hold a `rows` field
		const listed = { id: 'o1', rows: [{ id: 'r1' }] };
		const edited = { id: 'o1', rows: [] };
		expect(patched(listed, [{ op: 'upsert', path: [], index: 0, row: edited }], 'get')).toBe(
			edited
		);
		expect(patched(listed, [{ op: 'upsert', path: [], index: 0, row: edited }], 'page')).toEqual({
			id: 'o1',
			rows: [edited, { id: 'r1' }]
		});
	});
});

it.effect(
	'an inactive read paints its retained image at once, and the server confirms or replaces it',
	() =>
		Effect.gen(function* () {
			const opened = yield* Queue.unbounded<EventSourceLike>();
			const registrations = yield* Queue.unbounded<typeof LiveBody.Type>();
			const values = yield* Queue.unbounded<typeof Ids.Type>();
			const fuselage = yield* create_fuselage({
				operation_outputs: { automations: {} },
				actor: null,
				policies: [],
				locale: 'en',
				base: 'https://workspace.test',
				fetch: async (_url, init) => {
					const request = new Request('https://workspace.test/__fuselage/live', init);
					Queue.offerUnsafe(
						registrations,
						Schema.decodeUnknownSync(LiveBody)(await request.json())
					);
					return Response.json({ errors: [] });
				},
				open_stream: () => {
					let handler: EventSourceLike['onmessage'] = null;
					const source: EventSourceLike = {
						get onmessage() {
							return handler;
						},
						set onmessage(next) {
							handler = next;
							if (next !== null) Queue.offerUnsafe(opened, source);
						},
						onerror: null,
						close() {}
					};
					return source;
				}
			});
			const observe = () =>
				Stream.runForEach(fuselage.observe(all_jobs, Ids), (value) =>
					Queue.offer(values, value)
				).pipe(Effect.scoped, Effect.forkScoped);
			const first = yield* observe();
			const source = yield* Queue.take(opened);
			const push = (frame: Frame) =>
				source.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
			push({ t: 'hello', conn: 'c1', v: 0 });
			const one = (yield* Queue.take(registrations)).add?.[0];
			if (one === undefined) throw new Error('No initial registration');
			const value = { jobs: { rows: [{ id: 'one' }], next: null, total: 1 } };
			push({ t: 'answer', view: one.view, v: 0, value });
			expect(yield* Queue.take(values)).toEqual(value);
			// Another mounted read keeps the shared stream alive while this page's grace expires.
			yield* Stream.runDrain(
				fuselage.observe({ read: { m: 'view', a: [{ jobs: { limit: 1 } }] } }, Ids)
			).pipe(Effect.scoped, Effect.forkScoped);
			yield* Queue.take(registrations);
			yield* Fiber.interrupt(first);
			yield* TestClock.adjust('5 minutes');
			expect((yield* Queue.take(registrations)).drop).toEqual([one.view]);
			const second = yield* observe();
			const two = (yield* Queue.take(registrations)).add?.[0];
			if (two?.known === undefined) throw new Error('No retained registration');
			expect(two.known).toBe(sha256_hex(JSON.stringify(value)));
			// painted before the server has answered
			expect(yield* Queue.take(values)).toEqual(value);
			push({ t: 'same', view: two.view, v: 1, known: two.known });
			expect(yield* Queue.take(values)).toEqual(value);
			yield* Fiber.interrupt(second);
			yield* TestClock.adjust('5 minutes');
			yield* Queue.take(registrations);
			const third = yield* observe();
			const three = (yield* Queue.take(registrations)).add?.[0];
			if (three === undefined) throw new Error('No changed registration');
			expect(yield* Queue.take(values)).toEqual(value);
			const changed = { jobs: { rows: [{ id: 'two' }], next: null, total: 1 } };
			push({ t: 'answer', view: three.view, v: 2, value: changed });
			expect(yield* Queue.take(values)).toEqual(changed);
			// a refusal takes the painted image away, and nothing of it is retained
			yield* Fiber.interrupt(third);
			yield* TestClock.adjust('5 minutes');
			yield* Queue.take(registrations);
			const refused = yield* Stream.runForEach(fuselage.observe(all_jobs, Ids), (next) =>
				Queue.offer(values, next)
			).pipe(Effect.scoped, Effect.flip, Effect.forkScoped);
			const four = (yield* Queue.take(registrations)).add?.[0];
			if (four?.known === undefined) throw new Error('No retained registration');
			expect(yield* Queue.take(values)).toEqual(changed);
			push({ t: 'error', view: four.view, code: 'forbidden', message: 'No access' });
			expect(yield* Fiber.join(refused)).toMatchObject({ code: 'forbidden' });
			yield* TestClock.adjust('5 minutes');
			yield* observe();
			const five = (yield* Queue.take(registrations)).add?.[0];
			expect(five?.known).toBeUndefined();
			expect(yield* Queue.size(values)).toBe(0);
		})
);

it.effect(
	'outside production the author hears of a heavy answer, and of reads that took over two batches to show',
	() =>
		Effect.gen(function* () {
			const warnings: string[] = [];
			const opened = yield* Queue.unbounded<EventSourceLike>();
			const registrations = yield* Queue.unbounded<typeof LiveBody.Type>();
			const fuselage = yield* create_fuselage({
				operation_outputs: { automations: {} },
				actor: null,
				policies: [],
				locale: 'en',
				base: 'https://workspace.test',
				on_warning: (message) => void warnings.push(message),
				fetch: async (_url, init) => {
					const request = new Request('https://workspace.test/__fuselage/live', init);
					Queue.offerUnsafe(
						registrations,
						Schema.decodeUnknownSync(LiveBody)(await request.json())
					);
					return Response.json({ errors: [] });
				},
				open_stream: () => {
					let handler: EventSourceLike['onmessage'] = null;
					const source: EventSourceLike = {
						get onmessage() {
							return handler;
						},
						set onmessage(next) {
							handler = next;
							if (next !== null) Queue.offerUnsafe(opened, source);
						},
						onerror: null,
						close() {}
					};
					return source;
				}
			});
			const read = (limit: number) => ({ read: { m: 'view', a: [{ jobs: { limit } }] } }) as const;
			const observe = (limit: number) =>
				Stream.runDrain(fuselage.observe(read(limit), Ids)).pipe(Effect.scoped, Effect.forkScoped);
			yield* observe(1);
			const source = yield* Queue.take(opened);
			const push = (frame: Frame) =>
				source.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
			push({ t: 'hello', conn: 'c1', v: 0 });
			// each read asked once the last registration went: three batches before the page has its answers
			const views: string[] = [];
			for (const limit of [1, 2, 3]) {
				if (limit > 1) yield* observe(limit);
				const added = (yield* Queue.take(registrations)).add?.[0];
				if (added === undefined) throw new Error('No registration');
				views.push(added.view);
			}
			const rows = Array.from({ length: 1001 }, (_, i) => ({ id: `j${i}` }));
			for (const [i, view] of views.entries())
				push({
					t: 'answer',
					view,
					v: i + 1,
					value: {
						jobs: { rows: i === 0 ? rows : [], next: null, total: i === 0 ? rows.length : 0 }
					}
				});
			// the stream's fiber applies the frames
			for (let turn = 0; turn < 100 && warnings.length < 2; turn++) yield* Effect.yieldNow;
			expect(warnings).toEqual([
				expect.stringContaining('in 1001 rows'),
				expect.stringContaining('in 3 registration batches')
			]);
		})
);
