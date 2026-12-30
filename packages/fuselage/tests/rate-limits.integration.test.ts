// Rate limits over HTTP: a tiny declared limit admits two calls and refuses the third, and each path's
// refusal is pinned exactly as the client receives it (status, body, Retry-After). No model call is made.
import { randomUUID } from 'node:crypto';
import { describe, expect, it, layer } from '@effect/vitest';
import { Effect, Exit, Layer, Result, Schema, Scope, Stream } from 'effect';
import { RateWindows } from '../src/engine/access/rate.ts';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { Ai } from '../src/engine/ports.ts';
import { RATE_LIMITED } from '../src/protocol/wire.ts';
import { Port, uuidv7 } from '@norbital-ai/host-api';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { SHELL } from '../src/shell/nav.ts';
import { KitInvalid, TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { with_accounts } from './support/accounts.ts';
import { with_envoys } from './support/envoys.ts';
import { team_rows } from './support/teams.ts';

const TEAMS = {
	Writers: { name: 'Writers', policies: ['writer'] },
	Chatters: { name: 'Chatters', policies: ['chatter'] }
};

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: {
			tz: 'UTC',
			locale: 'en',
			limits: {
				writer: { act: '2/min', read: '2/min', upload: '2/min' },
				chatter: { agent: [{ rate: '2/min', per: 'actor' }] },
				reader: { read: { rate: '2/min', per: 'ip' } }
			}
		},
		models: {
			notes: {
				description: 'A note',
				record_label: 'record.title',
				fields: { title: { kind: 'text' } }
			}
		},
		relationships: {},
		exposures: {
			notes: {
				queries: { default: { notes: { fields: 'all' } } },
				create: { columns: { notes: ['title'] } }
			}
		},
		integrations: {},
		policies: {
			writer: {
				audience: 'member',
				description: 'Writes notes, two a minute',
				grants: { notes: { queries: { default: {} }, create: {} } }
			},
			chatter: {
				audience: 'member',
				description: 'Two agent posts a minute',
				grants: { notes: { queries: { default: {} } } }
			},
			reader: {
				audience: 'visitor',
				description: 'Public reads, two a minute per IP',
				grants: { notes: { queries: { default: {} } } }
			}
		},
		automations: {},
		apps: {
			site: {
				title: 'Site',
				description: 'Public notes',
				icon: 'i',
				audience: { public: ['reader'] },
				pages: { home: { title: 'Home' } }
			}
		},
		custom_fields: {},
		agent: { internal: 'You help.', skills: {} }
	})
);

const ORIGIN = 'https://acme.example';
const workspace = TestWorkspace.layer({
	manifest,
	seed: { sys_team: team_rows(TEAMS) },
	host: { public_url: ORIGIN }
});
type Answer = { status: number; body: unknown; retry_after: string | null };
const send = (
	path: string,
	init: { method?: string; headers?: Record<string, string>; body?: unknown }
) =>
	Effect.gen(function* () {
		const t = yield* TestWorkspace;
		const res = yield* t.handle(
			new Request(`${ORIGIN}${path}`, {
				method: init.method ?? 'POST',
				headers: { 'content-type': 'application/json', ...init.headers },
				...(init.body === undefined ? {} : { body: JSON.stringify(init.body) })
			}),
			{ address: '203.0.113.9' }
		);
		const text = yield* Effect.tryPromise({
			try: () => res.text(),
			catch: (e) => new KitInvalid({ message: String(e) })
		});
		const answer: Answer = {
			status: res.status,
			body: text === '' ? null : JSON.parse(text),
			retry_after: res.headers.get('retry-after')
		};
		return {
			answer,
			cookies: res.headers.getSetCookie().map((cookie) => {
				const end = cookie.indexOf(';');
				return end < 0 ? cookie : cookie.slice(0, end);
			})
		};
	});
