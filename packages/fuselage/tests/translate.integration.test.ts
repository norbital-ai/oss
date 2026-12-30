// `translate` texts end to end on PGlite with a scripted model: what a page reads and finds, what a save, an approval,
// an erase and raw SQL leave of a translation, what a run costs, and what the month's limit holds back.
import { randomUUID } from 'node:crypto';
import { expect, layer } from '@effect/vitest';
import { Context, Deferred, Effect, Layer, Schema, Stream } from 'effect';
import { Port } from '@norbital-ai/host-api';
import type { Json } from '../src/decl/values.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { agentSettings, saveAgentSettings } from '../src/engine/agent/settings.ts';
import { recoverAudit } from '../src/engine/audit-operation.ts';
import type { ActOutcome, Authority } from '../src/engine/contracts.ts';
import { translateRun } from '../src/engine/integrations/translate.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Ai } from '../src/engine/ports.ts';
import { lower_read } from '../src/engine/query/engine.ts';
import { Approvals, Callables, Live } from '../src/engine/services.ts';
import { patched } from '../src/page/fuselage.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import {
	respond_system_1,
	TestWorkspace,
	type WorkspaceServices
} from '../../fuselage-cli/src/test/index.ts';
import { one_act } from './support/act-one.ts';
import { q_reply, route_fixture } from './support/route-fixture.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = { requesters: { policies: ['requester'] }, managers: { policies: ['reviewer'] } };
const requesterId = '0199a000-0000-7000-8000-000000000021',
	managerId = '0199a000-0000-7000-8000-000000000022';
const columns = { columns: { jobs: ['title', 'summary', 'note'] } };
const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en', languages: ['en', 'zh'] },
	models: {
		jobs: {
			description: 'A job',
			record_label: 'record.title',
			fields: {
				title: { kind: 'text', translate: true },
				summary: { kind: 'text', translate: true, optional: true },
				note: { kind: 'text', optional: true }
			},
			search: { text: ['title', 'summary'] }
		}
	},
	relationships: {},
	exposures: {
		jobs: {
			queries: {
				default: { jobs: { fields: 'all' } },
				brief: { jobs: { fields: ['title', 'note'] } }
			},
			create: columns,
			update: columns,
			erase: { fields: ['title', 'summary'] }
		}
	},
	policies: {
		brief: {
			audience: 'member',
			description: 'Reads no summary',
			grants: { jobs: { queries: { brief: {} } } }
		},
		requester: {
			audience: 'member',
			description: 'Requests',
			grants: { jobs: { queries: { default: {} }, update: { verdict: true } } }
		},
		reviewer: {
			audience: 'member',
			description: 'Reviews',
			grants: { jobs: { queries: { default: {} } } }
		}
	},
	integrations: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};
const guest = program(`export default { policy: { requester: { grants: { jobs: { update: {
	verdict: function* (_rows, ctx) { return ctx.approve({ steps: [{ name: 'Manager', teams: ['managers'] }] }); }
} } } } } };`);

