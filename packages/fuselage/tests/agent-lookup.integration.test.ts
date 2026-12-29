// The look-up before a request's first step: what System 1 is asked, what the note then tells, and that a turn never
// waits on it to answer.
import { randomUUID } from 'node:crypto';
import { expect, it } from '@effect/vitest';
import {
	type AiRequest,
	FacilityFailure,
	type DecisionRequest,
	type DecisionResult
} from '@norbital-ai/host-api';
import { typing_port } from '@norbital-ai/host-api/node';
import { Context, Effect, Layer, Result, Stream } from 'effect';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import type { Json } from '../src/decl/values.ts';
import { agents } from '../src/engine/agent/index.ts';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { Ai, Files, Images } from '../src/engine/ports.ts';
import { bindingsAt } from '../src/engine/query/reader.ts';
import { Approvals, Automations, Callables, Live, Reads, Wake } from '../src/engine/services.ts';
import { scriptChecker, scriptWorkspace } from './support/script-checker.ts';

const checker = scriptChecker();

/** A write over this suite's models, which the type registry does not name. */
const untyped = (acts: { readonly [callable: string]: Json }) => acts;

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en', agent: { triage: false } },
		messages: {
			'models.orders.description': 'What a customer ordered.',
			'models.orders.fields.placed_on': 'Placed',
			'models.orders.fields.left': 'Not yet paid',
			'models.orders.fields.status.open': 'Waiting for goods'
		},
		models: {
			products: {
				description: 'A product',
				record_label: 'record.name',
				fields: { name: { kind: 'text' } }
			},
			orders: {
				description: 'models.orders.description',
				record_label: 'record.code',
				fields: {
					code: { kind: 'text' },
					status: { kind: 'enum', values: ['open', 'closed'] },
					placed_on: { kind: 'date' },
					due: { kind: 'instant', optional: true },
					hire: { kind: 'period', of: 'date', optional: true },
					left: { kind: 'decimal', scale: 2 }
				}
			}
		},
		relationships: {
			'orders.product': { to: 'products', on_delete: 'restrict', inverse: 'orders' },
			'orders.spare': { to: 'products', on_delete: 'restrict', optional: true }
		},
		exposures: {
			products: {
				queries: { default: { products: { fields: 'all' } } },
				create: { columns: { products: ['id', 'name'] } }
			},
			orders: {
				queries: { default: { orders: { fields: 'all' }, 'orders.product': { fields: ['name'] } } },
				create: {
					columns: {
						orders: ['code', 'status', 'placed_on', 'due', 'hire', 'left', 'product', 'spare']
					}
				}
			}
		},
		integrations: {},
		policies: {},
		automations: {},
		apps: {},
		custom_fields: {},
		agent: { internal: 'Staff brief.', skills: {} }
	})
);

type Said = { readonly yes: readonly string[]; readonly protocol: string };
/** System 1 answering yes to the questions `yes` names, and choosing `protocol`. */
const answering =
	({ yes, protocol }: Said) =>
	({ questions }: DecisionRequest): DecisionResult => ({
		provider: 'test',
		cost_usd: 0,
		answers: Object.fromEntries(
			Object.entries(questions).map(([name, question]) => [
				name,
				question.type === 'choice'
					? {
							type: 'choice' as const,
							choice: protocol,
							confidence: 1,
							probabilities: Object.fromEntries(
								Object.keys(question.criteria).map((one) => [one, one === protocol ? 1 : 0])
							)
						}
					: { type: 'noul' as const, noul: yes.includes(name) ? 1 : 0 }
			])
		)
	});

const workspace = Effect.gen(function* () {
	const context = yield* Layer.build(
		TestWorkspace.layer({ manifest, now: '2026-09-25T10:00:00.000Z' })
	);
	const t = Context.get(context, TestWorkspace);
	const asked: DecisionRequest[] = [],
		requests: AiRequest[] = [];
	const system1: { says: Said | 'nothing' } = { says: 'nothing' };
	const ai: Ai['Service'] = {
		...Context.get(context, Ai),
		models: ['default'],
		catalog: Effect.succeed({ models: [{ id: 'default', label: 'Default' }], default: 'default' }),
		ask: (request) => {
			asked.push(request);
			return system1.says === 'nothing'
				? Effect.fail(new FacilityFailure({ kind: 'invalid', message: 'No decision today.' }))
				: Effect.succeed(answering(system1.says)(request));
		},
		infer: (request) => {
			requests.push(request);
			return Stream.succeed({
				_tag: 'Response',
				response: {
					content: 'Done.',
					tool_calls: [],
					finish: 'stop',
					usage: { input: 1, output: 1 }
				}
			});
		}
	};
	const agent = yield* agents({
		engine: {
			manifest: t.manifest,
			db: t.db,
			live: Context.get(context, Live),
			calls: Context.get(context, Callables),
			automations: Context.get(context, Automations),
			read: Context.get(context, Reads).run,
			approvals: Context.get(context, Approvals),
			ai,
			announce: Context.get(context, Wake).at
		},
		ai,
		bindings: Effect.sync(() => bindingsAt(t.clock.now(), 'UTC')),
		announce: Context.get(context, Wake).at,
		media: { files: Context.get(context, Files), images: Context.get(context, Images) },
		typeService: typing_port(yield* checker, scriptWorkspace('agent-lookup')),
		// the administrator may change the workspace's source
		draft: () => Promise.resolve({ files: async () => [], read: async () => null })
	}).pipe(Effect.provide(context));
	const admin = yield* t.as(t.admin),
		{ actor } = admin.authority;
	if (actor.kind !== 'member') throw new Error('The administrator fixture is not a member.');
	const conversation = yield* agent.start({ owner: actor.id });
	/** Sends `text` while System 1 says `says`; the request the model then got, and the notes it had not seen before. */
	const send = Effect.fnUntraced(function* (text: string, says: Said | 'nothing') {
		system1.says = says;
		const before = JSON.stringify(requests.at(-1)?.messages ?? []);
		yield* agent.post({ conversation, as: { member: actor.id }, text });
		yield* agent.drain(conversation).pipe(Effect.provide(context));
		const request = requests.at(-1);
		const notes = (request?.messages ?? [])
			.map(({ content }) => (typeof content === 'string' ? content : JSON.stringify(content)))
			.filter(
				(content) =>
					content.includes('[Looked up for this request]') &&
					!before.includes(JSON.stringify(content))
			);
		return { request, notes };
	});
	return { t, admin, asked, send };
});