const act = (cookie: string, callable: string, input: unknown) =>
	Effect.gen(function* () {
		const t = yield* TestWorkspace;
		return (yield* send('/__fuselage/act', {
			headers: { cookie, 'Idempotency-Key': randomUUID() },
			body: {
				...(callable === 'notes.create' ? { acts: { [callable]: input } } : { callable, input }),
				issued_at: t.clock.now()
			}
		})).answer;
	});
const statuses = (answers: readonly Answer[]) => answers.map((a) => a.status);

layer(workspace)('rate limits over HTTP', (it) => {
	describe('declared tiny limits', () => {
		it.effect(
			'act 2/min: the third act is a 429 refused outcome with Retry-After; the persisted bucket stops at 2',
			() =>
				Effect.gen(function* () {
					const t = yield* TestWorkspace;
					const cookie = yield* t.session(t.member(['writer'], { teams: ['Writers'] }).id);
					const answers: Answer[] = [];
					for (const title of ['a', 'b', 'c'])
						answers.push(yield* act(cookie, 'notes.create', [{ title }]));
					expect(statuses(answers)).toEqual([200, 200, 429]);
					expect(answers[2]).toEqual({
						status: 429,
						body: {
							outcome: {
								kind: 'refused',
								code: 'rate_limited',
								message: RATE_LIMITED
							},
							v: expect.any(Number)
						},
						retry_after: expect.stringMatching(/^[1-9]\d*$/)
					});
					const [rows] = yield* t.db.read([
						{ text: `SELECT rule, n FROM fus_rate WHERE rule LIKE 'act:%'`, params: [] }
					]);
					expect(rows?.rows).toEqual([{ rule: 'act:2/min:actor', n: 2 }]);
					// another member's bucket is their own
					const other = yield* t.session(t.member(['writer'], { teams: ['Writers'] }).id);
					expect((yield* act(other, 'notes.create', [{ title: 'd' }])).status).toBe(200);
				})
		);

		it.effect('read 2/min for a member: the third /q is a 429 per actor, with Retry-After', () =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const q = (cookie: string) =>
					send('/__fuselage/q', {
						headers: { cookie },
						body: { reads: [{ m: 'view', a: [{ notes: {} }] }] }
					}).pipe(Effect.map((r) => r.answer));
				const cookie = yield* t.session(t.member(['writer'], { teams: ['Writers'] }).id);
				const answers = [yield* q(cookie), yield* q(cookie), yield* q(cookie)];
				expect(statuses(answers)).toEqual([200, 200, 429]);
				expect(answers[2]).toEqual({
					status: 429,
					body: { error: { code: 'rate_limited', message: RATE_LIMITED } },
					retry_after: expect.stringMatching(/^[1-9]\d*$/)
				});
				// a live registration is a read on the same bucket
				expect(
					(yield* send('/__fuselage/live', { headers: { cookie }, body: { conn: randomUUID() } }))
						.answer.status
				).toBe(429);
				// another member's bucket is their own
				const other = yield* t.session(t.member(['writer'], { teams: ['Writers'] }).id);
				expect((yield* q(other)).status).toBe(200);
			})
		);

		it.effect(
			'an API key is counted as a member is: each key has its own reads, saves and uploads',
			() =>
				Effect.gen(function* () {
					const t = yield* TestWorkspace;
					const admin = yield* t.session(t.member([], { admin: true }).id);
					const issued = Effect.fn(function* (name: string) {
						const { answer } = yield* send(`${SHELL}/settings`, {
							headers: { cookie: admin },
							body: { op: 'issueKey', input: { name, team: 'Writers' } }
						});
						const { value } = yield* Schema.decodeUnknownEffect(
							Schema.Struct({ value: Schema.Struct({ key: Schema.String }) })
						)(answer.body);
						return { authorization: `Bearer ${value.key}` };
					});
					const key = yield* issued('nightly');
					const read = (headers: Record<string, string>) =>
						send('/__fuselage/q', {
							headers,
							body: { reads: [{ m: 'view', a: [{ notes: {} }] }] }
						}).pipe(Effect.map((r) => r.answer));
					const save = send('/__fuselage/act', {
						headers: { ...key, 'Idempotency-Key': uuidv7() },
						body: { acts: { 'notes.create': [{ title: 'k' }] }, issued_at: t.clock.now() }
					}).pipe(Effect.map((r) => r.answer));
					const upload = send('/__fuselage/files/notes.title', {
						method: 'PUT',
						headers: { ...key, 'Idempotency-Key': uuidv7() },
						body: {}
					}).pipe(Effect.map((r) => r.answer));
					const reads = [yield* read(key), yield* read(key), yield* read(key)];
					expect(statuses(reads)).toEqual([200, 200, 429]);
					expect(reads[2]?.retry_after).toMatch(/^[1-9]\d*$/);
					expect(statuses([yield* save, yield* save, yield* save])).toEqual([200, 200, 429]);
					expect(statuses([yield* upload, yield* upload, yield* upload])[2]).toBe(429);
					expect((yield* read(yield* issued('weekly'))).status).toBe(200);
				})
		);

		it.effect(
			'a refusal the statement decides (a persisted bucket already full) also names Retry-After',
			() =>
				Effect.gen(function* () {
					const t = yield* TestWorkspace;
					const writer = t.member(['writer'], { teams: ['Writers'] });
					const cookie = yield* t.session(writer.id);
					const now = Date.parse(t.clock.now());
					yield* t.db.write({
						text: `INSERT INTO fus_rate (rule, bucket, window_start, n) VALUES ('act:2/min:actor', $1, $2::timestamptz, 2)`,
						params: [writer.id, new Date(now - (now % 60_000)).toISOString()]
					});
					expect(yield* act(cookie, 'notes.create', [{ title: 'x' }])).toEqual({
						status: 429,
						body: {
							outcome: { kind: 'refused', code: 'rate_limited', message: RATE_LIMITED },
							v: expect.any(Number)
						},
						retry_after: expect.stringMatching(/^[1-9]\d*$/)
					});
				})
		);

		it.effect(
			'agent 2/min: the third sys_message.post is refused before any model call; refusals count',
			() =>
				Effect.gen(function* () {
					const t = yield* TestWorkspace;
					const cookie = yield* t.session(t.member(['chatter'], { teams: ['Chatters'] }).id);
					// an unknown conversation: the post is charged, then refused not_found; no turn starts
					const post = act(cookie, 'sys_message.post', { conversation: randomUUID(), text: 'hi' });
					const answers = [yield* post, yield* post, yield* post];
					expect(statuses(answers)).toEqual([404, 404, 429]);
					expect(answers[2]).toEqual({
						status: 429,
						body: {
							outcome: {
								kind: 'refused',
								code: 'rate_limited',
								message: RATE_LIMITED
							},
							v: expect.any(Number)
						},
						retry_after: expect.stringMatching(/^[1-9]\d*$/)
					});
					// describing a filter draws on the same agent bucket
					expect(
						(yield* send('/__fuselage/filter/describe', {
							headers: { cookie },
							body: { model: 'notes', text: 'recent' }
						})).answer.status
					).toBe(429);
				})
		);

		it.effect('visitor read 2/min per IP: the third /q is a 429 error body with Retry-After', () =>
			Effect.gen(function* () {
				const boot = yield* send(`${SHELL}?app=site`, { method: 'GET' });
				expect(boot.answer.status).toBe(200);
				const headers = { cookie: boot.cookies.join('; '), 'Fuselage-App': 'site' };
				const answers: Answer[] = [];
				for (let i = 0; i < 3; i++)
					answers.push(
						(yield* send('/__fuselage/q', {
							headers,
							body: { reads: [{ m: 'view', a: [{ notes: {} }] }] }
						})).answer
					);
				expect(statuses(answers)).toEqual([200, 200, 429]);
				expect(answers[2]).toEqual({
					status: 429,
					body: { error: { code: 'rate_limited', message: RATE_LIMITED } },
					retry_after: expect.stringMatching(/^\d+$/)
				});
			})
		);

		it.effect('sign-in: the sixth code for one address in an hour is a 429 with Retry-After', () =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				t.member([], { email: 'flood@acme.example' });
				const answers: Answer[] = [];
				for (let i = 0; i < 6; i++)
					answers.push(
						(yield* send('/__fuselage/session/code', { body: { address: 'flood@acme.example' } }))
							.answer
					);
				expect(statuses(answers)).toEqual([200, 200, 200, 200, 200, 429]);
				expect(answers[5]).toEqual({
					status: 429,
					body: { error: { code: 'rate_limited', message: RATE_LIMITED } },
					retry_after: expect.stringMatching(/^\d+$/)
				});
			})
		);
	});
});