/** What the scripted model knows: each text in English and in Chinese; a code is the same in both. */
const WORDS: readonly (readonly [en: string, zh: string])[] = [
	['Water pump valve leaking', '水泵阀门漏水'],
	['Gate hinge broken', '大门铰链断裂'],
	['Roof drain blocked', '屋顶排水口堵塞'],
	['New padlock fitted', '已换新锁'],
	['ACME-7', 'ACME-7']
];
const translate = (text: string) => {
	const words = WORDS.find((pair) => pair.includes(text));
	if (words === undefined) throw new Error(`the scripted model does not know '${text}'`);
	const [en, zh] = words;
	return text === en ? { of: 'en', to: { en: '', zh } } : { of: 'zh', to: { en, zh: '' } };
};
const Prompt = Schema.fromJsonString(
	Schema.Struct({ texts: Schema.Array(Schema.Struct({ n: Schema.Number, text: Schema.String })) })
);
const COST = 0.01;
/** The texts of each call, and what happens to the workspace while the model writes. */
const calls: string[][] = [];
let meanwhile: Effect.Effect<unknown> = Effect.void;
let reply = (texts: readonly { readonly n: number; readonly text: string }[]): Json => ({
	texts: texts.map(({ n, text }) => ({ n, ...translate(text) }))
});
const ports = Layer.succeed(Ai, {
	ask: respond_system_1,
	maxChoices: undefined,
	models: ['fast'],
	deciders: Effect.succeed({ models: [], default: '' }),
	catalog: Effect.succeed({ models: [{ id: 'fast', label: 'Fast' }], default: 'fast' }),
	embed: () => Port.unavailable('ai.embed'),
	infer: (request) =>
		Stream.fromEffect(
			Effect.gen(function* () {
				const { texts } = yield* Schema.decodeUnknownEffect(Prompt)(
					request.messages[0]?.content
				).pipe(Effect.mapError(Port.failure('ai')));
				calls.push(texts.map(({ text }) => text));
				yield* meanwhile;
				return {
					_tag: 'Response' as const,
					response: {
						content: JSON.stringify(reply(texts)),
						tool_calls: [],
						finish: 'stop' as const,
						usage: { input: 1, output: 1, cost: COST }
					}
				};
			})
		)
});
const workspace = Layer.unwrap(
	guest.pipe(Effect.map((guest) => TestWorkspace.layer({ manifest, guest, ports })))
);

const Translations = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String));
const Jobs = Schema.Struct({
	jobs: Schema.Struct({
		rows: Schema.Array(
			Schema.Struct({
				title: Schema.String,
				$i18n: Schema.optionalKey(Translations)
			})
		)
	})
});
const committed = (outcome: ActOutcome) => {
	const id = outcome.kind === 'committed' ? outcome.records[0]?.id : undefined;
	if (id === undefined) throw new Error(JSON.stringify(outcome));
	return id;
};
const setup = Effect.gen(function* () {
	const context = yield* Effect.context<TestWorkspace | WorkspaceServices>(),
		t = Context.get(context, TestWorkspace),
		route = yield* route_fixture(context),
		callables = Context.get(context, Callables),
		admin = (yield* t.as(t.admin)).authority;
	calls.length = 0;
	meanwhile = Effect.void;
	const sql = (text: string, ...params: Json[]) => t.db.write({ text, params });
	yield* sql('TRUNCATE jobs, sys_run, fus_history, sys_notification CASCADE');
	yield* sql(`DELETE FROM sys_config WHERE key LIKE 'agent%' OR key LIKE 'translate%'`);
	const act = (
		verb: 'create' | 'update' | 'erase',
		input: Json,
		authority: Authority = admin
	): Effect.Effect<ActOutcome> => {
		const key = randomUUID(),
			now = t.clock.now();
		return callables
			.acts(
				one_act({
					model: 'jobs',
					verb,
					input,
					authority,
					key,
					issuedAt: now,
					invocationId: key,
					bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
				})
			)
			.pipe(
				Effect.provide(context),
				Effect.map(({ outcome }) => outcome),
				Effect.orDie
			);
	};
	const create = (row: Json) => Effect.map(act('create', [row]), committed);
	const update = (id: string, set: Json, authority?: Authority) =>
		act('update', [{ target: id, set }], authority);
	const run = Effect.gen(function* () {
		const handler = yield* translateRun;
		return yield* handler({}, { id: randomUUID(), starter: null });
	}).pipe(Effect.provide(context));
	/** What the row itself keeps. */
	const kept = (id: string) =>
		t.db.value(Schema.NullOr(Translations), {
			text: 'SELECT fus_i18n FROM jobs WHERE id::text = $1',
			params: [id]
		});
	const queued = t.db.value(Schema.Number, {
		text: `SELECT count(*)::int FROM sys_run WHERE automation = 'fuselage.translate' AND state = 'queued'`,
		params: []
	});
	const history = t.db.value(Schema.String, {
		text: `SELECT coalesce(string_agg(changes::text, ' '), '') FROM fus_history`,
		params: []
	});
	/** The jobs a page reads. */
	const page = (request: { readonly [option: string]: Json }, authority: Authority = admin) =>
		q_reply(route, authority, {
			reads: [{ m: 'view', a: [{ jobs: { fields: ['title'], limit: 10, ...request } }] }]
		}).pipe(
			Effect.flatMap((reply) => Schema.decodeUnknownEffect(Jobs)(reply.answers[0])),
			Effect.map(({ jobs }) => jobs.rows)
		);
	return { context, t, admin, sql, act, create, update, run, kept, queued, history, page };
});

