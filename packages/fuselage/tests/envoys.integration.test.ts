import { with_accounts } from './support/accounts.ts';
import { with_envoys } from './support/envoys.ts';
// engine/envoys on PGlite with the agent area's real turn loop and a scripted model:
// Envoys and their account deployments are durable runtime rows; ingestion queues each admission.
// A DM holds the envoy's policies joined by the linked sender's own authority (a contractor's DM does what the
// contractor's team grants where the envoy's policies would refuse it), a group turn
// holds the envoy's policies alone whoever sends, a private desk admits only senders whose handle is registered on a
// member (phone on WhatsApp, email on email) and refuses anyone else silently: no reply, no link, no turn; a public
// desk admits anyone; chat replies leave
// while the turn works, and `envoys.receive` bounds admission.
import { expect } from '@effect/vitest';
import { Deferred, Effect, Exit, Fiber, Layer, Predicate, Schema, Scope, Stream } from 'effect';
import { afterAll } from 'vitest';
import { Ai } from '../src/engine/ports.ts';
import { type AiRequest, type AiResponse, Port } from '@norbital-ai/host-api';
import { act_reply, q_reply, route_fixture, type FixtureRoute } from './support/route-fixture.ts';
import { id_of } from '../src/index.ts';
import type { Json } from '../src/decl/values.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { NOTICES } from '../src/engine/envoys/index.ts';
import { sharedConnections } from '../src/engine/agent/tools/describe.ts';
import { simulatedProviders, startSimulator } from '../../providers/src/simulator/index.ts';
import { hookServer, host } from '../../providers/tests/kit.ts';
import {
	TestWorkspace,
	type Kit,
	type WorkspaceServices
} from '../../fuselage-cli/src/test/index.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = { 't-con': { name: 'Contractors', policies: ['contractor'] } };
import { layer } from '../../fuselage-cli/src/test/effect.ts';

const present = <A>(value: A | null | undefined): A => {
	if (value === null || value === undefined) throw new Error('Missing fixture value');
	return value;
};

const runtime_accounts = [
	{ id: 'field_wa', integration: 'whatsapp', status: { state: 'connected' } },
	{ id: 'sales_tg', integration: 'telegram', status: { state: 'connected' } },
	{ id: 'ops_mail', integration: 'email', status: { state: 'connected' } }
] as const;

const manifest = {
	workspace: {
		tz: 'UTC',
		locale: 'en',
		agent: { triage: false },
		limits: {
			desk: { 'envoys.receive': [{ rate: '2/min', per: 'sender' }] },
			desk_turns: { agent: [{ rate: '2/h', per: 'actor' }] }
		}
	}, // not a triage test
	models: {
		jobs: {
			description: 'A job',
			record_label: 'record.title',
			fields: { title: { kind: 'text' }, status: { kind: 'text' } }
		}
	},
	relationships: {},
	exposures: {
		jobs: {
			queries: { default: { jobs: { fields: 'all' } } },
			create: { columns: { jobs: ['title', 'status'] } },
			update: { columns: { jobs: ['status'] } }
		}
	},
	integrations: {},
	policies: {
		desk: {
			audience: 'member',
			description: 'What the envoys may do',
			grants: { jobs: { queries: { default: {} }, create: {} } }
		},
		contractor: {
			audience: 'member',
			description: 'Contractors',
			grants: { jobs: { queries: { default: {} }, update: {} } }
		},
		desk_turns: {
			audience: 'member',
			description: 'The public desk turn budget',
			grants: {}
		}
	},
	automations: {},

	apps: {},
	custom_fields: {},
	agent: { skills: {} },
	needs: []
} satisfies EngineManifest;
const fieldOpsEnvoy = '0199a000-0000-7000-8000-0000000000e1';
const salesDeskEnvoy = '0199a000-0000-7000-8000-0000000000e2';
const opsDeskEnvoy = '0199a000-0000-7000-8000-0000000000e3';
const runtimeEnvoys = [
	{
		id: fieldOpsEnvoy,
		accounts: ['field_wa'],
		audience: 'private',
		name: 'Norbius',
		policies: ['desk'],
		triage: false,
		group_messages: 'mention_or_reply',
		delegation: 'disabled',
		task: 'Keep jobs up to date.'
	},
	{
		id: salesDeskEnvoy,
		accounts: ['sales_tg'],
		audience: 'public',
		name: 'Norbius',
		policies: ['desk', 'desk_turns'],
		triage: false,
		group_messages: 'disabled',
		delegation: 'enabled',
		task: 'Answer about jobs.'
	},
	{
		id: opsDeskEnvoy,
		accounts: ['ops_mail'],
		audience: 'private',
		name: 'Norbius',
		policies: ['desk'],
		triage: false,
		delegation: 'disabled',
		task: 'Answer mail.'
	}
] as const;

/**
 * A scripted model: a message whose own line is "close <id>" says "On it." and asks for `act jobs.update`; after a tool
 * result it answers "Done." (noting what the chat had already been sent); else it echoes.
 */