describe('RateWindows', () => {
	const charge = (bucket: string, windowMs = 60_000) => [
		{ rule: 'read:2/min:actor', bucket, limit: 2, windowMs }
	];
	it('stays bounded: when full, ended windows go first, then the oldest until half remain', () => {
		const w = new RateWindows(4);
		w.charge(charge('a', 1_000), 0);
		w.charge(charge('b', 1_000), 0);
		w.charge(charge('c'), 0);
		w.charge(charge('d'), 0);
		expect(w.size).toBe(4);
		// a and b ended at 1 000: dropped; c and d stay open and keep counting
		w.charge(charge('e'), 1_500);
		expect(w.size).toBe(3);
		w.charge(charge('c'), 1_500);
		expect(w.charge(charge('c'), 1_500)).toEqual({ ok: false, retryAfter: 59 });
		// nothing ended: the oldest go until half remain
		w.charge(charge('f'), 2_000);
		w.charge(charge('g'), 2_000);
		expect(w.size).toBeLessThanOrEqual(4);
		for (let i = 0; i < 1_000; i++) w.charge(charge(`x${i}`), 2_000);
		expect(w.size).toBeLessThanOrEqual(4);
	});
	it('a hit does not reorder: counts persist across hits within the window', () => {
		const w = new RateWindows();
		expect(w.charge(charge('a'), 0)).toEqual({ ok: true });
		expect(w.charge(charge('a'), 10_000)).toEqual({ ok: true });
		expect(w.charge(charge('a'), 20_000)).toEqual({ ok: false, retryAfter: 40 });
		// the next window starts over
		expect(w.charge(charge('a'), 60_000)).toEqual({ ok: true });
	});
	it('load restores persisted open windows', () => {
		const w = new RateWindows();
		w.load([{ rule: 'read:2/min:actor', bucket: 'a', start: 60_000, n: 2 }], 60_000);
		expect(w.charge(charge('a'), 61_000)).toEqual({ ok: false, retryAfter: 59 });
	});
});

