/// <reference types="node" />
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from '@effect/vitest';
import { vi } from 'vitest';
import * as vite from 'vite';
import {
	ConfigProvider,
	Context,
	Deferred,
	Effect,
	Fiber,
	Layer,
	Option,
	Queue,
	Schema
} from 'effect';
import { TestClock } from 'effect/testing';
import type { Json } from '../../fuselage/src/decl/values.ts';
import {
	type CrossAnswer,
	type GuestOutcome,
	type Invocation,
	type InvocationKind,
	LIMITS
} from '../../fuselage/src/engine/contracts.ts';
import { is_transient } from '../../fuselage/src/engine/errors.ts';
import type { IsolateGlobals } from '../../fuselage/src/engine/guest/globals.ts';
import type { GuestProgram } from '@norbital-ai/host-api';
import {
	GuestConfig,
	GuestLive,
	type GuestOptions
} from '../../fuselage/src/engine/guest/runner.ts';
import {
	Activation,
	Guest,
	Manifest,
	Telemetry,
	type Bridge,
	type CrossCall,
	type InvocationEvents
} from '../../fuselage/src/engine/services.ts';
import { GuestIsolates } from '../../fuselage/src/engine/ports.ts';
import { node_guests, type NodeGuestsOptions } from '@norbital-ai/host-api/node';
import { check as compilerCheck } from '../src/compiler/check/index.ts';
import * as BunServices from '@effect/platform-bun/BunServices';
import { program } from '../src/test/guest.ts';
import { fixture_manifest, guest_layer } from '../../fuselage/tests/support/guest-fixture.ts';

vi.mock('vite', async (original) => {
	const actual = await original<typeof import('vite')>();
	return { ...actual, build: vi.fn(actual.build) };
});

// Generator fixtures carry the declaration edge. Pure global-shim programs exercise the raw prelude ABI.
const automation = (body: string, prefix = '') =>
	`${body.includes('function*') ? "import { Effect, Cause } from 'effect';" : ''}${prefix}\nexport default { automation: { a: { body: ${body} } } };\n`;
const invocation = (
	input: Json = null,
	budget: Partial<Invocation['budget']> = {},
	kind: InvocationKind = 'automation',
	target = 'a'
): Invocation => ({
	id: 'inv-1',
	kind,
	target,
	input,
	ctx: {
		actor: { kind: 'system', run: 'r1', by: { platform: 'test' } },
		now: '2026-01-01T20:00:00.000Z',
		today: '2026-01-01',
		tz: 'UTC',
		seed: 'seed-1'
	},
	budget: {
		crossings: LIMITS.crossings.sync,
		readBytes: LIMITS.readBytes,
		...budget
	}
});
/** A read's model and, when it filters `id: { eq }`, that id (the stub lowers it as one record). */
const IdRead = Schema.Tuple([
	Schema.String,
	Schema.Struct({
		where: Schema.optionalKey(Schema.Struct({ id: Schema.Struct({ eq: Schema.String }) }))
	})
]);
const lower_read: GuestOptions['lower_read'] = (_member, args) => {
	const [model, read] = Schema.decodeUnknownSync(IdRead)(args);
	return Effect.succeed({
		kind: 'get',
		model,
		id: read.where?.id.eq ?? '',
		select: { fields: null, relations: {} }
	});
};
const recorder = (
	answer: (call: CrossCall) => CrossAnswer | Effect.Effect<CrossAnswer> = () => ({
		ok: true,
		value: 1
	})
) => {
	const crossings: (readonly CrossCall[])[] = [];
	const bridge: Bridge = {
		cross: (calls) =>
			Effect.gen(function* () {
				crossings.push(calls);
				return yield* Effect.forEach(
					calls,
					(call) => {
						const value = answer(call);
						return Effect.isEffect(value) ? value : Effect.succeed(value);
					},
					{ concurrency: 'unbounded' }
				);
			})
	};
	return { crossings, bridge };
};
/** A bridge whose every answer comes `ms` later on the test clock; `started` holds one entry per call in flight. */
const slow = (ms: number, value: (call: CrossCall) => Json) =>
	Effect.map(Queue.unbounded<void>(), (started) => ({
		started,
		...recorder((call) =>
			Queue.offer(started, undefined).pipe(
				Effect.andThen(Effect.sleep(ms)),
				Effect.as<CrossAnswer>({ ok: true, value: value(call) })
			)
		)
	}));
/** Runs `run` while each of its `calls` crossings waits out `ms` on the test clock. */
const answeredLate = <A, E, R>(
	run: Effect.Effect<A, E, R>,
	started: Queue.Queue<void>,
	calls: number,
	ms: number
) =>
	Effect.gen(function* () {
		const running = yield* Effect.forkChild(run);
		for (let i = 0; i < calls; i++) {
			yield* Queue.take(started);
			yield* TestClock.adjust(ms);
		}
		return yield* Fiber.join(running);
	});
const compiled = new Map<string, Effect.Effect<GuestProgram>>();
const sourceProgram = (source: string) => {
	let built = compiled.get(source);
	if (built === undefined) {
		built = source.includes('function*') ? program(source) : Effect.succeed({ source });
		compiled.set(source, built);
	}
	return built;
};
/** The Node host's guest sessions under `options` (a CPU budget, a meter). */
const hostIsolates = (options: NodeGuestsOptions = {}) =>
	GuestIsolates.fromAbi(node_guests(options));
const runProgram = (
	guest: GuestProgram,
	inv = invocation(),
	bridge = recorder().bridge,
	options: GuestOptions = {},
	events?: InvocationEvents,
	isolates: Layer.Layer<GuestIsolates> = hostIsolates()
) =>
	Effect.gen(function* () {
		const context = yield* Layer.build(
			guest_layer(
				guest,
				{ lower_read, console: () => {}, ...options },
				events === undefined ? undefined : () => events,
				isolates
			)
		);
		return yield* Context.get(context, Guest).invoke(inv, bridge);
	});
const runIn = (
	source: string,
	inv = invocation(),
	bridge = recorder().bridge,
	options: GuestOptions = {},
	events?: InvocationEvents,
	isolates?: Layer.Layer<GuestIsolates>
) =>
	Effect.flatMap(sourceProgram(source), (guest) =>
		runProgram(guest, inv, bridge, options, events, isolates)
	);
const ok = (o: GuestOutcome) => {
	if (o.kind !== 'ok')
		throw new Error(
			`expected ok, got ${o.kind}: ${o.kind === 'failed' ? `${o.error.code} ${o.error.message}` : o.message}`
		);
	return o.output;
};
const failure = (o: GuestOutcome) =>
	o.kind === 'failed' ? { code: o.error.code, message: o.error.message } : o;

