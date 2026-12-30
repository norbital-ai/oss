// An anonymous visitor's page calls the `mode: 'call'` automations its public policies name, and starts nothing else.
// Over HTTP on PGlite, as a visitor's browser sends it.
import { randomUUID } from 'node:crypto';
import { expect, layer } from '@effect/vitest';
import { Effect, Layer, Logger, Result, Schema } from 'effect';
import { uuidv7 } from '@norbital-ai/host-api';
import type { Json } from '../src/decl/values.ts';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { Callables } from '../src/engine/services.ts';
import { OperationOutputs } from '../src/protocol/output-contract.ts';
import { RATE_LIMITED } from '../src/protocol/wire.ts';
import { SHELL } from '../src/shell/nav.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { KitInvalid, TestWorkspace } from '../../fuselage-cli/src/test/index.ts';

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: {
			tz: 'UTC',
			locale: 'en',
			limits: { tracking: { act: { rate: '3/h', per: 'ip' } } }
		},
		models: {
			deliveries: {
				description: 'A delivery',
				record_label: 'record.number',
				fields: { number: { kind: 'text' }, token: { kind: 'text' }, consignee: { kind: 'text' } }
			}
		},
		relationships: {},
		exposures: { deliveries: { queries: { default: { deliveries: { fields: 'all' } } } } },
		integrations: {},
		policies: {
			tracking: {
				audience: 'visitor',
				description: 'Track a delivery by its token',
				grants: {}
			},
			tracker: {
				audience: 'system',
				description: 'What tracking reads',
				grants: { deliveries: { queries: { default: {} } } }
			}
		},
		automations: {
			track: {
				mode: 'call',
				description: 'The delivery a token names',
				input: { token: { kind: 'text' } },
				output: { kind: 'object', fields: { number: { kind: 'text' } } },
				policies: ['tracker'],
				starters: ['tracking']
			},
			list: {
				mode: 'call',
				description: 'Every delivery, for staff',
				output: { kind: 'text' },
				policies: ['tracker']
			},
			// the build refuses a visitor starter on a job; the host refuses it too
			resync: { description: 'A job', policies: ['tracker'], starters: ['tracking'] }
		},
		custom_fields: {},
		agent: { skills: {} },
		apps: {
			tracking: {
				title: 'Tracking',
				description: 'Track a delivery',
				icon: 'x',
				audience: { public: ['tracking'] },
				pages: { status: { title: 'Status' } }
			}
		}
	})
);

const ORIGIN = 'https://acme.example';
const workspace = Layer.unwrap(
	program(`export default {
	automation: {
		track: { body: function* (input, ctx) {
			if (input.token === 'boom') throw new Error('the courier database is at 10.0.0.5');
			const deliveries = yield* ctx.query.deliveries({ name: 'default', where: { token: { eq: input.token } }, limit: 1 });
			const [found] = deliveries.rows;
			return found === undefined ? yield* ctx.refuse('tracking.unknown') : { number: found.number, consignee: found.consignee };
		} },
		list: { body: function* () { return 'every delivery'; } },
		resync: { body: function* () {} }
	}
};`).pipe(
		Effect.map((guest) =>
			TestWorkspace.layer({
				manifest,
				guest,
				host: { public_url: ORIGIN },
				seed: {
					deliveries: [
						{
							id: '0199a000-0000-4000-8000-0000000000d1',
							number: 'D-1',
							token: 'tok-1',
							consignee: 'Ada'
						}
					]
				}
			})
		)
	)
);

const send = (
	path: string,
	address: string,
	init: {
		readonly method?: string;
		readonly headers?: Record<string, string>;
		readonly body?: Json;
	}
) =>
	Effect.gen(function* () {
		const t = yield* TestWorkspace;
		const res = yield* t.handle(
			new Request(`${ORIGIN}${path}`, {
				method: init.method ?? 'POST',
				headers: { 'content-type': 'application/json', ...init.headers },
				...(init.body === undefined ? {} : { body: JSON.stringify(init.body) })
			}),
			{ address }
		);
		const text = yield* Effect.tryPromise({
			try: () => res.text(),
			catch: (error) => new KitInvalid({ message: String(error) })
		});
		const body: unknown = text === '' ? null : JSON.parse(text);
		return {
			status: res.status,
			body,
			retry_after: res.headers.get('retry-after'),
			cookie: res.headers
				.getSetCookie()
				.map((cookie) => cookie.split(';')[0] ?? '')
				.join('; ')
		};
	});
/** A visitor on the tracking app's page, at one address: its boot, and what its browser sends from there. */
const visitor = (address: string) =>
	Effect.gen(function* () {
		const t = yield* TestWorkspace;
		const boot = yield* send(`${SHELL}?app=tracking`, address, { method: 'GET' });
		const post = (path: string, body: Json) =>
			send(path, address, {
				headers: {
					cookie: boot.cookie,
					'Fuselage-App': 'tracking',
					'Idempotency-Key': randomUUID()
				},
				body
			});
		const run = (automation: string, input: Json, id?: string) =>
			post('/__fuselage/act', {
				callable: 'run',
				input: { automation, input, ...(id === undefined ? {} : { id }) },
				issued_at: t.clock.now()
			});
		return { boot, post, run };
	});