// Automations: only a manual start counts, against the per-automation quota for the starter. Cron and
// model effect runs, and the acts any run's body performs, are never limited.
const runs = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en', limits: { worker: { act: '1000/min' } } },
		models: {
			notes: {
				description: 'A note',
				record_label: 'record.title',
				fields: { title: { kind: 'text' } }
			},
			logs: {
				description: 'A log line',
				record_label: 'record.title',
				fields: { title: { kind: 'text' } }
			}
		},
		relationships: {},
		exposures: {
			notes: {
				queries: { default: { notes: { fields: 'all' } } },
				create: { columns: { notes: ['title'] }, effect: true }
			},
			logs: {
				queries: { default: { logs: { fields: 'all' } } },
				create: { columns: { logs: ['title'] } }
			}
		},
		integrations: {},
		policies: {
			worker: {
				audience: 'member',
				description: 'Writes notes and logs, starts the manual automation',
				grants: {
					notes: { queries: { default: {} }, create: {} },
					logs: { queries: { default: {} }, create: {} }
				}
			}
		},
		automations: {
			manual: { description: 'Logs three lines', policies: ['worker'], starters: ['worker'] },
			tick: {
				description: 'Logs three lines',
				on: [{ cron: '* * * * *' }],
				policies: ['worker']
			}
		},
		apps: {},
		custom_fields: {},
		agent: { internal: 'You help.', skills: {} }
	})
);
const lines = (tag: string) =>
	`function* (_, ctx) { for (const i of [1, 2, 3]) yield* ctx.create.logs([{ title: '${tag}' + i }]); }`;