function scriptedAi(sent: (instance: string) => string[]) {
	const requests: AiRequest[] = [],
		/** The newest field_wa line out when each turn's tool result came back. */
		sentBeforeEnd: string[] = [];
	/** The answer in hand waits for `release`; `asked` ends once the model was asked for it. */
	type Held = {
		readonly asked: Deferred.Deferred<void>;
		readonly release: Deferred.Deferred<void>;
	};
	let holding: Held | undefined;
	const hold = Effect.gen(function* () {
		const held: Held = {
			asked: yield* Deferred.make<void>(),
			release: yield* Deferred.make<void>()
		};
		holding = held;
		return held;
	});
	const answerable = Effect.suspend(() => {
		const held = holding;
		holding = undefined;
		return held === undefined
			? Effect.void
			: Deferred.succeed(held.asked, undefined).pipe(Effect.andThen(Deferred.await(held.release)));
	});
	let n = 0;
	const text = (c: Json) =>
		typeof c === 'string' ? c : String(Predicate.isObject(c) ? (c['text'] ?? '') : '');
	const layer = Layer.succeed(Ai, {
		ask: Ai.noSystem1,
		maxChoices: undefined,
		models: ['default'],
		deciders: Effect.succeed({ models: [], default: '' }),
		catalog: Port.unavailable('ai.catalog'),
		embed: () => Port.unavailable('ai.embed'),
		infer: (request) =>
			Stream.fromEffect(
				Effect.map(answerable, (): AiResponse => {
					requests.push(request);
					const usage = { input: 10, output: 5 };
					const last = present(
						request.messages.findLast(
							// the step's notes (available actions) and conversation state are context, not what was said
							(m) =>
								!(
									typeof m.content === 'string' &&
									/^\[(?:note\]|conversation state)/.test(m.content)
								)
						)
					); // the step's closing note is the engine's, not a message
					if (last.role === 'tool') {
						sentBeforeEnd.push(sent('field_wa').at(-1) ?? '');
						return { content: 'Done.', tool_calls: [], finish: 'stop', usage };
					}
					// the command is its own line of the message, after the envelope's header (never a word inside the header)
					const close = /^(?:\[[^\]\n]*\] )?close (\S+)$/m.exec(text(last.content));
					if (close !== null)
						return {
							content: 'On it.',
							tool_calls: [
								{
									id: `c${++n}`,
									name: 'run_js',
									input: {
										code: `return await ctx.update.jobs(${JSON.stringify([
											{ target: { id: present(close[1]), revision: 1 }, set: { status: 'done' } }
										])});`
									}
								}
							],
							finish: 'tool',
							usage
						};
					return { content: `echo: ${text(last.content)}`, tool_calls: [], finish: 'stop', usage };
				})
			).pipe(Stream.map((response) => ({ _tag: 'Response' as const, response })))
	});
	return { requests, sentBeforeEnd, hold, layer };
}

const ADA = 'u-ada',
	CAL = 'u-cal',
	DANA = 'u-dana';
// One workspace for the file: each case uses its own texts and senders, reads deltas of the shared fakes, and starts an
// hour later so no rate window or notice window carries over.
let kit: Kit | undefined;
const sentTexts = (instance: string) =>
	(kit?.fakes.links.sent ?? [])
		.filter((item) => item.instance === instance)
		.map(
			(item) => Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }))(item.message).text
		);
const ai = scriptedAi(sentTexts);
let seq = 0;
// the route is built once, in the file's scope
let route: FixtureRoute | undefined;
const fileScope = Effect.runSync(Scope.make());
afterAll(() => Effect.runPromise(Scope.close(fileScope, Exit.void)));
const setup = Effect.gen(function* () {
	const t = yield* TestWorkspace;
	yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
	if (kit === undefined)
		yield* t.db.write({
			text: `INSERT INTO sys_user (id, email, name, admin, team, phone) VALUES
				('${ADA}', 'ada@ws.example', 'Ada', true, NULL, '+65 9123 4567'),
				('${CAL}', 'cal@ws.example', 'Cal', false, 't-con', '6598765432'),
				('${DANA}', 'dana@ws.example', 'Dana', false, 't-con', NULL)`,
			params: []
		});
	kit = t;
	t.clock.advance('1h');
	// work an earlier case left due (a turn's durable run) runs now, before this case counts model steps
	yield* t.run_due();
	yield* t.settled();
	const r = (route ??= yield* route_fixture(
		yield* Effect.context<TestWorkspace | WorkspaceServices>()
	).pipe(Scope.provide(fileScope)));
	const adminAuthority = (yield* t.as(t.admin)).authority;
	const job = () =>
		Effect.gen(function* () {
			const o = (yield* act_reply(r, (yield* t.as(t.admin)).authority, {
				acts: { 'jobs.create': [{ title: 'Bismis', status: 'open' }] },
				issued_at: t.clock.now()
			})).outcome;
			if (o.kind !== 'committed') throw new Error(o.kind);
			return present(o.records[0]).id;
		});
	const status = (id: string) =>
		q_reply(r, adminAuthority, {
			reads: [{ m: 'view', a: [{ jobs: { where: { id: { eq: id } }, fields: ['status'] } }] }]
		}).pipe(
			Effect.flatMap((reply) =>
				Schema.decodeUnknownEffect(
					Schema.Struct({
						jobs: Schema.Struct({ rows: Schema.Tuple([Schema.Struct({ status: Schema.String })]) })
					})
				)(reply.answers[0])
			),
			Effect.map((answer) => answer.jobs.rows[0].status)
		);
	/** A chat message is held for the sender's pause even with triage off: the pause passes, and the held burst is admitted. */
	const paused = () =>
		Effect.gen(function* () {
			t.clock.advance('2s');
			yield* t.run_due();
		});
	const say = (
		instance: 'field_wa' | 'sales_tg',
		from: string,
		text: string,
		over: { [k: string]: Json } = {}
	) =>
		t
			.receive(instance, {
				id: `m${++seq}`,
				thread: from,
				sent_at: t.clock.now(),
				from: { handle: from, name: null },
				text,
				attachments: [],
				...over
			})
			.pipe(Effect.andThen(paused()));
	const rows = (text: string) =>
		t.db
			.read([
				{
					text: `SELECT "as", addressed, refused, role, state FROM sys_message WHERE direction = 'inbound' AND text = $1`,
					params: [text]
				}
			])
			.pipe(
				Effect.map(([result]) => {
					if (result === undefined) throw new Error('Missing inbound rows');
					return result.rows;
				})
			);
	/** What went out through one instance's link. */
	const sent = (instance: string) => t.fakes.links.sent.filter((s) => s.instance === instance);
	const turns = ai.requests.length;
	/** Model steps since this case began. */
	const steps = () => ai.requests.length - turns;
	return { t, job, status, say, paused, rows, sent, texts: sentTexts, steps };
});
const To = Schema.Struct({ to: Schema.String });
/** What `read` answers once it is `done`, or in the end: the test says which. The kit's clock stands still, so it spins the event loop. */
const eventually = <A, E, R>(read: Effect.Effect<A, E, R>, done: (answer: A) => boolean) =>
	Effect.gen(function* () {
		let answer = yield* read;
		for (let spin = 0; spin < 1_000 && !done(answer); spin++) {
			yield* Effect.promise(() => new Promise<void>((next) => setImmediate(next)));
			answer = yield* read;
		}
		return answer;
	});