describe('next guest runner', () => {
	it.live(
		'runs supplied programs independently of activation and keys their source and assets separately',
		() =>
			Effect.gen(function* () {
				const activation: GuestProgram = {
					source: automation('() => "activation"')
				};
				const context = yield* Layer.build(guest_layer(activation, { console: () => {} }));
				const guest = Context.get(context, Guest);
				const page = (label: string, byte: number): GuestProgram => ({
					source: `let calls = 0; export default { page: { "portal/book": { body: () => [${JSON.stringify(label)}, ++calls, ...globalThis[Symbol.for('norbital.fuselage.asset')]('page-data')] } } };`,
					assets: { 'page-data': new Uint8Array([byte]) }
				});
				const first = page('first', 1);
				const otherSource = page('other', 1);
				const otherAssets = page('first', 2);
				for (const [program, expected] of [
					[first, ['first', 1, 1]],
					[otherSource, ['other', 1, 1]],
					[otherAssets, ['first', 1, 2]],
					[first, ['first', 1, 1]]
				] as const)
					expect(
						ok(
							yield* guest.invokeProgram(
								program,
								invocation(null, {}, 'page', 'portal/book'),
								recorder().bridge
							)
						)
					).toEqual(expected);
				expect(ok(yield* guest.invoke(invocation(), recorder().bridge))).toBe('activation');
			})
	);

	it.live(
		'gives a page caller reads and safe clock and actor values without privileged context',
		() =>
			Effect.gen(function* () {
				const page =
					yield* program(`export default { page: { "portal/read": { body: function* (_, ctx) {
				const answer = yield* ctx.read({ m: 'query', a: ['orders', { name: 'default', limit: 1 }] });
				return { answer, actor: ctx.actor, today: ctx.today, keys: Object.keys(ctx).sort() };
			} } } };`);
				const context = yield* Layer.build(
					guest_layer({ source: 'export default {};' }, { lower_read })
				);
				const guest = Context.get(context, Guest);
				const base = invocation(null, {}, 'page', 'portal/read');
				const inv: Invocation = {
					...base,
					ctx: {
						...base.ctx,
						admin: true,
						policies: ['private'],
						configuration: { secret: 'hidden' }
					}
				};
				expect(ok(yield* guest.invokeProgram(page, inv, recorder().bridge))).toEqual({
					answer: 1,
					actor: base.ctx.actor,
					today: base.ctx.today,
					keys: ['actor', 'invocation_id', 'now', 'read', 'today', 'today_in', 'tz']
				});
				const raw: GuestProgram = {
					source:
						'export default { page: { "portal/read": { body: (_, ctx) => Object.keys(ctx).sort() } } };'
				};
				expect(ok(yield* guest.invokeProgram(raw, inv, recorder().bridge))).toEqual([
					'actor',
					'invocation_id',
					'now',
					'today',
					'tz'
				]);
				// Public SSR (`kind: 'page'`) must never receive workspace secrets even when configured in manifest/ConfigProvider
				const secretManifest = {
					...fixture_manifest,
					workspace: {
						...fixture_manifest.workspace,
						secrets: { API_KEY: { label: 'API Key', description: 'Secret key' } }
					}
				};
				const secretCtx = yield* Layer.build(
					GuestLive.pipe(
						Layer.provideMerge(hostIsolates()),
						Layer.provideMerge(
							Layer.mergeAll(
								Layer.succeed(GuestConfig, {}),
								Layer.succeed(Manifest, secretManifest),
								Layer.succeed(Activation, {
									scope: 'test',
									epoch: '',
									release: 'test',
									public_url: 'http://localhost',
									guest: Option.some({ source: 'export default {};' })
								}),
								Layer.succeed(Telemetry, { open: () => ({ emit: () => Effect.void }) }),
								ConfigProvider.layer(ConfigProvider.fromUnknown({ API_KEY: 'super-secret-value' }))
							)
						)
					)
				);
				const probePage: GuestProgram = {
					source:
						'export default { page: { "portal/read": { body: () => ({ secret: globalThis[Symbol.for("norbital.fuselage.secrets")] ?? null }) } } };'
				};
				expect(
					ok(yield* Context.get(secretCtx, Guest).invokeProgram(probePage, inv, recorder().bridge))
				).toEqual({ secret: null });
			})
	);

	it.live('refuses forged non-read page crossings before the host bridge can execute them', () =>
		Effect.gen(function* () {
			const context = yield* Layer.build(guest_layer({ source: 'export default {};' }));
			const guest = Context.get(context, Guest);
			for (const member of ['act', 'db.query', 'schedule', 'files.get', 'ai.embed', 'request']) {
				const page: GuestProgram = {
					source: `export default { page: { "portal/read": { body: () => globalThis[Symbol.for('norbital.fuselage.call')](${JSON.stringify(member)}, []) } } };`
				};
				const { crossings, bridge } = recorder();
				expect(
					failure(
						yield* guest.invokeProgram(page, invocation(null, {}, 'page', 'portal/read'), bridge)
					)
				).toEqual({ code: 'forbidden', message: `page rendering cannot call '${member}'` });
				expect(crossings).toEqual([]);
			}
		})
	);

	it.live('keeps one cumulative crossing budget for a supplied page program', () =>
		Effect.gen(function* () {
			const page =
				yield* program(`export default { page: { "portal/read": { body: function* (_, ctx) {
				yield* ctx.read({ m: 'query', a: ['orders', { name: 'default', limit: 1 }] });
				return yield* ctx.read({ m: 'query', a: ['orders', { name: 'default', limit: 1 }] });
			} } } };`);
			const context = yield* Layer.build(
				guest_layer({ source: 'export default {};' }, { lower_read })
			);
			const { crossings, bridge } = recorder();
			const outcome = yield* Context.get(context, Guest).invokeProgram(
				page,
				invocation(null, { crossings: 1 }, 'page', 'portal/read'),
				bridge
			);
			expect(failure(outcome)).toMatchObject({ code: 'crossing_budget' });
			expect(crossings).toHaveLength(1);
		})
	);

	it.live('runs a body and returns its JSON output', () =>
		Effect.gen(function* () {
			const o = yield* runIn(
				automation(
					'function* (input, ctx) { return ({ twice: input.n * 2, today: ctx.today, inv: ctx.invocation_id, tokyo: ctx.today_in("Asia/Tokyo") }); }'
				),
				invocation({ n: 21 })
			);
			expect(ok(o)).toEqual({ twice: 42, today: '2026-01-01', inv: 'inv-1', tokyo: '2026-01-02' });
		})
	);

	it.live('finds each kind of body in the default export', () =>
		Effect.gen(function* () {
			const source = `export default {
			model: { orders: { bodies: {
				create: function* () { return ['model','orders','bodies','create']; },
				update: function* () { return ['model','orders','bodies','update']; },
				effect: { create: function* () { return ['model','orders','bodies','effect','create']; } },
				indexes: { hue: { vector: () => [1,2,3], probe: () => ({ vector: [1,2,3] }), rerank: (_, row) => row.score } },
				syncs: { crm: {
					read: function* () { return ['model','orders','bodies','syncs','crm','read']; },
					write: function* () { return ['model','orders','bodies','syncs','crm','write']; },
					parse: { 'application/json': function* () { return ['model','orders','bodies','syncs','crm','parse','application/json']; } }
				} }
			} } },
			custom_field: { iban: { check: (input) => 'custom_field.iban.check:' + input } },
			policy: { review: { grants: { orders: { create: { verdict: function* (_, ctx) { return ctx.approve({ steps: [{ name: 'Review', teams: ['finance'] }] }); } } } } } }
		};`;
			for (const [kind, target, input, expected] of [
				['create', 'orders', [], ['model', 'orders', 'bodies', 'create']],
				['update', 'orders', [], ['model', 'orders', 'bodies', 'update']],
				['effect', 'orders.effect.create', [], ['model', 'orders', 'bodies', 'effect', 'create']],
				['vector', 'orders.hue', [{}], [[1, 2, 3]]],
				['probe', 'orders.hue', {}, { vector: [1, 2, 3] }],
				['rerank', 'orders.hue', [{}, [{ score: 3 }, { score: 1 }]], [3, 1]],
				['syncRead', 'orders.crm', {}, ['model', 'orders', 'bodies', 'syncs', 'crm', 'read']],
				['syncWrite', 'orders.crm', {}, ['model', 'orders', 'bodies', 'syncs', 'crm', 'write']],
				[
					'parse',
					'orders.crm.application/json',
					{},
					['model', 'orders', 'bodies', 'syncs', 'crm', 'parse', 'application/json']
				],
				['validation', 'iban', ['probe'], ['custom_field.iban.check:probe']],
				[
					'policy',
					'review.orders.create',
					[],
					{
						kind: 'approve',
						flow: {
							steps: [{ name: 'Review', teams: ['finance'], users: [], required: 1 }],
							superseded_by: []
						}
					}
				]
			] as const)
				expect(ok(yield* runIn(source, invocation(input, {}, kind, target)))).toEqual(expected);
		})
	);

	it.live(
		"a policy check sees the PolicyCtx alone (clock, actor, policies, one reader, three verdicts) and answers its verdict's data",
		() =>
			Effect.gen(function* () {
				const source = `export default { policy: { rep: { grants: { orders: {
					create: { verdict: function* (rows, ctx) {
						return rows.length === 0 ? ctx.allow() : yield* ctx.refuse('Keys: ' + Object.keys(ctx).sort().join(','), { row: 0, field: 'qty' });
					} }
				} } } } };`;
				const target = 'rep.orders.create';
				expect(ok(yield* runIn(source, invocation([], {}, 'policy', target)))).toEqual({
					kind: 'allow'
				});
				expect(
					ok(
						yield* runIn(
							source,
							invocation([{ before: null, set: {}, after: {} }], {}, 'policy', target)
						)
					)
				).toEqual({
					kind: 'refuse',
					message:
						'Keys: actor,allow,approve,invocation_id,now,policies,query,refuse,today,today_in,tz',
					at: { row: 0, field: 'qty' }
				});
			})
	);

	it.live('only a marked file export writer receives bytes and image facilities', () =>
		Effect.gen(function* () {
			const source = `export default { model: { documents: { bodies: { syncs: { sheet: {
				read: function* (_, ctx) { return { files: typeof ctx.files }; },
				write: function* (_, ctx) {
					if (ctx.files === undefined) return { files: 'undefined' };
					const bytes = yield* ctx.files.get({ id: 'signature' });
					const image = yield* ctx.files.image({ id: 'signature' }, { jpeg: { max_edge: 512 } });
					return { methods: Object.keys(ctx.files), bytes: Array.from(bytes), image };
				}
			} } } } } };`;
			const recorded = recorder((call) =>
				call._tag === 'files.get'
					? { ok: true, value: { $bin: 0 }, bins: [new Uint8Array([9, 8, 7])] }
					: { ok: true, value: { id: 'jpeg', name: 'signature.jpg', mime: 'image/jpeg' } }
			);
			const remote = invocation({}, {}, 'syncWrite', 'documents.sheet');
			expect(ok(yield* runIn(source, remote, recorded.bridge))).toEqual({ files: 'undefined' });
			const marked: Invocation = { ...remote, ctx: { ...remote.ctx, fileExport: true } };
			expect(ok(yield* runIn(source, marked, recorded.bridge))).toEqual({
				methods: ['get', 'image'],
				bytes: [9, 8, 7],
				image: { id: 'jpeg', name: 'signature.jpg', mime: 'image/jpeg' }
			});
			expect(recorded.crossings.flat().map((call) => call._tag)).toEqual([
				'files.get',
				'files.image'
			]);
			expect(ok(yield* runIn(source, { ...marked, kind: 'syncRead' }, recorded.bridge))).toEqual({
				files: 'undefined'
			});
		})
	);

	it.live(
		'write callbacks receive workspace reads and stop before the read past their crossing budget',
		() =>
			Effect.gen(function* () {
				const source = `export default { model: { orders: { bodies: {
				create: function* (rows, ctx) {
					for (let i = 0; i < ${LIMITS.crossings.write + 1}; i++) yield* ctx.query.orders({ name: 'default', where: { id: { eq: 'x' } } });
					return rows;
				},
				update: function* (changes, ctx) {
					return { rows: changes.map(({ before, set }) => ({ ...set, previous: before.title })), keys: Object.keys(ctx).sort(), query: Object.keys(ctx.query).sort() };
				}
			} } } };`;
				const { crossings, bridge } = recorder();
				expect(
					failure(
						yield* runIn(
							source,
							invocation([], { crossings: LIMITS.crossings.write }, 'create', 'orders'),
							bridge
						)
					)
				).toMatchObject({ code: 'crossing_budget' });
				expect(crossings).toHaveLength(LIMITS.crossings.write);
				expect(
					ok(
						yield* runIn(
							source,
							invocation(
								[
									{
										before: { title: 'Before' },
										set: { title: 'After' },
										after: { title: 'After' }
									}
								],
								{},
								'update',
								'orders'
							)
						)
					)
				).toEqual({
					rows: [{ title: 'After', previous: 'Before' }],
					keys: [
						'actor',
						'admin',
						'approving',
						'invocation_id',
						'now',
						'policies',
						'query',
						'refuse',
						'today',
						'today_in',
						'tz'
					],
					query: []
				});
			})
	);

	it.live('preserves selected row revisions and rejects malformed targets', () =>
		Effect.gen(function* () {
			const { crossings, bridge } = recorder(() => ({
				ok: true,
				value: { kind: 'committed', output: { 'jobs.update': null }, records: [] }
			}));
			ok(
				yield* runIn(
					automation(`function* (_, ctx) {
				return yield* ctx.update.jobs([{ target: { id: 'job', revision: 3 }, set: { title: 'new' } }]);
			}`),
					invocation(),
					bridge
				)
			);
			expect(crossings).toEqual([
				[
					{
						_tag: 'act',
						acts: [
							{
								model: 'jobs',
								verb: 'update',
								input: [{ target: { id: 'job', revision: 3 }, set: { title: 'new' } }]
							}
						],
						outputs: ['jobs.update'],
						options: {}
					}
				]
			]);
			for (const revision of [-1, 1.5, '3', null]) {
				const rejected = yield* runIn(
					automation(`function* (_, ctx) {
					return yield* ctx.update.jobs([{ target: { id: 'job', revision: ${JSON.stringify(revision)} }, set: {} }]);
				}`)
				);
				expect(failure(rejected)).toMatchObject({ code: 'invalid_input' });
			}
			expect(crossings).toHaveLength(1);
		})
	);
	it.live('crosses the calls made before the microtask queue drains together', () =>
		Effect.gen(function* () {
			const { crossings, bridge } = recorder((c) => ({
				ok: true,
				value: c._tag === 'read' && c.read.kind === 'get' ? c.read.id : null
			}));
			const o = yield* runIn(
				automation(`function* (_, ctx) {
			const [a, b, c] = yield* Effect.all([ctx.query.t({ name: 'default', where: { id: { eq: 'x' } } }), ctx.query.t({ name: 'default', where: { id: { eq: 'y' } } }), ctx.query.t({ name: 'default', where: { id: { eq: 'z' } } })], { concurrency: 'unbounded' });
			const d = yield* ctx.query.t({ name: 'default', where: { id: { eq: 'w' } } });
			return [a, b, c, d];
		}`),
				invocation(),
				bridge
			);
			expect(ok(o)).toEqual(['x', 'y', 'z', 'w']);
			expect(crossings.map((c) => c.length)).toEqual([3, 1]);
		})
	);

	it.live('lowers writes and facilities to the contract calls', () =>
		Effect.gen(function* () {
			const { crossings, bridge } = recorder((c) => ({
				ok: true,
				value: c._tag === 'act' ? { kind: 'committed', output: null, records: [] } : null
			}));
			ok(
				yield* runIn(
					automation(`function* (_, ctx) {
			yield* Effect.all([ctx.create.t([{ a: 1 }], { key: 'k' }), ctx.schedule('b', {}, { key: 'q' }), ctx.notify({ to: [{ team: 'x' }], title: 'hi' }),
				ctx.send('mail', { to: 'a' }), ctx.request('crm', { method: 'POST', path: '/x', output: { kind: 'json' } }), ctx.web.read('https://a.test')], { concurrency: 'unbounded' });
		}`),
					invocation(),
					bridge
				)
			);
			// each facility call or instance request crosses alone (it lands as soon as it answers); the writes cross together, in order
			expect(crossings).toEqual([
				[
					{
						_tag: 'request',
						to: 'crm',
						operation: { method: 'POST', path: '/x', output: { kind: 'json' } }
					}
				],
				[{ _tag: 'web.read', args: ['https://a.test'] }],
				[
					{
						_tag: 'act',
						acts: [{ model: 't', verb: 'create', input: [{ a: 1 }] }],
						outputs: ['t.create'],
						options: { key: 'k' }
					},
					{ _tag: 'schedule', automation: 'b', input: {}, key: 'q' },
					{ _tag: 'notify', notices: { to: [{ team: 'x' }], title: 'hi' } },
					{ _tag: 'send', to: 'mail', message: { to: 'a' } }
				]
			]);
		})
	);

	it.live(
		'resumes a fast facility branch into ordered reads and writes while its sibling is held',
		() =>
			Effect.gen(function* () {
				const slow = yield* Deferred.make<void>(),
					grouped = yield* Deferred.make<void>();
				let slowFinished = false;
				const { crossings, bridge } = recorder((call) =>
					Effect.gen(function* () {
						if (call._tag === 'web.read') {
							if (call.args[0] === 'https://slow.test') {
								yield* Deferred.await(slow);
								slowFinished = true;
							}
							return { ok: true as const, value: call.args[0] ?? null };
						}
						if (call._tag === 'act') {
							if (call.acts.some((act) => act.model === 'b' && act.verb === 'update'))
								yield* Deferred.succeed(grouped, undefined);
							return { ok: true as const, value: { kind: 'committed', output: null, records: [] } };
						}
						return { ok: true as const, value: 'read' };
					})
				);
				const running = yield* runIn(
					automation(`function* (_, ctx) {
			const slow = ctx.web.read('https://slow.test');
			const fast = Effect.gen(function* () {
				yield* ctx.web.read('https://fast.test');
				const [row] = yield* Effect.all([ctx.query.t({ name: 'default', where: { id: { eq: 'x' } } }), ctx.create.a([{}]), ctx.update.b([{ target: { id: '0199a000-0000-7000-8000-000000000001', revision: 1 }, set: {} }])], { concurrency: 'unbounded' });
				return row;
			});
			return yield* Effect.all([slow, fast], { concurrency: 'unbounded' });
		}`),
					invocation(),
					bridge
				).pipe(Effect.forkScoped);
				yield* Effect.gen(function* () {
					yield* Deferred.await(grouped).pipe(Effect.timeout('5 seconds'));
					expect(slowFinished).toBe(false);
					expect(crossings.map((batch) => batch.length)).toEqual([1, 1, 3]);
					expect(crossings[2]).toMatchObject([
						{ _tag: 'read', read: { model: 't', id: 'x' } },
						{ _tag: 'act', acts: [{ model: 'a', verb: 'create' }], outputs: ['a.create'] },
						{ _tag: 'act', acts: [{ model: 'b', verb: 'update' }], outputs: ['b.update'] }
					]);
					yield* Deferred.succeed(slow, undefined);
					expect(ok(yield* Fiber.join(running))).toEqual(['https://slow.test', 'read']);
				}).pipe(Effect.ensuring(Deferred.succeed(slow, undefined)));
			})
	);
	it.live('moves bytes beside the JSON as $bin, both ways', () =>
		Effect.gen(function* () {
			const { crossings, bridge } = recorder((c) =>
				c._tag === 'files.get'
					? { ok: true, value: { $bin: 0 }, bins: [new Uint8Array([9, 8, 7])] }
					: { ok: true, value: { id: 'f1' } }
			);
			const o = yield* runIn(
				automation(`function* (_, ctx) {
			const bytes = yield* ctx.files.get({ id: 'f0' });
			yield* ctx.files.put(new Uint8Array([1, 2]), { name: 'x', mime: 'a/b', for: 'a' });
			return [bytes instanceof Uint8Array, Array.from(bytes)];
		}`),
				invocation(),
				bridge
			);
			expect(ok(o)).toEqual([true, [9, 8, 7]]);
			expect(crossings[1]).toEqual([
				{
					_tag: 'files.put',
					args: [{ $bin: 0 }, { name: 'x', mime: 'a/b', for: 'a' }],
					bins: [new Uint8Array([1, 2])]
				}
			]);
		})
	);

	it.live('turns an answer the host cannot encode into a typed failure, never a hang', () =>
		Effect.gen(function* () {
			const poisoned: CrossAnswer = {
				ok: true,
				// @ts-expect-error Deliberately plant a non-JSON ABI answer to exercise encoding failure.
				value: 10n
			};
			const { bridge } = recorder(() => poisoned);
			const o = yield* runIn(
				automation(
					'function* (_, ctx) { return yield* Effect.catchCause(Effect.as(ctx.query.t({ name: "default", where: { id: { eq: "x" } } }), "resolved"), (cause) => Effect.succeed(Cause.squash(cause).code)); }'
				),
				invocation(),
				bridge
			);
			expect(ok(o)).toBe('bad_answer');
		})
	);

	it.live('recovers facility and geo errors through typed Effect failures', () =>
		Effect.gen(function* () {
			const { bridge } = recorder(() => ({
				ok: false,
				error: { kind: 'unavailable', facility: 'x', reason: 'none' }
			}));
			const lines: { event: string; severity: string }[] = [];
			const events: InvocationEvents = {
				emit: (severity, event) =>
					Effect.sync(() => {
						lines.push({ severity, event });
					})
			};
			const o = yield* runIn(
				automation(`function* (_, ctx) {
			const thrown = yield* Effect.catchTag(ctx.web.read('https://a.test'), 'Unavailable', () => Effect.succeed('unavailable'));
			const recovered = yield* Effect.catchTag(ctx.web.read('https://a.test'), 'Unavailable', () => Effect.succeed('unavailable'));
			const geo = yield* Effect.catchTag(ctx.geo.search('x'), 'Unavailable', () => Effect.succeed('unavailable'));
			return [thrown, recovered, geo];
		}`),
				invocation(),
				bridge,
				{},
				events
			);
			expect(ok(o)).toEqual(['unavailable', 'unavailable', 'unavailable']);
			expect(lines).toContainEqual(
				expect.objectContaining({ event: 'facility.failed', severity: 'warn' })
			);
		})
	);
	it.live('recovers ActRefused and retains a write callback refusal with its field', () =>
		Effect.gen(function* () {
			const refused = { kind: 'refused', code: 'refused', message: 'no' };
			const { bridge } = recorder(() => ({ ok: true, value: refused }));
			expect(
				ok(
					yield* runIn(
						automation(
							'function* (_, ctx) { return [yield* Effect.catchTag(ctx.create.t([{}]), "ActRefused", (e) => Effect.succeed(e.message)), yield* Effect.catchTag(Effect.as(ctx.create.t([{}]), "committed"), "ActRefused", () => Effect.succeed("refused"))]; }'
						),
						invocation(),
						bridge
					)
				)
			).toEqual(['no', 'refused']);
			const refusingTransform =
				'export default { model: { t: { bodies: { create: function* (_, ctx) { return yield* ctx.refuse("too late", { field: "day" }); } } } } };';
			expect(yield* runIn(refusingTransform, invocation([], {}, 'create', 't'))).toMatchObject({
				kind: 'refused',
				message: 'too late',
				field: 'day'
			});
		})
	);

	it.live(
		'preserves native act conflicts while an authored outcome-shaped throw remains an error',
		() =>
			Effect.gen(function* () {
				const conflict = {
					kind: 'conflict',
					records: [{ model: 't', id: 'row' }]
				};
				const { bridge } = recorder(() => ({ ok: true, value: conflict }));
				// the native family rides the failed run: the readable conflict message plus the rows that moved
				expect(
					yield* runIn(
						automation(
							'function* (_, ctx) { return yield* ctx.update.t([{ target: { id: "row", revision: 1 }, set: {} }]); }'
						),
						invocation(),
						bridge
					)
				).toMatchObject({
					kind: 'refused',
					code: 'conflict',
					message: 'another write changed these records since they were read',
					records: conflict.records
				});
				expect(
					ok(
						yield* runIn(
							automation(
								'function* (_, ctx) { return yield* Effect.catchTag(Effect.as(ctx.update.t([{ target: { id: "row", revision: 1 }, set: {} }]), "committed"), "ActConflict", () => Effect.succeed("conflict")); }'
							),
							invocation(),
							bridge
						)
					)
				).toBe('conflict');
				expect(
					yield* runIn(automation(`async () => { throw ${JSON.stringify(conflict)}; }`))
				).toMatchObject({ kind: 'failed' });
			})
	);

	it.live('keeps a guest throw as the cause, with its stack and line', () =>
		Effect.gen(function* () {
			const o = yield* runIn(automation('async () => {\n  throw new TypeError("");\n}'));
			expect(o.kind).toBe('failed');
			if (o.kind !== 'failed') return;
			expect(o.error.code).toBe('guest_error');
			expect(o.error.message).toBe('Workspace code failed.');
			expect(o.error.cause).toMatchObject({ name: 'TypeError', at: 'guest.mjs:3' });
		})
	);

	it.live('fails a body that returns while a ctx call is pending, naming the line', () =>
		Effect.gen(function* () {
			const o = yield* runIn(
				automation(
					'async () => {\n  globalThis[Symbol.for("norbital.fuselage.call")]("get", ["t", "x"]);\n  return 1;\n}'
				)
			);
			expect(failure(o)).toEqual({
				code: 'internal',
				message: 'unawaited: the body returned while a ctx call was pending at guest.mjs:3'
			});
		})
	);

	it.live('fails a body that awaits nothing a crossing can settle', () =>
		Effect.gen(function* () {
			const o = yield* runIn(
				automation(
					'function* (_, ctx) { yield* ctx.query.t({ name: "default", where: { id: { eq: "x" } } }); yield* Effect.never; }'
				)
			);
			expect(failure(o)).toMatchObject({
				code: 'stalled',
				message: expect.stringMatching(/^stalled/)
			});
			expect(o.kind === 'failed' && o.error.phase).toBe('guest');
			expect(o.kind === 'failed' && is_transient(o.error)).toBe(false);
		})
	);

	it.live('counts reads made together as one crossing, and every other call as its own', () =>
		Effect.gen(function* () {
			const o = yield* runIn(
				automation(
					'function* (_, ctx) {\n  yield* Effect.all([ctx.query.t({ name: "default" }), ctx.query.u({ name: "default" })], { concurrency: "unbounded" });\n  yield* Effect.all([ctx.web.read("https://a.test"), ctx.web.read("https://b.test"), ctx.web.read("https://c.test")], { concurrency: "unbounded" });\n}'
				),
				invocation(null, { crossings: 3 })
			);
			expect(failure(o)).toEqual({
				code: 'crossing_budget',
				message: 'the invocation made more than 3 crossings; the next was at guest.mjs:4'
			});
		})
	);

	it.live('names a missing body', () =>
		Effect.gen(function* () {
			expect(
				failure(yield* runIn(automation('1'), invocation(null, {}, 'automation', 'nope')))
			).toMatchObject({ code: 'missing_body' });
		})
	);

	it.live('refuses read bytes past the invocation budget', () =>
		Effect.gen(function* () {
			const { bridge } = recorder(() => ({ ok: true, value: 'x'.repeat(600) }));
			const o = yield* runIn(
				automation(
					'function* (_, ctx) { yield* ctx.query.t({ name: "default", where: { id: { eq: "a" } } }); yield* ctx.query.t({ name: "default", where: { id: { eq: "b" } } }); }'
				),
				invocation(null, { readBytes: 1_000 }),
				bridge
			);
			expect(failure(o)).toMatchObject({ code: 'read_budget_exceeded' });
		})
	);

	it.live('reports the total when concurrent read answers together exceed the crossing limit', () =>
		Effect.gen(function* () {
			const each = 5 * 1024 * 1024;
			const total = each * 2;
			const { crossings, bridge } = recorder(() => ({
				ok: true,
				value: 'x'.repeat(each)
			}));
			const outcome = yield* runIn(
				automation(
					'function* (_, ctx) { return yield* Effect.all([ctx.query.t({ name: "default", where: { id: { eq: "a" } } }), ctx.query.t({ name: "default", where: { id: { eq: "b" } } })], { concurrency: "unbounded" }); }'
				),
				invocation(),
				bridge
			);
			expect(crossings.map((calls) => calls.length)).toEqual([2]);
			expect(failure(outcome)).toEqual({
				code: 'too_large',
				message: `Could not read 't': too much data returned at once (${(total / 1024 / 1024).toFixed(1)} MB total, over the ${LIMITS.crossingBytes / 1024 / 1024} MB limit). Largest response: ${(each / 1024 / 1024).toFixed(1)} MB. At guest.mjs:2; page it with \`limit\` and the returned cursor, read a narrower query, or \`omit\` what it does without.`
			});
		})
	);

	it.live('stops a guest spinning past its CPU budget across awaits', () =>
		Effect.gen(function* () {
			const spin =
				'const spin = (ms) => { const end = Date.now() + ms; while (Date.now() < end); };';
			// Elapsed-time slices can be preempted; continue until the cumulative CPU limit actually stops the guest.
			let metered = 0n;
			const o = yield* runIn(
				automation(
					'function* (_, ctx) { for (;;) { spin(10); yield* ctx.query.t({ name: "default", where: { id: { eq: "x" } } }); } }',
					spin
				),
				invocation(),
				recorder().bridge,
				{},
				undefined,
				hostIsolates({ cpu_ms: 50, meter: (_session, nanos) => void (metered += nanos) })
			);
			expect(failure(o)).toMatchObject({ code: 'cpu_budget' });
			expect(metered).toBeGreaterThanOrEqual(50_000_000n);
		})
	);

	it.effect('does not count I/O waits, and has no invocation wall clock', () =>
		Effect.gen(function* () {
			let metered = 0n;
			const { bridge, started } = yield* slow(50, () => 1);
			const o = yield* answeredLate(
				runIn(
					automation(
						'function* (_, ctx) { for (let i = 0; i < 3; i++) yield* ctx.query.t({ name: "default", where: { id: { eq: "x" } } }); return "done"; }'
					),
					invocation(),
					bridge,
					{},
					undefined,
					hostIsolates({ cpu_ms: 100, meter: (_session, nanos) => void (metered += nanos) })
				),
				started,
				3,
				50
			);
			expect(ok(o)).toBe('done');
			expect(metered).toBeLessThan(100_000_000n);
		})
	);

	it.live(
		'a read request crosses once as one read: every root and layer in one call, lowered from the request itself',
		() =>
			Effect.gen(function* () {
				const lowered: Json[] = [];
				const stub: GuestOptions['lower_read'] = (member, args) => {
					lowered.push([member, ...args]);
					return Effect.succeed({
						kind: 'get',
						model: 't',
						id: 'x',
						select: { fields: null, relations: {} }
					});
				};
				const answer = { rows: [{ id: 'x' }], next: null };
				const { crossings, bridge } = recorder(() => ({ ok: true, value: answer }));
				const request = { name: 'default', where: { id: { eq: 'x' } }, omit: ['lines'], limit: 5 };
				const o = yield* runIn(
					automation(
						`function* (_, ctx) { return yield* ctx.query.t(${JSON.stringify(request)}); }`
					),
					invocation(null, { crossings: 1 }),
					bridge,
					{ lower_read: stub }
				);
				expect(ok(o)).toEqual(answer);
				expect(crossings.map((c) => c.length)).toEqual([1]);
				expect(lowered).toEqual([['query', 't', request]]);
			})
	);
	it.live('lowers a transaction to one crossing', () =>
		Effect.gen(function* () {
			const { crossings, bridge } = recorder((call) => ({
				ok: true,
				value:
					call._tag === 'act'
						? {
								kind: 'committed',
								output: Object.fromEntries(
									call.acts.map((act) => [`${act.model}.${act.verb}`, null])
								),
								records: []
							}
						: null
			}));
			const o = yield* runIn(
				automation(`function* (_, ctx) {
				return (yield* ctx.transaction([ctx.create.a([{ x: 1 }]), ctx.update.b([])])).output;
			}`),
				invocation(),
				bridge
			);
			expect(ok(o)).toEqual([null, null]);
			expect(crossings).toEqual([
				[
					{
						_tag: 'act',
						acts: [
							{ model: 'a', verb: 'create', input: [{ x: 1 }] },
							{ model: 'b', verb: 'update', input: [] }
						],
						outputs: ['a.create', 'b.update'],
						options: {}
					}
				]
			]);
		})
	);
	it.live('a host refusal of a read request reaches the body as its typed failure', () =>
		Effect.gen(function* () {
			const { bridge } = recorder(() => ({
				ok: false,
				error: {
					kind: 'fuselage',
					code: 'invalid',
					message: "'u' declares no query 'nope'"
				}
			}));
			expect(
				ok(
					yield* runIn(
						automation(
							`function* (_, ctx) { return yield* Effect.catchCause(ctx.query.u({ name: 'nope' }), (cause) => { const e = Cause.squash(cause); return Effect.succeed(e.code + ' ' + e.message); }); }`
						),
						invocation(),
						bridge
					)
				)
			).toBe("invalid 'u' declares no query 'nope'");
		})
	);

	it.effect('bounds each crossing by the per-call wall, as a typed timeout (X-28)', () =>
		Effect.gen(function* () {
			const started = yield* Queue.unbounded<void>();
			const { bridge } = recorder(() =>
				Queue.offer(started, undefined).pipe(Effect.andThen(Effect.never))
			);
			const o = yield* answeredLate(
				runIn(
					automation(
						'function* (_, ctx) { return yield* Effect.catchTag(Effect.as(ctx.web.read("https://a.test"), "ok"), "FacilityFailure", (e) => Effect.succeed(e.kind)); }'
					),
					invocation(),
					bridge,
					{ call_wall_ms: 50 }
				),
				started,
				1,
				50
			);
			expect(ok(o)).toBe('timeout');
		})
	);

	it.effect(
		'lets an ingest outlast the per-call wall and the CPU budget: the guest only awaits it',
		() =>
			Effect.gen(function* () {
				const { crossings, bridge, started } = yield* slow(60, (c) =>
					c._tag === 'convert.ingest' ? 'ingest' : null
				);
				const o = yield* answeredLate(
					runIn(
						automation('function* (_, ctx) { return yield* ctx.convert.ingest({ id: "f" }); }'),
						invocation(),
						bridge,
						{ call_wall_ms: 20 },
						undefined,
						hostIsolates({ cpu_ms: 100 })
					),
					started,
					1,
					60
				);
				expect(ok(o)).toBe('ingest');
				expect(crossings.flat()).toMatchObject([{ _tag: 'convert.ingest' }]);
			})
	);

	it.effect('gives an inference no per-call wall: its own stall window ends it', () =>
		Effect.gen(function* () {
			const { bridge, started } = yield* slow(60, () => 'found');
			const o = yield* answeredLate(
				runIn(
					automation(
						'function* (_, ctx) { return yield* ctx.ai.sys_2.infer({ mode: "single", prompt: "q" }); }'
					),
					invocation(),
					bridge,
					{ call_wall_ms: 20 }
				),
				started,
				1,
				60
			);
			expect(ok(o)).toBe('found');
		})
	);
});