layer(workspace, { excludeTestServices: true })('translate', (it) => {
	it.effect(
		'an open list shows the translation, also when the row is saved while the model writes; revision and history stay',
		() =>
			Effect.gen(function* () {
				const { context, t, admin, create, update, run, queued, history } = yield* setup;
				const live = Context.get(context, Live);
				const id = yield* create({ title: 'Water pump valve leaking' });
				expect(yield* queued).toBe(1);
				yield* t.settled();
				const hello = yield* Deferred.make<string>();
				let image: Json | undefined;
				yield* live.connect(admin).pipe(
					Stream.runForEach((frame) =>
						Effect.gen(function* () {
							if (frame.t === 'hello') yield* Deferred.succeed(hello, frame.conn);
							if (frame.t === 'answer') image = frame.value;
							if (frame.t === 'delta') image = patched(image, frame.ops, 'page') ?? image;
						})
					),
					Effect.provide(context),
					Effect.forkScoped
				);
				yield* live
					.register(yield* Deferred.await(hello), 'list', {
						read: yield* lower_read(manifest, 'view', [{ jobs: { fields: ['title'], limit: 10 } }])
					})
					.pipe(Effect.provide(context));
				const shown = Effect.gen(function* () {
					yield* t.settled();
					yield* live.settled;
					yield* live.reached(admin);
					yield* Effect.repeat(Effect.yieldNow, { times: 20 });
					return (yield* Schema.decodeUnknownEffect(Jobs)(image)).jobs.rows;
				}).pipe(Effect.provide(context));
				expect((yield* shown)[0]?.$i18n?.['title']).toBeUndefined();
				// a save of another field while the model writes: the translation is still that of the title
				meanwhile = update(id, { note: 'Seen by the review' });
				expect(yield* run).toEqual({ translated: 1 });
				expect(yield* shown).toMatchObject([
					{
						title: 'Water pump valve leaking',
						$i18n: { title: { of: 'en', zh: '水泵阀门漏水' } }
					}
				]);
				expect(
					yield* t.db.value(Schema.Number, { text: 'SELECT revision FROM jobs', params: [] })
				).toBe(2);
				expect(yield* history).not.toContain('水泵');
				// a text changed meanwhile keeps nothing made from its old wording
				meanwhile = update(id, { title: 'Gate hinge broken' });
				yield* update(id, { title: 'Roof drain blocked' });
				expect(yield* run).toEqual({ translated: 0 });
				expect((yield* shown)[0]?.$i18n?.['title']).toBeUndefined();
			}).pipe(Effect.scoped)
	);

	it.effect('nobody’s own words are rewritten, and a second run asks for nothing', () =>
		Effect.gen(function* () {
			const { sql, create, update, run, kept, queued } = yield* setup;
			const id = yield* create({ title: '水泵阀门漏水', summary: 'ACME-7' });
			expect(yield* run).toEqual({ translated: 1 });
			const translated = {
				title: { of: 'zh', en: 'Water pump valve leaking' },
				summary: { of: 'en' }
			};
			expect(yield* kept(id)).toEqual(translated);
			yield* sql('DELETE FROM sys_run');
			yield* update(id, { note: 'No text to translate' });
			expect(yield* queued).toBe(0);
			expect(yield* run).toEqual({ translated: 0 });
			expect(calls).toEqual([['水泵阀门漏水', 'ACME-7']]);
			// translations made for other marks or languages are made again
			yield* sql(
				`UPDATE sys_config SET value = '{"jobs":"title en,zh"}' WHERE key = 'translate.marks'`
			);
			expect(yield* run).toEqual({ translated: 1 });
			expect(yield* kept(id)).toEqual(translated);
			expect(calls).toHaveLength(2);
		})
	);

	it.effect(
		'search finds a row in either language, and never by a word the reader may not read',
		() =>
			Effect.gen(function* () {
				const { t, create, run, page } = yield* setup;
				yield* create({ title: 'Water pump valve leaking' });
				yield* create({ title: '大门铰链断裂', summary: '已换新锁' });
				yield* run;
				const brief = (yield* t.as(t.member(['brief']))).authority;
				const found = (search: string, authority?: Authority) =>
					page(authority === undefined ? { search } : { search, query: 'brief' }, authority).pipe(
						Effect.map((rows) => rows.map(({ title }) => title))
					);
				for (const reader of [undefined, brief]) {
					expect(yield* found('water pump', reader)).toEqual(['Water pump valve leaking']);
					expect(yield* found('水泵', reader)).toEqual(['Water pump valve leaking']);
					expect(yield* found('hinge', reader)).toEqual(['大门铰链断裂']);
				}
				for (const word of ['新锁', 'padlock']) {
					expect(yield* found(word)).toEqual(['大门铰链断裂']);
					expect(yield* found(word, brief)).toEqual([]);
				}
				expect(yield* page({ query: 'brief', search: 'hinge' }, brief)).toEqual([
					expect.objectContaining({ $i18n: { title: { of: 'zh', en: 'Gate hinge broken' } } })
				]);
			})
	);

	it.effect(
		'a waiting change is translated; a rejection, raw SQL and an erase leave nothing made from what they removed',
		() =>
			Effect.gen(function* () {
				const { context, t, sql, act, create, update, run, kept, queued, history, page } =
					yield* setup;
				yield* sql(teams_sql(TEAMS));
				yield* sql(
					"INSERT INTO sys_user (id,name,kind,team) VALUES ($1,'Requester','staff','requesters'),($2,'Manager','staff','managers') ON CONFLICT (id) DO NOTHING",
					requesterId,
					managerId
				);
				const person = (id: string, team: string, policy: string) =>
					compile_authority(
						manifest,
						{
							actor: {
								kind: 'member',
								id,
								email: null,
								phone: null,
								external: false,
								teams: [team],
								team_path: [team],
								admin: false,
								party: null
							},
							policies: [policy],
							admin: false
						},
						id
					);
				const requester = yield* person(requesterId, 'requesters', 'requester'),
					manager = yield* person(managerId, 'managers', 'reviewer');
				const id = yield* create({ title: 'Water pump valve leaking' });
				yield* run;
				const held = yield* update(id, { title: 'Gate hinge broken' }, requester);
				if (held.kind !== 'pending_approval') throw new Error(JSON.stringify(held));
				yield* run;
				// a print holds what was written
				expect(yield* page({}, { ...manager, render: true })).toEqual([
					expect.not.objectContaining({ $i18n: expect.anything() })
				]);
				// both wordings, each with its own translation
				expect(yield* page({}, manager)).toMatchObject([
					{ title: 'Gate hinge broken', $i18n: { title: { zh: '大门铰链断裂' } } }
				]);
				expect(yield* page({ as_of: 'approved' }, manager)).toMatchObject([
					{ title: 'Water pump valve leaking', $i18n: { title: { zh: '水泵阀门漏水' } } }
				]);

				yield* sql('DELETE FROM sys_run');
				yield* Context.get(context, Approvals)
					.decide({
						request_id: held.request_id,
						decision: 'reject',
						reason: 'No',
						authority: manager,
						now: t.clock.now()
					})
					.pipe(Effect.provide(context));
				expect(yield* kept(id)).toEqual({});
				expect(yield* queued).toBe(1);
				yield* run;
				expect(yield* kept(id)).toEqual({ title: { of: 'en', zh: '水泵阀门漏水' } });

				yield* sql("UPDATE jobs SET title = '屋顶排水口堵塞' WHERE id::text = $1", id);
				expect(yield* kept(id)).toEqual({});
				yield* run;
				expect(yield* kept(id)).toEqual({ title: { of: 'zh', en: 'Roof drain blocked' } });

				committed(yield* act('erase', { target: id, set: { title: 'ACME-7' } }));
				expect(yield* kept(id)).toEqual({});
				// a purge waits until the audit store has every write of the record
				yield* recoverAudit(t.db).pipe(Effect.provide(context));
				const left = yield* history;
				for (const [en, zh] of WORDS.slice(0, 3)) {
					expect(left).not.toContain(en);
					expect(left).not.toContain(zh);
				}
				yield* run;
				expect(yield* kept(id)).toEqual({ title: { of: 'en' } });
			})
	);

	it.effect(
		'at the month’s limit new texts wait, what is translated stays, administrators hear it once, and the next month goes on',
		() =>
			Effect.gen(function* () {
				const { t, sql, create, update, run, kept } = yield* setup;
				yield* sql(
					"INSERT INTO sys_user (id, email, name, kind, active, admin) VALUES ('boss', 'boss@example.com', 'Boss', 'staff', true, true) ON CONFLICT (id) DO NOTHING"
				);
				yield* saveAgentSettings(t.db, { ...(yield* agentSettings(t.db)), translation: COST });
				const first = yield* create({ title: 'Water pump valve leaking' });
				yield* run;
				const second = yield* create({ title: 'Gate hinge broken' });
				yield* update(first, { summary: 'New padlock fitted' });
				const waits = { translated: 0, waits: 'the monthly limit is reached' };
				expect(yield* run).toEqual(waits);
				expect(yield* run).toEqual(waits);
				expect(calls).toHaveLength(1);
				expect(yield* kept(first)).toEqual({ title: { of: 'en', zh: '水泵阀门漏水' } });
				expect(yield* kept(second)).toBeNull();
				expect(
					yield* t.db.value(Schema.Number, {
						text: `SELECT count(*)::int FROM sys_notification WHERE member = 'boss' AND title = 'The monthly translation limit is reached'`,
						params: []
					})
				).toBe(1);
				// the month passes
				yield* sql(`DELETE FROM sys_config WHERE key LIKE 'agent.spend.%.translation'`);
				expect(yield* run).toEqual({ translated: 2 });
				expect(yield* kept(first)).toMatchObject({ summary: { zh: '已换新锁' } });
				expect(yield* kept(second)).toEqual({ title: { of: 'en', zh: '大门铰链断裂' } });
			})
	);

	it.effect(
		'a model that answers nothing usable is asked about five texts, not again and again',
		() =>
			Effect.gen(function* () {
				const { sql, create, run, queued } = yield* setup;
				const usable = reply;
				yield* Effect.addFinalizer(() => Effect.sync(() => (reply = usable)));
				reply = () => ({ texts: 'none' });
				// a call takes one text of this length
				for (let n = 0; n < 6; n++) yield* create({ title: `${n} ${'Water pump '.repeat(1_200)}` });
				yield* sql('DELETE FROM sys_run');
				expect(yield* Effect.flip(run)).toMatchObject({ code: 'no_progress' });
				// each text with the repairs its answer is asked for
				expect(new Set(calls.flat()).size).toBe(5);
				expect(yield* queued).toBe(0);
			}).pipe(Effect.scoped)
	);

	it.effect('a text of blanks alone is never asked about', () =>
		Effect.gen(function* () {
			const { create, run } = yield* setup;
			yield* create({ title: 'ACME-7', summary: '\n\t ' });
			yield* run;
			expect(yield* run).toEqual({ translated: 0 });
			expect(calls).toEqual([['ACME-7']]);
		})
	);
});