/** The suite's workspace runs on the real clock, as `it.live` would. */
const LIVE = { excludeTestServices: true };
layer(
	with_envoys(
		with_accounts(
			TestWorkspace.layer({
				manifest,
				ports: ai.layer
			}),
			runtime_accounts
		),
		runtimeEnvoys
	),
	LIVE
)('envoys', (it) => {
	it.effect(
		"a linked member's DM holds the envoy's policies joined by their own: a contractor's team grant commits; the interim line leaves first",
		() =>
			Effect.gen(function* () {
				const { job, status, say, rows, sent, texts } = yield* setup;
				const other = yield* job();
				yield* say('field_wa', '6598765432@s.whatsapp.net', `close ${other}`);
				expect(yield* status(other)).toBe('done');
				// the chat gets the model's words alone: record ids live in the row's `meta`, never in the message
				expect(texts('field_wa').at(-1)).toBe('Done.');
				expect(present(sent('field_wa').at(-1)).message).toMatchObject({
					to: '6598765432@s.whatsapp.net'
				});
				expect(ai.sentBeforeEnd.at(-1)).toBe('On it.'); // streamed while the turn worked
				expect(present((yield* rows(`close ${other}`))[0])['as']).toEqual({
					envoy: {
						name: fieldOpsEnvoy,
						instance: 'field_wa',
						sender: '6598765432@s.whatsapp.net',
						member: CAL,
						dm: true
					}
				});
			})
	);

	it.effect(
		'a private desk admits a registered phone or address and refuses any other silently: no reply, no link, no turn',
		() =>
			Effect.gen(function* () {
				const { t, say, rows, sent, steps } = yield* setup;
				const turns = steps(),
					before = sent('field_wa').length;
				yield* say('field_wa', '6590000001@s.whatsapp.net', 'hello?');
				yield* say('field_wa', '6590000001@s.whatsapp.net', 'anyone?');
				expect(steps()).toBe(turns);
				expect((yield* rows('anyone?'))[0]).toMatchObject({ refused: 'unregistered', role: null });
				// a paired personal number is DM'd by everyone it knows: none of them is answered
				expect(sent('field_wa').slice(before)).toEqual([]);

				// email: the registered address matches case-blind; a person's email is addressed and answered in its thread
				const mailFrom = (
					id: string,
					from: string,
					text: string,
					authenticated = true,
					headers: { [name: string]: string } = {}
				) =>
					t.receive('ops_mail', {
						id,
						thread: null,
						sent_at: t.clock.now(),
						from: { address: from, name: 'Dana' },
						reply_to: null,
						to: [],
						cc: [],
						subject: 'Hi',
						text,
						html: null,
						headers,
						attachments: [],
						authenticated
					});
				yield* mailFrom('<d1@x>', 'dana@ws.example', 'a forged From', false);
				expect((yield* rows('a forged From'))[0]).toMatchObject({
					refused: 'unregistered',
					role: null
				});
				yield* mailFrom('<d2@x>', 'DANA@ws.example', 'from work');
				expect((yield* rows('from work'))[0]).toMatchObject({
					as: { envoy: { member: DANA, dm: true } },
					refused: null
				});
				expect(present(sent('ops_mail').at(-1)).message).toMatchObject({
					to: ['dana@ws.example'],
					subject: 'Re: Hi',
					thread: '<d2@x>',
					text: expect.stringContaining('from work')
				});
				// an automatic answer is never answered: two machines would write to each other for ever
				const mails = sent('ops_mail').length;
				yield* mailFrom('<d3@x>', 'dana@ws.example', 'I am on leave', true, {
					'auto-submitted': 'auto-replied'
				});
				expect((yield* rows('I am on leave'))[0]).toMatchObject({ addressed: false, role: null });
				expect(sent('ops_mail')).toHaveLength(mails);
			})
	);

	it.effect(
		'a public desk admits anyone unlinked, ignores groups, and shares a desk-wide turn limit',
		() =>
			Effect.gen(function* () {
				const { say, rows, steps } = yield* setup;
				yield* say('sales_tg', '777', 'hello 0');
				expect(present((yield* rows('hello 0'))[0])['as']).toEqual({
					envoy: {
						name: salesDeskEnvoy,
						instance: 'sales_tg',
						sender: '777',
						member: null,
						dm: true
					}
				});
				const before = steps();
				yield* say('sales_tg', '888', 'group chatter', {
					thread: '-100',
					group: true,
					invocation: 'mention'
				});
				expect(steps()).toBe(before);
				expect((yield* rows('group chatter'))[0]).toMatchObject({ role: null, addressed: false });
				// 2 turns an hour for the whole desk: 777's was the first
				yield* say('sales_tg', '91', 'hello 1');
				yield* say('sales_tg', '92', 'hello 2');
				expect(steps()).toBe(before + 1);
				expect((yield* rows('hello 2'))[0]).toMatchObject({ refused: 'rate_limited', role: null });
			})
	);

	const group = { thread: '1203@g.us', group: true };
	it.effect(
		"a group admits a mention, keeps the rest ambient and holds the envoy's policies alone",
		() =>
			Effect.gen(function* () {
				const { job, status, say, rows, sent, steps } = yield* setup;
				const before = sent('field_wa').length;
				yield* say('field_wa', '6591234567@s.whatsapp.net', 'running late', {
					...group,
					invocation: 'ambient'
				});
				expect(steps()).toBe(0);
				expect((yield* rows('running late'))[0]).toMatchObject({ addressed: false, role: null });
				const id = yield* job();
				yield* say('field_wa', '6591234567@s.whatsapp.net', `close ${id}`, {
					...group,
					invocation: 'mention'
				});
				// an administrator's group turn holds the envoy's policies alone: her update is refused
				expect(yield* status(id)).toBe('open');
				expect(present((yield* rows(`close ${id}`))[0])['as']).toMatchObject({
					envoy: { member: ADA, dm: false }
				});
				expect(
					sent('field_wa')
						.slice(before)
						.every((s) => Schema.decodeUnknownSync(To)(s.message).to === '1203@g.us')
				).toBe(true);

				// an unknown sender's mention is refused silently: nothing in the group or their DM, and no turn
				const quiet = sent('field_wa').length,
					turns = steps();
				yield* say('field_wa', '6590000009@s.whatsapp.net', '@bot hi', {
					...group,
					invocation: 'mention'
				});
				expect(steps()).toBe(turns);
				expect(sent('field_wa').slice(quiet)).toEqual([]);
				expect((yield* rows('@bot hi'))[0]).toMatchObject({ refused: 'unregistered', role: null });
			})
	);

	it.effect(
		'a message addressed to the envoy while the turn runs steers it: queued at once, never held; chatter stays ambient',
		() =>
			Effect.gen(function* () {
				const { t, say, rows } = yield* setup;
				const { asked, release } = yield* ai.hold;
				const turn = yield* Effect.forkChild(
					say('field_wa', '6591234567@s.whatsapp.net', '@bot whose van is it?', {
						...group,
						invocation: 'mention'
					})
				);
				yield* Deferred.await(asked);
				// a reply to the envoy joins the running turn before any pause passes: the next step carries it
				const steering = yield* Effect.forkChild(
					t.receive('field_wa', {
						id: 'steer-1',
						thread: '1203@g.us',
						group: true,
						invocation: 'reply',
						sent_at: t.clock.now(),
						from: { handle: '6598765432@s.whatsapp.net', name: null },
						text: 'and mine?',
						attachments: []
					})
				);
				expect(
					(yield* eventually(rows('and mine?'), ([row]) => row?.['state'] === 'queued'))[0]
				).toMatchObject({ addressed: true, role: 'user', state: 'queued' });
				yield* Deferred.succeed(release, undefined);
				yield* Fiber.join(turn);
				yield* Fiber.join(steering);
				yield* say('field_wa', '6598765432@s.whatsapp.net', 'lunch?', {
					...group,
					invocation: 'ambient'
				});
				expect(present((yield* rows('lunch?'))[0])).toMatchObject({ addressed: false, role: null });
				expect((yield* rows('and mine?'))[0]).toMatchObject({ state: 'consumed' });
			})
	);

	it.effect(
		'a stranger’s turn is marked as theirs, so it waits behind everyone else’s; a member’s is not',
		() =>
			Effect.gen(function* () {
				const { t, say } = yield* setup;
				for (const [instance, from, visitor] of [
					['sales_tg', '93', true],
					['field_wa', '6598765432@s.whatsapp.net', null]
				] as const) {
					const { asked, release } = yield* ai.hold;
					const turn = yield* Effect.forkChild(say(instance, from, 'any news?'));
					yield* Deferred.await(asked);
					expect(
						yield* t.db.rows(Schema.Struct({ visitor: Schema.NullOr(Schema.Boolean) }), {
							text: `SELECT DISTINCT r.trigger->'visitor' AS visitor FROM sys_run r JOIN sys_conversation c ON c.id = r.input->>'conversation'
							WHERE r.automation = 'agent.turn' AND c.integration = $1 AND c.thread = $2`,
							params: [instance, from]
						})
					).toEqual([{ visitor }]);
					yield* Deferred.succeed(release, undefined);
					yield* Fiber.join(turn);
				}
			})
	);

	it.effect(
		"envoys.receive (the envoy's own policy, per sender) limits a flood; a limited message is recorded and answered once with a fixed line",
		() =>
			Effect.gen(function* () {
				const { say, rows, texts, steps } = yield* setup;
				const notices = () => texts('field_wa').filter((x) => x === NOTICES.rate_limited).length;
				const before = notices();
				for (const n of [1, 2, 3])
					yield* say('field_wa', '6598765432@s.whatsapp.net', `flood ${n}`);
				expect(steps()).toBe(2);
				expect((yield* rows('flood 3'))[0]).toMatchObject({ refused: 'rate_limited', role: null });
				expect(notices() - before).toBe(1);
			})
	);

	it.effect("an administrator's DM holds the envoy's policies alone, never the admin bypass", () =>
		Effect.gen(function* () {
			const { job, status, say, rows } = yield* setup;
			const id = yield* job();
			yield* say('field_wa', '6591234567@s.whatsapp.net', `close ${id}`);
			// the desk grants no update; Ada's admin authority does not join an envoy's turn
			expect(yield* status(id)).toBe('open');
			expect(present((yield* rows(`close ${id}`))[0])['as']).toMatchObject({
				envoy: { member: ADA, dm: true }
			});
		})
	);
	it.effect('an envoy cannot be saved holding a policy the workspace does not declare', () =>
		Effect.gen(function* () {
			const { t } = yield* setup;
			const refused = yield* Effect.flip(
				(yield* t.as(t.admin)).wire_act({
					'sys_envoy.create': [{ name: 'Typo desk', policies: ['desk', 'dsek'] }]
				})
			);
			expect(String(refused.message)).toContain("'dsek' is not a policy declared in source");
		})
	);
	it.effect('an envoy cannot be saved with no policy: it would answer nobody', () =>
		Effect.gen(function* () {
			const { t } = yield* setup;
			const admin = yield* t.as(t.admin);
			expect(
				yield* Effect.flip(admin.wire_act({ 'sys_envoy.create': [{ name: 'Silent desk' }] }))
			).toMatchObject({ _tag: 'ActRefused', field: 'policies' });
			const made = yield* admin.wire_act({
				'sys_envoy.create': [{ name: 'New desk', policies: ['desk'] }]
			});
			const { id, revision } = present(made.records[0]);
			const target = { id: Schema.decodeUnknownSync(id_of('sys_envoy'))(id), revision };
			expect(
				yield* Effect.flip(
					admin.wire_act({ 'sys_envoy.update': [{ target, set: { policies: [] } }] })
				)
			).toMatchObject({ _tag: 'ActRefused', field: 'policies' });
			expect(
				(yield* admin.wire_act({ 'sys_envoy.update': [{ target, set: { active: false } }] })).kind
			).toBe('committed');
		})
	);
	it.effect(
		'a channel binding requires a connected, active channel and sees earlier writes in the same act',
		() =>
			Effect.gen(function* () {
				const { t } = yield* setup;
				const admin = yield* t.as(t.admin);
				const envoy = Schema.decodeUnknownSync(id_of('sys_envoy'))(crypto.randomUUID());
				const integration = Schema.decodeUnknownSync(id_of('sys_integration'))(crypto.randomUUID());
				const state = () =>
					t.db.rows(
						Schema.Struct({ desk: Schema.Boolean, line: Schema.Boolean, bound: Schema.Boolean }),
						{
							text: `SELECT EXISTS(SELECT FROM sys_envoy WHERE id=$1) AS desk,
						EXISTS(SELECT FROM sys_integration WHERE id=$2) AS line,
						EXISTS(SELECT FROM sys_envoy_channel WHERE envoy=$1 AND integration=$2) AS bound`,
							params: [envoy, integration]
						}
					);
				// attaching an unpaired channel in the same act is refused and rolls back cleanly
				expect(
					yield* Effect.flip(
						admin.wire_act({
							'sys_envoy.create': [{ id: envoy, name: 'New desk', policies: ['desk'] }],
							'sys_integration.create': [
								{ id: integration, integration: 'whatsapp', name: 'New line' }
							],
							'sys_envoy_channel.create': [{ envoy, integration }]
						})
					)
				).toMatchObject({ _tag: 'ActRefused' });
				expect(yield* state()).toEqual([{ desk: false, line: false, bound: false }]);
				// once the channel exists and is connected & active, creating the envoy and binding in one act succeeds
				expect(
					(yield* admin.wire_act({
						'sys_integration.create': [
							{ id: integration, integration: 'whatsapp', name: 'New line' }
						]
					})).kind
				).toBe('committed');
				yield* t.db.write({
					text: `UPDATE sys_integration SET status = '{"state":"connected"}'::jsonb WHERE id = $1`,
					params: [integration]
				});
				const missing = Schema.decodeUnknownSync(id_of('sys_envoy'))(crypto.randomUUID());
				expect(
					yield* Effect.flip(
						admin.wire_act({
							'sys_envoy.create': [{ id: envoy, name: 'New desk', policies: ['desk'] }],
							'sys_envoy_channel.create': [{ envoy: missing, integration }]
						})
					)
				).toMatchObject({ _tag: 'ActRefused' });
				expect(yield* state()).toEqual([{ desk: false, line: true, bound: false }]);
				expect(
					(yield* admin.wire_act({
						'sys_envoy.create': [{ id: envoy, name: 'New desk', policies: ['desk'] }],
						'sys_envoy_channel.create': [{ envoy, integration }]
					})).kind
				).toBe('committed');
				expect(yield* state()).toEqual([{ desk: true, line: true, bound: true }]);
			})
	);
	it.effect(
		'a tenant-created envoy binds to a connected channel and queues its answer when outbound delivery is unpaired',
		() =>
			Effect.gen(function* () {
				const { t, rows, paused, steps } = yield* setup;
				const created = yield* (yield* t.as(t.admin)).wire_act({
					'sys_envoy.create': [
						{
							name: 'Runtime desk',
							audience: 'private',
							policies: ['desk'],
							task: 'Answer the runtime line.',
							group_messages: 'mention_or_reply',
							delegation: 'disabled',
							dm: 'union'
						}
					]
				});
				if (created.kind !== 'committed') throw new Error(created.kind);
				const envoy = present(created.records[0]).id;
				const line = yield* (yield* t.as(t.admin)).wire_act({
					'sys_integration.create': [{ integration: 'whatsapp', name: 'Runtime line' }]
				});
				expect(line.kind).toBe('committed');
				const instance = present(
					(yield* t.db.read([
						{ text: 'SELECT id FROM sys_integration WHERE name = $1', params: ['Runtime line'] }
					]))[0]
				).rows[0]?.['id'];
				if (typeof instance !== 'string') throw new Error('Missing runtime line');
				// unpaired channel is refused until connected
				expect(
					yield* Effect.flip(
						(yield* t.as(t.admin)).wire_act({
							'sys_envoy_channel.create': [
								{
									envoy: Schema.decodeUnknownSync(id_of('sys_envoy'))(envoy),
									integration: Schema.decodeUnknownSync(id_of('sys_integration'))(instance)
								}
							]
						})
					)
				).toMatchObject({ _tag: 'ActRefused' });
				yield* t.db.write({
					text: `UPDATE sys_integration SET status = '{"state":"connected"}'::jsonb WHERE id = $1`,
					params: [instance]
				});
				const bound = yield* (yield* t.as(t.admin)).wire_act({
					'sys_envoy_channel.create': [
						{
							envoy: Schema.decodeUnknownSync(id_of('sys_envoy'))(envoy),
							integration: Schema.decodeUnknownSync(id_of('sys_integration'))(instance)
						}
					]
				});
				expect(bound.kind).toBe('committed');
				// simulate channel temporarily disconnecting after binding so outbound reply queues
				yield* t.db.write({
					text: `UPDATE sys_integration SET status = '{"state":"unpaired"}'::jsonb WHERE id = $1`,
					params: [instance]
				});
				yield* t.receive(instance, {
					id: 'runtime-m1',
					thread: '6591234567:14@s.whatsapp.net',
					sent_at: t.clock.now(),
					from: { handle: '6591234567:14@s.whatsapp.net', name: null },
					text: 'hello runtime',
					attachments: []
				});
				yield* paused();
				yield* t.settled();
				expect(steps()).toBe(1);
				// the tenant row's task and name reach the turn, not only admission
				expect(ai.requests.at(-1)?.system).toContain('Answer the runtime line.');
				expect((yield* rows('hello runtime'))[0]).toMatchObject({
					as: { envoy: { name: envoy, member: ADA, dm: true } }
				});
				expect(
					yield* t.db.rows(
						Schema.Struct({
							status: Schema.String,
							attempts: Schema.Number,
							sent_at: Schema.Null,
							claimed_at: Schema.Null
						}),
						{
							text: "SELECT status,attempts,sent_at,claimed_at FROM sys_message WHERE integration=$1 AND direction='outbound'",
							params: [instance]
						}
					)
				).toEqual([{ status: 'queued', attempts: 0, sent_at: null, claimed_at: null }]);
				expect(t.fakes.links.sent.filter((item) => item.instance === instance)).toEqual([]);
			})
	);
	it.effect(
		'a customer on a simulated Telegram goes through the real provider, the envoy answers, and the reply leaves the same way',
		() =>
			Effect.gen(function* () {
				const { t, paused, sent, rows } = yield* setup;
				const running = yield* Effect.acquireRelease(
						Effect.promise(() => startSimulator()),
						(simulator) => Effect.promise(simulator.close)
					),
					telegram = present(
						simulatedProviders(running.url).find((one) => one.id === 'simulated-telegram')
					),
					hook = yield* hookServer,
					services = yield* Effect.context<WorkspaceServices | TestWorkspace>();
				const h = yield* host(telegram, fetch, undefined, {
					webhook_url: hook.url,
					emit: (event) =>
						Effect.runPromiseWith(services)(
							t.receive(
								'sales_tg',
								Schema.decodeUnknownSync(Schema.Struct({ messages: Schema.Array(Schema.Json) }))(
									event
								).messages
							)
						)
				});
				hook.route.to = (request) =>
					Effect.runPromiseWith(services)(present(h.link.webhook)(request));
				yield* present(h.link.pair)({ token: '424242:simulated' });
				const before = sent('sales_tg').length,
					answer = yield* Effect.promise(() =>
						fetch(`${running.url}/inbound`, {
							method: 'POST',
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify({
								channel: 'telegram',
								account: '424242',
								from: '555',
								name: 'Ana',
								text: 'through the pipeline'
							})
						})
					);
				expect(answer.status).toBe(200);
				yield* paused();
				expect(present((yield* rows('through the pipeline'))[0])['as']).toEqual({
					envoy: {
						name: salesDeskEnvoy,
						instance: 'sales_tg',
						sender: '555',
						member: null,
						dm: true
					}
				});
				// the kit's links stand where the host's do; what the envoy queued now takes the provider's real send
				const reply = present(sent('sales_tg')[before]);
				yield* present(h.link.send)(reply.message, []);
				expect(running.messages().at(-1)).toMatchObject({
					channel: 'telegram',
					direction: 'out',
					peer: '555',
					text: expect.stringContaining('through the pipeline')
				});
			})
	);
	it.effect(
		'a deactivated envoy or a removed channel binding answers nothing: no model step, nothing outbound; restoring either answers the next message once',
		() =>
			Effect.gen(function* () {
				const { t, say, rows, sent, texts, steps } = yield* setup;
				const admin = yield* t.as(t.admin);
				const envoy = Schema.decodeUnknownSync(id_of('sys_envoy'))(fieldOpsEnvoy);
				const cal = '6598765432@s.whatsapp.net',
					ada = '6591234567@s.whatsapp.net';
				// the envoys discovery lists on the connection, checked against its stored active bindings
				const bound = Effect.gen(function* () {
					const stored = yield* t.db.rows(Schema.Struct({ envoy: Schema.String }), {
						text: `SELECT envoy::text AS envoy FROM sys_envoy_channel WHERE integration = 'field_wa' AND active ORDER BY envoy`,
						params: []
					});
					const listed = yield* t.db.rows(
						Schema.Struct({ id: Schema.String, envoys: Schema.Array(Schema.String) }),
						sharedConnections({ instance: 'field_wa' })
					);
					expect(listed).toEqual([{ id: 'field_wa', envoys: stored.map((row) => row.envoy) }]);
					return stored.map((row) => row.envoy);
				});
				const outbound = t.db.rows(Schema.Struct({ n: Schema.Number }), {
					text: `SELECT count(*)::int AS n FROM sys_message WHERE integration = 'field_wa' AND direction = 'outbound'`,
					params: []
				});
				const unanswered = (from: string, text: string) =>
					Effect.gen(function* () {
						const before = {
							steps: steps(),
							sent: sent('field_wa').length,
							queued: yield* outbound
						};
						yield* say('field_wa', from, text);
						expect(steps()).toBe(before.steps);
						expect(sent('field_wa')).toHaveLength(before.sent);
						expect(yield* outbound).toEqual(before.queued);
						expect(yield* rows(text)).toMatchObject([{ role: null }]);
					});
				const answered = (from: string, text: string) =>
					Effect.gen(function* () {
						const before = { steps: steps(), sent: sent('field_wa').length };
						yield* say('field_wa', from, text);
						expect(steps()).toBe(before.steps + 1);
						expect(texts('field_wa').slice(before.sent)).toEqual([expect.stringContaining(text)]);
					});
				const active = t.db.rows(Schema.Struct({ active: Schema.Boolean }), {
					text: 'SELECT active FROM sys_envoy WHERE id = $1::uuid',
					params: [fieldOpsEnvoy]
				});

				expect(yield* bound).toEqual([fieldOpsEnvoy]);
				expect(
					(yield* admin.wire_act({
						'sys_envoy.update': [{ target: { id: envoy }, set: { active: false } }]
					})).kind
				).toBe('committed');
				expect(yield* active).toEqual([{ active: false }]);
				yield* unanswered(cal, 'is the desk closed?');
				expect(
					(yield* admin.wire_act({
						'sys_envoy.update': [{ target: { id: envoy }, set: { active: true } }]
					})).kind
				).toBe('committed');
				expect(yield* active).toEqual([{ active: true }]);
				yield* answered(ada, 'the desk is open again');

				t.clock.advance('5min');
				const binding = present(
					(yield* t.db.rows(Schema.Struct({ id: Schema.String }), {
						text: `SELECT id::text AS id FROM sys_envoy_channel WHERE envoy = $1::uuid AND integration = 'field_wa'`,
						params: [fieldOpsEnvoy]
					}))[0]
				).id;
				expect(
					(yield* admin.wire_act({
						'sys_envoy_channel.delete': [
							{ target: { id: Schema.decodeUnknownSync(id_of('sys_envoy_channel'))(binding) } }
						]
					})).kind
				).toBe('committed');
				expect(yield* bound).toEqual([]);
				yield* unanswered(cal, 'is the line cut?');
				expect(
					(yield* admin.wire_act({
						'sys_envoy_channel.create': [
							{ envoy, integration: Schema.decodeUnknownSync(id_of('sys_integration'))('field_wa') }
						]
					})).kind
				).toBe('committed');
				expect(yield* bound).toEqual([fieldOpsEnvoy]);
				yield* answered(ada, 'the line is back');
			})
	);
});

