// Runtime mechanisms: `ctx.progress` in automations, stopping
// a queued or running run (the engine and the shell route), and the files facility over the host's files port.
import { randomUUID } from 'node:crypto';
import { describe, expect, layer } from '@effect/vitest';
import { Context, Deferred, Effect, Fiber, Layer, Option, Result, Schema } from 'effect';
import type { Json } from '../src/decl/values.ts';
import type { EngineError } from '../src/engine/errors.ts';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { Callables, Runs } from '../src/engine/services.ts';
import { WebRead } from '../src/engine/ports.ts';
import { Port } from '@norbital-ai/host-api';
import {
	TestWorkspace,
	type Kit,
	type WorkspaceServices
} from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { act_reply, route_fixture } from './support/route-fixture.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = { ops: { policies: ['ops'] } };
const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {
			notes: {
				description: 'A note',
				record_label: 'record.title',
				fields: { title: { kind: 'text' } }
			},
			docs: {
				description: 'A document',
				record_label: 'record.title',
				fields: {
					title: { kind: 'text' },
					file: { kind: 'file', accept: ['text/*'], max: '8MiB', optional: true }
				}
			},
			secrets: {
				description: 'Hidden',
				record_label: 'record.title',
				fields: {
					title: { kind: 'text' },
					file: { kind: 'file', accept: ['text/*'], max: '1MiB', optional: true }
				}
			}
		},
		relationships: {},
		exposures: {
			notes: {
				queries: { default: { notes: { fields: 'all' } } },
				create: { columns: { notes: ['title'] } }
			},
			docs: {
				queries: { default: { docs: { fields: 'all' } } },
				create: { columns: { docs: ['title', 'file'] } }
			},
			secrets: {
				queries: { default: { secrets: { fields: 'all' } } },
				create: { columns: { secrets: ['title', 'file'] } }
			}
		},
		integrations: {},
		apps: {},
		custom_fields: {},
		agent: { skills: {} },
		policies: {
			ops: {
				audience: 'member',
				description: 'Ops',
				grants: {
					notes: { queries: { default: {} }, create: {} },
					docs: { queries: { default: {} } }
				}
			}
		},
		automations: {
			report: {
				description: 'Reports progress',
				policies: ['ops'],
				starters: ['ops'],
				output: { kind: 'text' }
			},
			long: {
				description: 'Runs until stopped',
				policies: ['ops'],
				starters: ['ops'],
				input: { title: { kind: 'text' } },
				output: { kind: 'text' }
			},
			bundle: {
				description: 'Stores a file and reads it back',
				policies: ['ops'],
				starters: ['ops'],
				output: { kind: 'json' }
			},
			read_doc: {
				description: 'Reads a stored file',
				policies: ['ops'],
				starters: ['ops'],
				input: { ref: { kind: 'json' } },
				output: { kind: 'json' }
			}
		}
	})
);

const source = `import { Effect } from 'effect'; export default { automation: {
	report: { body: function* (_, ctx) { console.log('half way'); yield* ctx.progress({ ratio: 0.5, text: 'half' }); return 'done'; } },
	long: { body: function* (input, ctx) {
		yield* ctx.progress({ ratio: 0.1, text: 'start' });
		yield* ctx.web.read('https://hq.example/pause');
		if (input.title === 'progress') yield* ctx.progress({ ratio: 0.5, text: 'half' });
		yield* ctx.create.notes([{ title: input.title }]);
		return 'finished';
	} },
	bundle: { body: function* (_, ctx) {
		const ref = yield* ctx.files.put(new TextEncoder().encode('hello'), { name: 'a.txt', mime: 'text/plain', for: 'bundle' });
		const bytes = yield* ctx.files.get(ref);
		return { ref, text: new TextDecoder().decode(bytes), meta: yield* ctx.files.meta(ref), url: yield* ctx.files.url(ref),
			big: { ...(yield* ctx.files.get(ref, { max: '0KiB' }).pipe(Effect.flip)) } };
	} },
	read_doc: { body: function* ({ ref }, ctx) { return { text: new TextDecoder().decode(yield* ctx.files.get(ref)), meta: yield* ctx.files.meta(ref) }; } },
} };`;