it.live(
	'tells what a request takes before its first step, once, and thinks little about an ordinary one',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const { admin, asked, send } = yield* workspace;
				const product = randomUUID();
				yield* admin.wire_act(
					untyped({
						'products.create': [{ id: product, name: 'Resin' }],
						'orders.create': [
							{
								code: 'A-1',
								status: 'open',
								placed_on: '2026-09-01',
								due: '2026-09-25T09:00:00Z',
								hire: { from: '2026-09-02', to: null },
								left: '5.00',
								product
							},
							{
								code: 'A-2',
								status: 'open',
								placed_on: '2026-09-03',
								due: '2026-09-25T11:00:00Z',
								hire: { from: '2026-09-04', to: '2026-12-01' },
								left: '0.00',
								product
							}
						]
					})
				);
				const look = { yes: ['model:orders'], protocol: 'none' };
				const { request, notes } = yield* send('Which orders are open?', look);
				expect(asked).toHaveLength(1);
				expect(asked[0]?.state).toMatchObject({
					request: expect.stringContaining('Which orders are open?')
				});
				expect(Object.keys(asked[0]?.questions ?? {})).toEqual(
					expect.arrayContaining(['model:orders', 'model:products', 'protocol', 'changes'])
				);
				expect(request?.reasoning_effort).toBe('low');
				const [note = ''] = notes;
				expect(notes).toHaveLength(1);
				for (const line of [
					'orders: What a customer ordered. 2 rows',
					'status: open 2',
					'placed_on: 2026-09-01 to 2026-09-03, all past\n',
					// an hour ahead is not past, and what began may still run
					/due: 2026-09-25T09:00:00\S* to 2026-09-25T11:00:00\S*\n/,
					'hire: starts 2026-09-02 to 2026-09-04, none upcoming\n',
					'left "Not yet paid"',
					'open "Waiting for goods"'
				])
					expect(note).toMatch(line);
				// a label that says no more than its name is left out, and a question tells no writes
				expect(note).not.toContain('placed_on "Placed"');
				// what a row holds is the catalogue's to say, once; here one stands, its joined link no bare id
				expect(note).not.toContain('rows of');
				expect(note).toMatch(/newest: \{"id":/);
				expect(note).not.toContain(product);
				expect(note).not.toContain('ctx.create');
				// told once; a change tells what the writes take as well
				expect((yield* send('And which are closed?', look)).notes).toEqual([]);
				const change = yield* send('Close A-1.', { ...look, yes: ['model:orders', 'changes'] });
				expect(change.notes).toEqual([
					expect.stringMatching(
						/ctx\.create\.orders\(\(?\{ code, .*\bspare\?: null \| Id<"products">/
					)
				]);
				// and the rows its links may point to, by label and id
				expect(change.notes[0]).toContain(`nothing to look up:\n  products: Resin ${product}`);
			})
		)
);

it.live(
	'brings the protocol a request calls for, and thinks as hard as it does by itself only to build',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const { send } = yield* workspace;
				const work = yield* send('Compare what we sold by month.', {
					yes: ['model:orders'],
					protocol: 'analysis'
				});
				expect(work.request?.reasoning_effort).toBe('low');
				expect(work.notes).toEqual([
					expect.stringMatching(
						/orders: What a customer ordered\. empty, 0 rows[^]*\[Skill analysis\]\n/
					)
				]);
				const build = yield* send('Add a page for late orders.', {
					yes: [],
					protocol: 'product-ux'
				});
				expect(build.request?.reasoning_effort).toBeUndefined();
				expect(build.notes).toEqual([expect.stringContaining('[Skill product-ux]')]);
				// an ordinary message goes on with that work
				const next = yield* send('Yes, go on.', { yes: [], protocol: 'none' });
				expect(next.request?.reasoning_effort).toBeUndefined();
				expect(next.notes).toEqual([]);
			})
		)
);

it.live('answers without the note where System 1 does not decide', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { asked, send } = yield* workspace;
			const { request, notes } = yield* send('Which orders are open?', 'nothing');
			expect(asked).toHaveLength(1);
			expect(notes).toEqual([]);
			expect(request).toBeDefined();
			expect(request?.reasoning_effort).toBeUndefined();
		})
	)
);