const automations = Effect.gen(function* () {
	return TestWorkspace.layer({
		manifest: runs,
		guest: yield* program(
			`export default { model: { notes: { bodies: { effect: { create: ${lines('r')} } } } }, automation: { manual: { body: ${lines('m')} }, tick: { body: ${lines('t')} } } };`
		),
		seed: { sys_team: team_rows({ Workers: { name: 'Workers', policies: ['worker'] } }) },
		host: { public_url: ORIGIN },
		now: '2026-10-29T08:00:30.000Z'
	});
});

layer(Layer.unwrap(automations))('automation limits', (it) => {
	it.effect(
		'a manual start beyond the quota is a 429 with Retry-After; cron and effect runs and run bodies are unaffected',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const cookie = yield* t.session(t.member(['worker'], { teams: ['Workers'] }).id);
				const start = () =>
					act(cookie, 'run', {
						automation: 'manual',
						id: uuidv7(Date.parse(t.clock.now())),
						input: {}
					});
				const answers = yield* Effect.forEach(Array.from({ length: 30 }), start);
				expect(statuses(answers).every((status) => status < 400)).toBe(true);
				expect(yield* start()).toEqual({
					status: 429,
					body: {
						outcome: { kind: 'refused', code: 'rate_limited', message: RATE_LIMITED },
						v: expect.any(Number)
					},
					retry_after: '30'
				});
				// Two notes run the created effect. The cron fires tick each minute.
				expect((yield* act(cookie, 'notes.create', [{ title: 'a' }, { title: 'b' }])).status).toBe(
					200
				);
				yield* t.run_due();
				t.clock.advance('1min');
				yield* t.run_due();
				t.clock.advance('1min');
				yield* t.run_due();
				const count = (prefix: string) =>
					t.db.value(Schema.Number, {
						text: `SELECT count(*)::int FROM logs WHERE title LIKE $1`,
						params: [`${prefix}%`]
					});
				// Every body act committed, including the cron ticks and the effect.
				expect(yield* count('m')).toBe(90);
				expect(yield* count('t')).toBeGreaterThanOrEqual(6);
				expect(yield* count('r')).toBeGreaterThanOrEqual(3);
			})
	);
});