const guest = program(source);
const required = <T>(value: T | undefined): T => {
	if (value === undefined) throw new Error('fixture value missing');
	return value;
};
const sql = (t: Kit, text: string, params: Json[] = []) =>
	t.db.rows(Schema.Record(Schema.String, Schema.Json), { text, params });
// one workspace per file: each test sets the web port's answer and filters runs by its own ids
const unused: WebRead['Service']['read'] = (url) =>
	Effect.succeed({ url, title: 'Unused', text: '' });
let answer: WebRead['Service']['read'] = unused;
const workspace = Layer.unwrap(
	Effect.map(guest, (guest) =>
		TestWorkspace.layer({
			manifest,
			guest,
			ports: Layer.succeed(WebRead, { read: (...args) => answer(...args) }),
			host: {
				public_url: 'https://acme.example',
				secure: false,
				workspace: () => ({ name: 'Acme', handle: 'acme' })
			}
		})
	)
);
const setup = (web: WebRead['Service']['read'] = unused) =>
	Effect.gen(function* () {
		answer = web;
		const context = yield* Effect.context<TestWorkspace | WorkspaceServices>();
		const t = Context.get(context, TestWorkspace),
			route = yield* route_fixture(context),
			calls = Context.get(context, Callables),
			runs = Context.get(context, Runs);
		yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
		const ops = (yield* t.as(t.member(['ops']))).authority;
		const admin = (yield* t.as(t.admin)).authority;
		const authority = () => ops;
		const start = (automation: string, input: Json, id = randomUUID()) =>
			calls.start({
				automation,
				runs: [{ id, input }],
				authority: authority(),
				bindings: { now: t.clock.now(), today: t.clock.now().slice(0, 10), tz: 'UTC' }
			});
		const act = (callable: string, input: Json) =>
			act_reply(route, admin, { acts: { [callable]: input }, issued_at: t.clock.now() }).pipe(
				Effect.map((reply) => reply.outcome)
			);
		return {
			context,
			t,
			route,
			runs,
			get ops() {
				return authority();
			},
			start,
			act
		};
	});