const SHARED_WA = 'shared_wa';
const ENG_ENVOY = '0199a000-0000-7000-8000-0000000000e4';
const CLIENT_ENVOY = '0199a000-0000-7000-8000-0000000000e5';

layer(
	with_envoys(
		with_accounts(
			TestWorkspace.layer({
				manifest,
				ports: scriptedAi(() => []).layer
			}),
			[{ id: SHARED_WA, integration: 'whatsapp', status: { state: 'connected' } }]
		),
		[
			{
				id: ENG_ENVOY,
				name: 'Engineering Desk',
				audience: 'private',
				policies: ['desk'],
				triage: false,
				group_messages: 'mention_or_reply',
				channels: [
					{
						integration: SHARED_WA,
						scope: {
							dm: { mode: 'selected', teams: ['t-con'] },
							groups: {
								mode: 'selected',
								threads: [{ id: 'eng-group@g.us', label: 'Engineering' }]
							}
						}
					}
				]
			},
			{
				id: CLIENT_ENVOY,
				name: 'Client Desk',
				audience: 'public',
				policies: ['desk'],
				triage: false,
				group_messages: 'mention_or_reply',
				channels: [
					{
						integration: SHARED_WA,
						group_messages: 'all',
						scope: {
							dm: { mode: 'selected', handles: ['+65 8111 2222'] },
							groups: { mode: 'selected', threads: [{ id: 'vip-group@g.us', label: 'VIP' }] }
						}
					}
				]
			}
		]
	),
	{ excludeTestServices: true }
)('shared channel multi-envoy listening scope routing', (it) => {
	it.effect(
		'routes DMs by team or handle, routes groups to each claiming envoy with per-binding group trigger override, and ignores out-of-scope chats silently',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
				yield* t.db.write({
					text: `INSERT INTO sys_user (id, name, phone, team, active, kind) VALUES ('eng1', 'Ada', '+65 9111 0001', 't-con', true, 'staff')`,
					params: []
				});

				// 1. DM from Engineering team member → Engineering Desk answers
				yield* t.receive(SHARED_WA, [
					{
						id: 'sh-dm-eng',
						thread: '6591110001@s.whatsapp.net',
						from: { handle: '6591110001@s.whatsapp.net', name: 'Ada' },
						text: 'hi eng',
						attachments: [],
						invocation: 'direct',
						sent_at: t.clock.now()
					},
					// 2. DM from VIP external handle → Client Desk answers
					{
						id: 'sh-dm-vip',
						thread: '6581112222@s.whatsapp.net',
						from: { handle: '6581112222@s.whatsapp.net', name: 'VIP' },
						text: 'hi vip',
						attachments: [],
						invocation: 'direct',
						sent_at: t.clock.now()
					},
					// 3. DM from unscoped stranger → silently ignored (no turn, no fixed notice!)
					{
						id: 'sh-dm-other',
						thread: '6599990000@s.whatsapp.net',
						from: { handle: '6599990000@s.whatsapp.net', name: 'Stranger' },
						text: 'hi nobody',
						attachments: [],
						invocation: 'direct',
						sent_at: t.clock.now()
					},
					// 4. Ambient message in VIP group → Client Desk has per-binding group_messages: 'all', so it answers!
					{
						id: 'sh-grp-vip',
						thread: 'vip-group@g.us',
						group: true,
						title: 'VIP',
						from: { handle: '6581112222@s.whatsapp.net', name: 'VIP' },
						text: 'vip group ambient',
						attachments: [],
						invocation: 'ambient',
						sent_at: t.clock.now()
					},
					// 5. Mention in Eng group → Engineering Desk answers
					{
						id: 'sh-grp-eng',
						thread: 'eng-group@g.us',
						group: true,
						title: 'Engineering',
						from: { handle: '6591110001@s.whatsapp.net', name: 'Ada' },
						text: 'eng group mention',
						attachments: [],
						invocation: 'mention',
						sent_at: t.clock.now()
					}
				]);
				t.clock.advance('2s');
				yield* t.run_due();
				yield* t.settled();

				const convs = yield* t.db.rows(
					Schema.Struct({ thread: Schema.String, envoy: Schema.NullOr(Schema.String) }),
					{
						text: `SELECT thread, envoy FROM sys_conversation WHERE integration = $1 ORDER BY thread`,
						params: [SHARED_WA]
					}
				);
				expect(convs).toEqual([
					{ thread: '6581112222@s.whatsapp.net', envoy: CLIENT_ENVOY },
					{ thread: '6591110001@s.whatsapp.net', envoy: ENG_ENVOY },
					{ thread: '6599990000@s.whatsapp.net', envoy: null },
					{ thread: 'eng-group@g.us', envoy: ENG_ENVOY },
					{ thread: 'vip-group@g.us', envoy: CLIENT_ENVOY }
				]);
				// Out-of-scope stranger gets NO outbound reply (silent ignore, not private-desk bounce notice)
				const outboundToStranger = yield* t.db.rows(Schema.Struct({ id: Schema.String }), {
					text: `SELECT m.id FROM sys_message m JOIN sys_conversation c ON c.id = m.conversation WHERE c.thread = '6599990000@s.whatsapp.net' AND m.direction = 'outbound'`,
					params: []
				});
				expect(outboundToStranger).toEqual([]);
			})
	);
});