describe('next guest globals', () => {
	// tsc holds this literal to exactly the keys of IsolateGlobals; the test holds the isolate to exactly this literal.
	const surface = {
		console: true,
		URL: true,
		URLSearchParams: true,
		TextEncoder: true,
		TextDecoder: true,
		crypto: true,
		structuredClone: true,
		atob: true,
		btoa: true,
		queueMicrotask: true,
		setTimeout: true,
		clearTimeout: true,
		AbortController: true,
		AbortSignal: true,
		file_ref: true
	} as const satisfies Record<keyof IsolateGlobals, true>;
	const guest = (body: string) => Effect.map(runIn(automation(`async () => { ${body} }`)), ok);

	it.live('installs exactly the IsolateGlobals surface, and nothing of the host', () =>
		Effect.gen(function* () {
			const names = new Set(
				yield* Schema.decodeUnknownEffect(Schema.Array(Schema.String))(
					structuredClone(
						vm.runInContext('Object.getOwnPropertyNames(globalThis)', vm.createContext())
					)
				)
			);
			const seen = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.String))(
				yield* guest('return Object.getOwnPropertyNames(globalThis);')
			);
			expect(seen.filter((n) => !names.has(n) || n === 'console').sort()).toEqual(
				Object.keys(surface).sort()
			);
			expect(
				yield* guest(
					'return [Object.keys(crypto).sort(), Object.keys(crypto.subtle), typeof setInterval, typeof fetch, typeof Buffer, typeof process];'
				)
			).toEqual([
				['getRandomValues', 'randomUUID', 'subtle'],
				['digest'],
				'undefined',
				'undefined',
				'undefined',
				'undefined'
			]);
		})
	);

	it.live('file_ref brands stored-file metadata for guest writes', () =>
		Effect.gen(function* () {
			expect(
				yield* guest(`return file_ref({ id: 'f1', name: 'a.pdf', mime: 'application/pdf' });`)
			).toEqual({
				id: 'f1',
				name: 'a.pdf',
				mime: 'application/pdf'
			});
		})
	);

	it.live(
		'guest uuidv7 hook mints deterministic, strictly ordered uuidv7 ids in guest invocations',
		() =>
			Effect.gen(function* () {
				const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
				const code = `const mint = globalThis[Symbol.for('norbital.fuselage.uuidv7')]; return [mint(), mint(), mint()];`;
				const first = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.String))(
					yield* guest(code)
				);
				const second = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.String))(
					yield* guest(code)
				);
				expect(first).toEqual(second);
				expect(first).toHaveLength(3);
				for (const id of first) expect(id).toMatch(v7);
				const [firstId, secondId, thirdId] = first;
				expect(firstId !== undefined && secondId !== undefined && thirdId !== undefined).toBe(true);
				expect((firstId ?? '') < (secondId ?? '')).toBe(true);
				expect((secondId ?? '') < (thirdId ?? '')).toBe(true);
			})
	);

	it.live('keeps a URL query written through searchParams in href', () =>
		Effect.gen(function* () {
			const host = new URL('/v1/events?a=1', 'https://api.test/base/');
			host.searchParams.set('pageToken', "t 2!'~");
			host.searchParams.append('a', '3');
			expect(
				yield* guest(`const u = new URL('/v1/events?a=1', 'https://api.test/base/'); u.searchParams.set('pageToken', "t 2!'~"); u.searchParams.append('a', '3');
			return [u.href, u.search, u.origin, URL.canParse('nope')];`)
			).toEqual([host.href, host.search, host.origin, false]);
		})
	);

	it.live('encodes and decodes text, base64 and clones as the platform does', () =>
		Effect.gen(function* () {
			const text = 'aé中\u{1F600}';
			expect(
				yield* guest(`const t = ${JSON.stringify(text)}; const bytes = new TextEncoder().encode(t);
			return [Array.from(bytes), new TextDecoder().decode(bytes), new TextDecoder().decode(new Uint8Array([0x61, 0xff, 0x62])),
				(() => { try { new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array([0xff])); return 'no'; } catch (e) { return e.name; } })(),
				btoa('hi?'), atob(' aGk/ '), (() => { const a = { d: new Date(5), m: new Map([[1, new Set([2])]]) }; a.self = a;
					const b = structuredClone(a); return [b.self === b, b.d.getTime(), b.m.get(1).has(2), b !== a]; })()];`)
			).toEqual([
				Array.from(Buffer.from(text)),
				text,
				'a�b',
				'TypeError',
				Buffer.from('hi?').toString('base64'),
				'hi?',
				[true, 5, true, true]
			]);
		})
	);

	it.live(
		'digests with the host byte for byte and draws random values from the invocation seed',
		() =>
			Effect.gen(function* () {
				const out = yield* Schema.decodeUnknownEffect(
					Schema.Tuple([Schema.Array(Schema.Number), Schema.String, Schema.Array(Schema.Number)])
				)(
					yield* guest(`const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('abc'));
			return [Array.from(new Uint8Array(d)), crypto.randomUUID(), Array.from(crypto.getRandomValues(new Uint8Array(4)))];`)
				);
				expect(out[0]).toEqual(Array.from(createHash('sha256').update('abc').digest()));
				expect(out[1]).toMatch(
					/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
				);
				expect(
					yield* guest(`await crypto.subtle.digest('SHA-256', new Uint8Array(0));
			return [Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('abc')))), crypto.randomUUID(), Array.from(crypto.getRandomValues(new Uint8Array(4)))];`)
				).toEqual(out);
			})
	);

	it.live(
		'runs queueMicrotask and zero-delay timers as tasks within the invocation, refusing any other delay',
		() =>
			Effect.gen(function* () {
				expect(
					yield* guest(`const log = [];
			setTimeout((x) => log.push('t1' + x), 0, '!'); const gone = setTimeout(() => log.push('cleared')); clearTimeout(gone);
			queueMicrotask(() => log.push('m')); Promise.resolve().then(() => setTimeout(() => log.push('t2')));
			await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r));
			const refused = (() => { try { globalThis.setTimeout(() => {}, 5); return 'no'; } catch (e) { return [e.name, e.code]; } })();
			return [log, refused];`)
				).toEqual([
					['m', 't1!', 't2'],
					['FuselageError', 'timerDelay']
				]);
				const o = yield* runIn(
					automation(
						'async () => { clearTimeout(setTimeout(() => {}, 0)); await new Promise(() => {}); }'
					)
				);
				expect(failure(o)).toMatchObject({ code: 'stalled' });
			})
	);

	it.live('decodes windows-1252 under its WHATWG labels, and still refuses other encodings', () =>
		Effect.gen(function* () {
			const bytes = [0x43, 0x61, 0x66, 0xe9, 0x20, 0x80, 0x35, 0x20, 0x93, 0x71, 0x94, 0x81];
			expect(
				yield* guest(`const b = new Uint8Array(${JSON.stringify(bytes)});
			return [new TextDecoder('latin1').decode(b), new TextDecoder('Windows-1252').encoding, new TextDecoder('ascii').decode(b),
				(() => { try { new TextDecoder('shift_jis'); return 'no'; } catch (e) { return e.name; } })()];`)
			).toEqual([
				new TextDecoder('latin1').decode(new Uint8Array(bytes)),
				'windows-1252',
				new TextDecoder('latin1').decode(new Uint8Array(bytes)),
				'RangeError'
			]);
		})
	);

	it.live('aborts through AbortController as the platform does', () =>
		Effect.gen(function* () {
			expect(
				yield* guest(`const c = new AbortController(), log = [];
			c.signal.addEventListener('abort', (e) => log.push(e.type), { once: true });
			c.signal.onabort = () => log.push('on');
			const before = c.signal.aborted;
			c.abort('why'); c.abort('again');
			const any = AbortSignal.any([new AbortController().signal, AbortSignal.abort()]);
			const thrown = (() => { try { c.signal.throwIfAborted(); return 'no'; } catch (e) { return e; } })();
			return [before, c.signal.aborted, c.signal.reason, log, thrown, any.aborted, any.reason.name, typeof AbortSignal.timeout,
				(() => { try { new AbortSignal(); return 'no'; } catch (e) { return e.name; } })()];`)
			).toEqual([
				false,
				true,
				'why',
				['abort', 'on'],
				'why',
				true,
				'AbortError',
				'undefined',
				'TypeError'
			]);
		})
	);

	it.live('reads a `?bytes` server asset by sha256, and names a missing one', () =>
		Effect.gen(function* () {
			const bytes = new Uint8Array([0, 97, 255, 10]),
				sha = createHash('sha256').update(bytes).digest('hex');
			const source = automation(
				`async () => Array.from(globalThis[Symbol.for('norbital.fuselage.asset')](${JSON.stringify(sha)}))`
			);
			const run = (assets?: Record<string, Uint8Array>) =>
				runProgram({ source, ...(assets === undefined ? {} : { assets }) });
			expect(ok(yield* run({ [sha]: bytes }))).toEqual([0, 97, 255, 10]);
			expect(failure(yield* run())).toMatchObject({
				code: 'guest_error',
				message: `the artifact has no server asset ${sha}`
			});
		})
	);

	it.live('ignores tenant snapshot properties and evaluates source in a fresh isolated heap', () =>
		Effect.gen(function* () {
			const source = automation(
				`function* (_, ctx) { return [++globalThis.count, crypto.randomUUID(), yield* ctx.query.t({ name: 'default', where: { id: { eq: 'x' } } })]; }`,
				'globalThis.count = 0;'
			);
			const built = yield* sourceProgram(source);
			const run = (guest: GuestProgram) => runProgram(guest);
			const evaluated = ok(yield* run(built));
			const untrusted = {
				...built,
				get snapshot(): Uint8Array {
					throw new Error('tenant snapshot bytes must never reach native code');
				}
			};
			expect(ok(yield* run(untrusted))).toEqual(evaluated);
			expect(ok(yield* run(untrusted))).toEqual(evaluated);
			const logs: string[] = [];
			expect(
				ok(
					yield* runProgram(
						{
							source: `console.log('loaded'); const formatter = new Intl.DateTimeFormat('en');
export default { automation: { a: { body: () => formatter.resolvedOptions().locale } } };`
						},
						invocation(),
						recorder().bridge,
						{ console: (_level, line) => logs.push(line) }
					)
				)
			).toBe('en');
			expect(logs).toEqual(['loaded']);
		})
	);

	it.live(
		'evaluates minified compiler output with legal comments, its `?bytes` asset and the original source map',
		() =>
			Effect.gen(function* () {
				const root = mkdtempSync(join(tmpdir(), 'norbital-source-'));
				try {
					mkdirSync(join(root, 'src/automation'), { recursive: true });
					mkdirSync(join(root, 'src/access_control/policy'), { recursive: true });
					writeFileSync(
						join(root, 'src/access_control/policy/+runner.policy.ts'),
						`import { policy } from '@norbital-ai/fuselage'; export default policy({ audience: 'system', description: 'Runs', grants: {} });`
					);
					writeFileSync(join(root, 'blob.bin'), 'bytes\u0000!');
					writeFileSync(
						join(root, 'src/+workspace.ts'),
						`import blob from '../blob.bin?bytes'; export default { tz: 'UTC', locale: blob.length === 7 ? 'en' : 'invalid' };`
					);
					writeFileSync(
						join(root, 'src/automation/+a.automation.ts'),
						`/*! @license source evaluation edge case */
import { automation } from '@norbital-ai/fuselage';
const description = 'Source evaluation';
function* sourceBody(input) {
 class SourceMarker {}
 if (input.fail) throw new Error('mapped source failure'); // fuselage-check:allow throw-in-body -- intentional throw to verify source-map stack traces
 return { value: input.value, bodyName: sourceBody.name, className: SourceMarker.name };
}
export default automation({ description, on: [{ cron: '0 0 * * *' }], policies: ['runner'], run: sourceBody });`
					);
					const compile = () =>
						compilerCheck(root, { timing: false, guest: true }).pipe(
							Effect.provide(BunServices.layer)
						);
					const built = yield* compile();
					expect((yield* compile()).guest?.source).toBe(built.guest?.source);
					expect(built.errors).toEqual([]);
					const program = built.guest;
					if (program === undefined) throw new Error('the compiler produced no guest');
					expect(program.source).toMatch(/;export\{/);
					expect(program.source).toContain('@license source evaluation edge case');
					expect(Object.keys(program.assets ?? {})).toHaveLength(1);
					const run = (input: Json = { value: 42 }) => runProgram(program, invocation(input));
					expect(ok(yield* run())).toEqual({
						value: 42,
						bodyName: 'sourceBody',
						className: 'SourceMarker'
					});
					const failed = yield* run({ fail: true });
					if (failed.kind !== 'failed') throw new Error('Expected a mapped error');
					expect(failed.error.cause).toMatchObject({
						name: 'Error',
						message: 'mapped source failure',
						at: expect.stringContaining('src/automation/+a.automation.ts:6')
					});
					const file = join(root, 'src/automation/+a.automation.ts');
					writeFileSync(
						file,
						readFileSync(file, 'utf8').replace('value: input.value,', 'value: input.value + 1,')
					);
					const changed = yield* compile();
					expect(changed.errors).toEqual([]);
					if (changed.guest === undefined) throw new Error('the compiler produced no guest');
					expect(ok(yield* runProgram(changed.guest, invocation({ value: 42 })))).toMatchObject({
						value: 43
					});
					const build = vi.mocked(vite.build).getMockImplementation();
					if (build === undefined) throw new Error('the bundler mock has no implementation');
					const inflated = vi.mocked(vite.build).mockImplementation(async (config) => {
						const result = await build(config);
						if (
							config?.build?.rolldownOptions?.optimization?.pifeForModuleWrappers === true &&
							!Array.isArray(result) &&
							'output' in result
						) {
							const [chunk, ...rest] = result.output;
							const code = `${chunk.code}/*${'x'.repeat(8 * 1024 * 1024)}*/`;
							return {
								...result,
								output: [
									new Proxy(chunk, {
										get: (target, key) => (key === 'code' ? code : Reflect.get(target, key, target))
									}),
									...rest
								] satisfies typeof result.output
							};
						}
						return result;
					});
					try {
						// Files share a worker's module graph (`isolate: false`): the compiler another file loaded first holds the
						// real `vite`. A fresh copy binds this file's mock.
						vi.resetModules();
						const { check } = yield* Effect.promise(() => import('../src/compiler/check/index.ts'));
						// the release limit judges the bundler's own bytes
						const large = yield* check(root, { timing: false, guest: true }).pipe(
							Effect.provide(BunServices.layer)
						);
						expect(large.errors.map((error) => error.code)).toEqual(['guest/size']);
					} finally {
						inflated.mockImplementation(build);
					}
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			})
	);

	it.live('labels guest console lines for the host', () =>
		Effect.gen(function* () {
			const lines: string[] = [];
			yield* runIn(
				automation('async () => { console.warn("careful", { n: 1 }); }'),
				invocation(),
				undefined,
				{ console: (level, line, inv) => lines.push(`${inv.id} ${level} ${line}`) }
			);
			expect(lines).toEqual(['inv-1 warn careful {"n":1}']);
		})
	);
});