layer(workspace, { excludeTestServices: true })('runtime gaps', (it) => {
	describe('ctx.progress', () => {
		it.effect('an automation reports progress onto its run', () =>
			Effect.gen(function* () {
				const { t, runs, start } = yield* setup();
				const started = yield* start('report', {});
				expect(started.kind).toBe('committed');
				yield* t.run_due();
				const [run] = yield* sql(
					t,
					`SELECT id, state, progress, error FROM sys_run WHERE automation = 'report'`
				);
				expect(run).toMatchObject({
					state: 'succeeded',
					progress: { ratio: 0.5, text: 'half' },
					error: null
				});
				expect(
					Option.getOrNull(
						yield* runs.view((yield* t.as(t.admin)).authority, String(required(run)['id']))
					)
				).toMatchObject({ progress: { ratio: 0.5, text: 'half' } });
			})
		);
	});

	describe('stopping a run', () => {
		it.effect(
			'a queued run stops before it starts; only a holder of its automation or an admin may stop it',
			() =>
				Effect.gen(function* () {
					const { t, runs, ops, start } = yield* setup();
					const id = randomUUID();
					yield* start('report', {}, id);
					expect(
						Option.getOrNull(yield* runs.stop((yield* t.as(t.member([]))).authority, id))
					).toBeNull();
					expect(Option.getOrNull(yield* runs.stop(ops, id))).toMatchObject({ status: 'stopped' });
					yield* t.run_due();
					expect(
						yield* sql(t, `SELECT state, progress, output FROM sys_run WHERE id = $1`, [id])
					).toEqual([{ state: 'stopped', progress: null, output: null }]);
				})
		);

		it.effect(
			'a running run stops at its next crossing and stays stopped; a stop recorded elsewhere is seen at its next progress',
			() =>
				Effect.gen(function* () {
					let stop: Effect.Effect<void, EngineError> = Effect.void;
					const web: WebRead['Service']['read'] = () =>
						stop.pipe(
							Effect.mapError(Port.failure('web')),
							Effect.map(() => ({ url: 'https://hq.example/pause', title: 'Paused', text: '' }))
						);
					const { t, runs, start } = yield* setup(web);
					const id = randomUUID();
					stop = runs.stop((yield* t.as(t.admin)).authority, id).pipe(Effect.asVoid);
					yield* start('long', { title: 'never' }, id);
					yield* t.run_due();
					expect(
						yield* sql(t, `SELECT state, error->>'code' AS code FROM sys_run WHERE id = $1`, [id])
					).toEqual([{ state: 'stopped', code: 'stopped' }]);
					expect(yield* sql(t, `SELECT title FROM notes`)).toEqual([]);

					// another process stopped it: this one sees it when the run next reports progress
					const other = randomUUID();
					stop = t.db
						.write({ text: `UPDATE sys_run SET state = 'stopped' WHERE id = $1`, params: [other] })
						.pipe(Effect.asVoid);
					yield* start('long', { title: 'progress' }, other);
					yield* t.run_due();
					expect(yield* sql(t, `SELECT state FROM sys_run WHERE id = $1`, [other])).toEqual([
						{ state: 'stopped' }
					]);
					expect(yield* sql(t, `SELECT title FROM notes`)).toEqual([]);
				})
		);

		it.effect(
			'a stop ends the crossing in flight: the tick does not wait for a facility that never answers',
			() =>
				Effect.gen(function* () {
					const entered = yield* Deferred.make<void>();
					const web: WebRead['Service']['read'] = () =>
						Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
					const { t, runs, start } = yield* setup(web);
					const id = randomUUID();
					yield* start('long', { title: 'never' }, id);
					const tick = yield* Effect.forkChild(t.run_due());
					yield* Deferred.await(entered);
					yield* runs.stop((yield* t.as(t.admin)).authority, id);
					// the stop does not wait for the crossing to end (the workspace's frozen clock never fires its wall: waiting would hang)
					yield* Fiber.join(tick);
					expect(
						yield* sql(t, `SELECT state, error->>'code' AS code FROM sys_run WHERE id = $1`, [id])
					).toEqual([{ state: 'stopped', code: 'stopped' }]);
					expect(yield* sql(t, `SELECT title FROM notes`)).toEqual([]);
				})
		);

		it.effect("a run's detail carries what it printed", () =>
			Effect.gen(function* () {
				const { t, start } = yield* setup();
				const user = randomUUID();
				yield* t.db.write({
					text: `INSERT INTO sys_user (id, email, name, kind, admin, team) VALUES ($1, 'logs@acme.example', 'Logs', 'staff', true, 'ops')`,
					params: [user]
				});
				const cookie = yield* t.session(user);
				const id = randomUUID();
				yield* start('report', {}, id);
				yield* t.run_due();
				const answer = yield* t.handle(
					new Request(`https://acme.example/__fuselage/shell/runs?id=${id}`, {
						headers: { cookie }
					})
				);
				expect(answer.status).toBe(200);
				expect(yield* Effect.promise(() => answer.json())).toMatchObject({
					value: {
						id,
						logs: [
							{ level: 'info', event: 'console', attributes: { line: 'half way' } },
							{ level: 'info', event: 'run.finished' }
						]
					}
				});
			})
		);

		it.effect('the shell route stops a run for its holder', () =>
			Effect.gen(function* () {
				const { t, start } = yield* setup();
				const user = randomUUID();
				yield* t.db.write({
					text: `INSERT INTO sys_user (id, email, name, kind, admin, team) VALUES ($1, 'ops@acme.example', 'Ops', 'staff', false, 'ops')`,
					params: [user]
				});
				const cookie = yield* t.session(user);
				const stop = (id: string) =>
					t.handle(
						new Request('https://acme.example/__fuselage/shell/runs/stop', {
							method: 'POST',
							headers: { cookie, 'content-type': 'application/json' },
							body: JSON.stringify({ id })
						})
					);
				const id = randomUUID();
				yield* start('report', {}, id);
				const stopped = yield* stop(id);
				expect(stopped.status).toBe(200);
				expect(yield* Effect.promise(() => stopped.json())).toMatchObject({
					value: { id, status: 'stopped' }
				});
				expect((yield* stop(randomUUID())).status).toBe(404);
			})
		);
	});

	describe('the files facility in automations', () => {
		it.effect(
			'puts bytes as a FileRef on the run and reads them back, with meta, a URL and the max bound',
			() =>
				Effect.gen(function* () {
					const { t, start } = yield* setup();
					yield* start('bundle', {});
					yield* t.run_due();
					const [run] = yield* sql(
						t,
						`SELECT state, output, error FROM sys_run WHERE automation = 'bundle'`
					);
					expect(run).toMatchObject({ state: 'succeeded', error: null });
					const out = yield* Schema.decodeUnknownEffect(
						Schema.Struct({
							ref: Schema.Struct({
								id: Schema.String,
								name: Schema.String,
								mime: Schema.String,
								bytes: Schema.Number,
								sha256: Schema.String
							}),
							text: Schema.String,
							meta: Schema.Json,
							url: Schema.String,
							big: Schema.Json
						})
					)(required(run)['output']);
					expect(out.text).toBe('hello');
					expect(out.ref).toMatchObject({
						name: 'a.txt',
						mime: 'text/plain',
						bytes: 5,
						sha256: expect.stringMatching(/^[0-9a-f]{64}$/)
					});
					expect(out.meta).toEqual(out.ref);
					expect(out.url).toBe(
						`memory://${required((yield* sql(t, `SELECT key FROM sys_file WHERE id = $1`, [out.ref.id]))[0])['key']}`
					);
					expect(out.big).toMatchObject({ kind: 'too_large' });
					expect(
						yield* sql(t, `SELECT field, size FROM sys_file WHERE id = $1`, [out.ref.id])
					).toEqual([{ field: 'bundle', size: 5 }]);
				})
		);

		it.effect('reads an uploaded file its policies may read, and refuses one they may not', () =>
			Effect.gen(function* () {
				const { t, start, act } = yield* setup();
				const admin = yield* t.as(t.admin);
				const doc = yield* admin.upload('docs.file', {
					name: 'n.txt',
					mime: 'text/plain',
					bytes: new TextEncoder().encode('note')
				});
				const hidden = yield* admin.upload('secrets.file', {
					name: 's.txt',
					mime: 'text/plain',
					bytes: new TextEncoder().encode('shh')
				});
				if (doc.kind !== 'committed' || hidden.kind !== 'committed')
					throw new Error('upload failed');
				const File = Schema.Struct({
					id: Schema.String,
					name: Schema.String,
					mime: Schema.String,
					bytes: Schema.Number,
					sha256: Schema.String
				});
				const docFile = yield* Schema.decodeUnknownEffect(File)(doc.output),
					hiddenFile = yield* Schema.decodeUnknownEffect(File)(hidden.output);
				yield* act('docs.create', [{ title: 'd', file: docFile }]);
				yield* act('secrets.create', [{ title: 's', file: hiddenFile }]);
				yield* start('read_doc', { ref: docFile });
				yield* start('read_doc', { ref: hiddenFile });
				yield* Effect.flip(t.run_due());
				const rows = yield* sql(
					t,
					`SELECT input->'ref'->>'name' AS name, state, output, error->>'message' AS message FROM sys_run WHERE automation = 'read_doc' ORDER BY name`
				);
				expect(rows[0]).toMatchObject({
					name: 'n.txt',
					state: 'succeeded',
					output: { text: 'note', meta: { bytes: 4 } }
				});
				expect(rows[1]).toMatchObject({
					name: 's.txt',
					state: 'failed',
					message: expect.stringContaining('cannot read')
				});
			})
		);
	});
});