const Boot = Schema.Struct({
	value: Schema.Struct({
		startable: Schema.Array(Schema.Json),
		operation_outputs: OperationOutputs
	})
});
const FORBIDDEN = { status: 403, body: { error: { code: 'forbidden' } } };

layer(workspace, { excludeTestServices: true })("a public page's calls", (it) => {
	it.effect(
		'answer exactly the declared output of a call its public policy names, and grant no read',
		() =>
			Effect.gen(function* () {
				const v = yield* visitor('203.0.113.1');
				const { value } = yield* Schema.decodeUnknownEffect(Boot)(v.boot.body);
				expect(Object.keys(value.operation_outputs.automations)).toEqual(['track']);
				expect(value.startable).toEqual([]);

				// the body returns the consignee too, which the declared output leaves out
				expect((yield* v.run('track', { token: 'tok-1' })).body).toEqual({
					outcome: { kind: 'committed', output: { number: 'D-1' }, records: [] },
					v: expect.any(Number)
				});
				expect(yield* v.run('track', { token: 7 })).toMatchObject({
					status: 400,
					body: { outcome: { kind: 'refused', code: 'invalid_input' } }
				});
				expect(
					yield* v.post('/__fuselage/q', { reads: [{ m: 'view', a: [{ deliveries: {} }] }] })
				).toMatchObject(FORBIDDEN);
			})
	);

	it.effect(
		'start no job, no automation the policy leaves out, and no sync: each refused alike',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace,
					v = yield* visitor('203.0.113.2'),
					id = uuidv7(Date.parse(t.clock.now()));
				expect(yield* v.run('resync', {}, id)).toMatchObject(FORBIDDEN);
				expect(yield* v.run('list', {})).toMatchObject(FORBIDDEN);
				expect(yield* v.run('nothing_by_this_name', {})).toMatchObject(FORBIDDEN);
				expect(
					yield* v.post('/__fuselage/sync', { model: 'deliveries', sync: 'carrier', id, input: {} })
				).toMatchObject(FORBIDDEN);
			})
	);

	it.effect('start nothing else in the engine, whatever reaches it past the page', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace,
				calls = yield* Callables,
				{ authority } = yield* t.visitor('tracking'),
				now = t.clock.now(),
				id = uuidv7(Date.parse(now)),
				bindings = { now, today: now.slice(0, 10), tz: 'UTC' };
			const refused = { kind: 'refused', code: 'forbidden' };
			expect(
				yield* calls.start({ automation: 'resync', runs: [{ id, input: {} }], authority, bindings })
			).toMatchObject(refused);
			expect(
				yield* calls.admitAutomation({ automation: 'list', inputs: [{}], authority, bindings })
			).toMatchObject(refused);
			expect(
				yield* calls.sync_control({
					model: 'deliveries',
					sync: 'carrier',
					id,
					input: {},
					authority,
					bindings
				})
			).toMatchObject(refused);
			const runs = yield* t.db.read([
				{ text: "SELECT id FROM sys_run WHERE automation IN ('resync', 'list')", params: [] }
			]);
			expect(runs[0]?.rows).toEqual([]);
		})
	);

	it.effect(
		'tell the visitor that one failed, never what it threw; the host and the workspace hear it',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const v = yield* visitor('203.0.113.5');
				const told: unknown[] = [];
				const answer = yield* v
					.run('track', { token: 'boom' })
					.pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => told.push(message))])));
				expect(answer.status).toBe(500);
				expect(answer.body).toEqual({
					error: { code: 'guest_error', message: 'Workspace code failed.' }
				});
				expect(told).toMatchObject([[{ _tag: 'FuselageError', code: 'guest_error' }]]);
				expect(t.fakes.logs.at(-1)).toMatchObject({
					event: 'call.failed',
					attributes: { automation: 'track', message: 'the courier database is at 10.0.0.5' }
				});
			})
	);

	it.effect("count against the public policy's act limit, per address", () =>
		Effect.gen(function* () {
			const v = yield* visitor('203.0.113.3');
			const answers = yield* Effect.forEach([1, 2, 3, 4], () => v.run('track', { token: 'tok-1' }));
			expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 429]);
			expect(answers[3]).toMatchObject({
				body: { error: { code: 'rate_limited', message: RATE_LIMITED } },
				retry_after: expect.stringMatching(/^\d+$/)
			});
			const elsewhere = yield* visitor('203.0.113.4');
			expect((yield* elsewhere.run('track', { token: 'tok-1' })).status).toBe(200);
		})
	);
});