// An engine closes seconds after its last request, and the next one opens with an empty memory: what each request, message
// and start charged is in the database.
const counted = Result.getOrThrow(
	decode_projected_manifest({
		workspace: {
			tz: 'UTC',
			locale: 'en',
			agent: { triage: false },
			limits: {
				worker: { agent: [{ rate: '2/min', per: 'actor' }] },
				desk: { 'envoys.receive': [{ rate: '2/min', per: 'sender' }] }
			}
		},
		models: {
			notes: {
				description: 'A note',
				record_label: 'record.title',
				fields: { title: { kind: 'text' } }
			}
		},
		relationships: {},
		exposures: { notes: { queries: { default: { notes: { fields: 'all' } } } } },
		integrations: {},
		policies: {
			worker: {
				audience: 'member',
				description: 'Talks to the assistant and starts the manual automation',
				grants: { notes: { queries: { default: {} } } }
			},
			desk: { audience: 'member', description: 'The public desk', grants: {} }
		},
		automations: {
			manual: { description: 'Does nothing', policies: ['worker'], starters: ['worker'] }
		},
		apps: {},
		custom_fields: {},
		agent: { internal: 'You help.', external: 'You help.', skills: {} }
	})
);
const answering = Layer.succeed(Ai, {
	ask: Ai.noSystem1,
	maxChoices: undefined,
	models: ['default'],
	deciders: Effect.succeed({ models: [], default: '' }),
	catalog: Port.unavailable('ai.catalog'),
	embed: () => Port.unavailable('ai.embed'),
	infer: () =>
		Stream.succeed({
			_tag: 'Response',
			response: {
				content: 'Noted.',
				tool_calls: [],
				finish: 'stop',
				usage: { input: 1, output: 1 }
			}
		})
});
describe('limits across a close', () => {
	it.live('the engine that opens next still counts this minute’s messages and starts', () =>
		Effect.scoped(
			Effect.gen(function* () {
				// this minute, which the database's own clock calls open, and well inside it
				const now = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 10_000).toISOString();
				const guest = yield* program(
						'export default { automation: { manual: { body: function* () {} } } };'
					),
					db = Layer.succeedContext(yield* Layer.build(TestDb.layer(counted)));
				const engine = () =>
					TestWorkspace.layer({
						manifest: counted,
						guest,
						db,
						ports: answering,
						host: { public_url: ORIGIN },
						now
					});
				const start = (cookie: string) =>
					act(cookie, 'run', { automation: 'manual', id: uuidv7(Date.parse(now)), input: {} });
				const post = (cookie: string, conversation: string) =>
					act(cookie, 'sys_message.post', { conversation, text: 'hi' });
				/** A stranger writes to the public desk: what became of the message. */
				const receive = Effect.fnUntraced(function* (id: string) {
					const t = yield* TestWorkspace;
					yield* t.receive('front', {
						id,
						thread: '777',
						sent_at: t.clock.now(),
						from: { handle: '777', name: null },
						text: id,
						attachments: []
					});
					t.clock.advance('2s');
					yield* t.run_due();
					return yield* t.db.rows(
						Schema.Struct({
							role: Schema.NullOr(Schema.String),
							refused: Schema.NullOr(Schema.String)
						}),
						{
							text: `SELECT role, refused FROM sys_message WHERE direction = 'inbound' AND text = $1`,
							params: [id]
						}
					);
				});
				const admitted = [{ role: 'user', refused: null }];

				const first = yield* Effect.acquireRelease(Scope.make(), (held) =>
					Scope.close(held, Exit.void)
				);
				const before = yield* Layer.build(
					with_envoys(
						with_accounts(engine(), [
							{ id: 'front', integration: 'telegram', status: { state: 'connected' } }
						]),
						[
							{
								id: '0199a000-0000-7000-8000-0000000000e1',
								accounts: ['front'],
								audience: 'public',
								name: 'Norbius',
								policies: ['desk']
							}
						]
					)
				).pipe(Scope.provide(first));
				const { cookie, conversation } = yield* Effect.gen(function* () {
					const t = yield* TestWorkspace;
					const cookie = yield* t.session(t.member(['worker'], { teams: ['Workers'] }).id);
					const { body } = yield* act(cookie, 'sys_conversation.start', {});
					const { outcome } = yield* Schema.decodeUnknownEffect(
						Schema.Struct({
							outcome: Schema.Struct({ output: Schema.Struct({ id: Schema.String }) })
						})
					)(body);
					const conversation = outcome.output.id;
					expect(
						statuses([yield* post(cookie, conversation), yield* post(cookie, conversation)])
					).toEqual([200, 200]);
					const starts = yield* Effect.forEach(Array.from({ length: 30 }), () => start(cookie));
					expect(statuses(starts).every((status) => status < 400)).toBe(true);
					expect(yield* receive('one')).toEqual(admitted);
					expect(yield* receive('two')).toEqual(admitted);
					yield* t.settled();
					return { cookie, conversation };
				}).pipe(Effect.provide(before));
				yield* Scope.close(first, Exit.void);

				yield* Effect.gen(function* () {
					expect((yield* post(cookie, conversation)).status).toBe(429);
					expect((yield* start(cookie)).status).toBe(429);
					expect(yield* receive('three')).toEqual([{ role: null, refused: 'rate_limited' }]);
				}).pipe(Effect.provide(engine()));
			})
		)
	);
});
