// The workspace's log names who or what made every line, whoever writes it, and is read back by that.
import { randomUUID } from 'node:crypto';
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Predicate, Result, Schema } from 'effect';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import type { Holder } from '../src/engine/access/authority.ts';
import { writeStatus } from '../src/engine/integrations/instances.ts';
import { Automations, Callables } from '../src/engine/services.ts';
import type { Json } from '../src/decl/values.ts';
import { one_act } from './support/act-one.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {
			items: {
				description: 'Item',
				record_label: 'record.title',
				fields: { title: { kind: 'text' } }
			}
		},
		relationships: {},
		exposures: {
			items: {
				queries: { default: { items: { fields: 'all' } } },
				create: { columns: { items: ['title'] }, transform: true }
			}
		},
		integrations: {
			crm: {
				description: 'CRM',
				driver: 'http',
				http: { base_url: 'https://crm.example' },
				configuration: { region: { kind: 'text', default: 'SG' } }
			},
			diary: {
				description: 'A member’s own diary',
				driver: 'http',
				scope: 'personal',
				policies: ['filer'],
				http: { base_url: 'https://diary.example' }
			}
		},
		policies: {
			filer: {
				audience: 'member',
				description: 'Files items',
				grants: { items: { queries: { default: {} }, create: { columns: { items: ['title'] } } } }
			}
		},
		automations: {
			tidy: {
				description: 'Tidy up',
				input: { fail: { kind: 'bool' } },
				policies: ['filer'],
				starters: ['filer']
			},
			count: {
				mode: 'call',
				description: 'Counts',
				input: {},
				policies: ['filer'],
				starters: ['filer']
			},
			price: {
				mode: 'call',
				description: 'Prices',
				input: {},
				output: { kind: 'int' },
				policies: ['filer'],
				starters: ['filer']
			}
		},
		custom_fields: {},
		agent: { skills: {} },
		apps: {}
	})
);

const setup = Effect.gen(function* () {
	const guest = yield* program(`export default {
	model: { items: { bodies: { create: function* (changes) {
		if (changes[0].set.title === 'glass') throw new Error('the shelf broke');
		return changes.map(({ set }) => set);
	} } } },
	automation: { count: { body: function* () { throw new Error('lost count'); } }, price: { body: function* () { return 'seven'; } }, tidy: { body: function* (input, ctx) {
		console.log('tidying', { person: 'somebody else', by: 'person' });
		if (input.fail) throw new Error('the broom broke');
		yield* ctx.create.items([{ title: 'tidied' }]);
	} } }
};`);
	const context = yield* Layer.build(
		TestWorkspace.layer({
			manifest,
			guest,
			seed: {
				sys_user: [{ id: 'ana', name: 'Ana', kind: 'staff', email: 'ana@example.test' }],
				sys_integration: [
					{ id: 'shared', integration: 'crm', name: 'Head office CRM', active: true },
					{ id: 'anas', integration: 'diary', name: 'My diary', active: true, owner: 'ana' }
				]
			}
		})
	);
	const t = Context.get(context, TestWorkspace);
	const said = () =>
		t.fakes.logs.splice(0).map(({ event, severity, run, attributes }) => ({
			event,
			severity,
			run,
			...(Predicate.isObject(attributes) ? attributes : {})
		}));
	said();
	const calls = Context.get(context, Callables);
	/** What `who` does from a page: an act, or a start of the automation. */
	const page = Effect.fnUntraced(function* (who: Holder) {
		const { authority } = yield* t.as(who);
		const at = () => {
			const now = t.clock.now();
			return { issuedAt: now, authority, bindings: { now, today: now.slice(0, 10), tz: 'UTC' } };
		};
		return {
			act: (model: string, verb: 'create' | 'update', input: Json) => {
				const key = randomUUID();
				return calls.acts(one_act({ model, verb, input, key, invocationId: key, ...at() }));
			},
			call: (automation: string) =>
				Context.get(context, Automations).call({
					automation,
					input: {},
					authority,
					bindings: at().bindings
				}),
			start: (input: Json) => {
				const id = randomUUID();
				return calls.start({ automation: 'tidy', runs: [{ id, input }], ...at() });
			}
		};
	});
	return { t, context, said, page, ana: t.member(['filer'], { id: 'ana' }) };
});

it.live(
	"a person's save, the run they start and what its code prints all name them; a failed run is logged",
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, said, page, ana } = yield* setup;
				const caller = yield* page(ana);
				yield* caller.act('items', 'create', [{ title: 'by hand' }]);
				const [saved] = said();
				expect(saved).toMatchObject({
					event: 'act.settled',
					callable: 'items.create',
					by: 'person',
					person: 'ana',
					run: null
				});
				expect(saved).not.toHaveProperty('automation');

				yield* caller.start({ fail: false });
				yield* t.run_due();
				const ran = said();
				expect(ran.map(({ event }) => event)).toEqual(
					expect.arrayContaining(['console', 'act.settled', 'run.finished'])
				);
				const inside = ran.filter(({ event }) =>
					['console', 'act.settled', 'run.finished'].includes(event)
				);
				for (const line of inside)
					expect(line).toMatchObject({
						by: 'automation',
						automation: 'tidy',
						person: 'ana',
						run: expect.any(String)
					});

				yield* caller.start({ fail: true });
				yield* Effect.flip(t.run_due());
				expect(said().find(({ event }) => event === 'run.failed')).toMatchObject({
					severity: 'error',
					by: 'automation',
					automation: 'tidy',
					person: 'ana',
					message: expect.stringContaining('the broom broke')
				});
			})
		)
);

it.live(
	'what the workspace’s own code throws behind a call or a save is an error line of its own words',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const { said, page, ana } = yield* setup;
				const caller = yield* page(ana);
				expect(yield* Effect.flip(caller.call('count'))).toMatchObject({
					message: expect.stringContaining('lost count')
				});
				expect(said()).toMatchObject([
					{
						event: 'call.failed',
						severity: 'error',
						automation: 'count',
						by: 'person',
						person: 'ana',
						message: expect.stringContaining('lost count')
					}
				]);
				// an answer that breaks the declared output is the workspace's own code failing too
				const { message } = yield* Effect.flip(caller.call('price'));
				expect(message).not.toBe('');
				expect(said()).toMatchObject([
					{ event: 'call.failed', severity: 'error', automation: 'price', person: 'ana', message }
				]);
				yield* caller.act('items', 'create', [{ title: 'glass' }]);
				expect(said()).toMatchObject([
					{
						event: 'act.refused',
						severity: 'error',
						callable: 'items.create',
						person: 'ana',
						message: expect.stringContaining('the shelf broke')
					}
				]);
				// a refusal is nobody's fault
				yield* caller.act('items', 'create', [{ title: 1 }]);
				expect(said()).toMatchObject([
					{ event: 'act.refused', severity: 'warn', code: 'invalid_input' }
				]);
			})
		)
);

it.live(
	'a connection changing its state or its settings is one line, of the connection and of who changed it',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, context, said, page } = yield* setup;
				yield* writeStatus('anas', { state: 'error', error: 'Wrong password' }).pipe(
					Effect.provide(context)
				);
				expect(said()).toMatchObject([
					{
						event: 'connection.state',
						severity: 'error',
						by: 'connection',
						connection: 'anas',
						connection_name: 'My diary',
						person: 'ana',
						to: 'error',
						message: 'Wrong password'
					}
				]);
				yield* writeStatus('anas', { state: 'error', error: 'Wrong password' }).pipe(
					Effect.provide(context)
				);
				expect(said()).toEqual([]);
				// a connection that has never been connected has nothing to disconnect: only its connecting is a line
				yield* writeStatus('shared', { state: 'unpaired' }).pipe(Effect.provide(context));
				expect(said()).toEqual([]);
				yield* writeStatus('shared', { state: 'connected' }).pipe(Effect.provide(context));
				expect(said()).toMatchObject([
					{ event: 'connection.state', connection: 'shared', to: 'connected' }
				]);
				yield* writeStatus('shared', { state: 'unpaired' }).pipe(Effect.provide(context));
				expect(said()).toMatchObject([
					{ event: 'connection.state', connection: 'shared', to: 'unpaired' }
				]);

				const admin = yield* page(t.admin);
				yield* admin.act('sys_integration', 'update', [
					{ target: 'shared', set: { configuration: { region: 'MY' } } }
				]);
				const told = said();
				expect(told.map(({ event }) => event)).toEqual(['connection.changed']);
				const [changed] = told;
				expect(changed).toMatchObject({
					by: 'person',
					connection: 'shared',
					change: 'changed',
					fields: ['region']
				});
				expect(JSON.stringify(changed)).not.toContain('MY');
			})
		)
);

it.live(
	"the log is filtered by connection and person, names both, and shows a member their own account's alone",
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, context, ana } = yield* setup;
				yield* writeStatus('anas', { state: 'connected' }).pipe(Effect.provide(context));
				yield* writeStatus('shared', { state: 'connected' }).pipe(Effect.provide(context));
				yield* t.db.write({
					text: "UPDATE sys_integration SET name = 'Renamed diary' WHERE id = 'anas'",
					params: []
				});
				const admin = yield* t.session(t.admin.actor.kind === 'member' ? t.admin.actor.id : ''),
					member = yield* t.session(ana.id);
				const Body = Schema.Struct({
					value: Schema.Struct({
						rows: Schema.Array(
							Schema.Struct({ attributes: Schema.Record(Schema.String, Schema.Json) })
						)
					})
				});
				const read = (cookie: string, query: Json) =>
					Effect.gen(function* () {
						const response = yield* t.handle(
							new Request('http://localhost/__fuselage/shell/logs/query', {
								method: 'POST',
								headers: { cookie, 'content-type': 'application/json' },
								body: JSON.stringify(query)
							})
						);
						if (response.status !== 200) return response.status;
						const body = yield* Effect.promise(() => response.json());
						return (yield* Schema.decodeUnknownEffect(Body)(body)).value.rows.map(
							({ attributes }) => [attributes['connection_name'], attributes['person_name'] ?? null]
						);
					});
				expect(yield* read(admin, { by: 'connection' })).toEqual([
					['Head office CRM', null],
					['Renamed diary', 'Ana']
				]);
				expect(yield* read(admin, { connection: 'anas' })).toEqual([['Renamed diary', 'Ana']]);
				expect(yield* read(admin, { person: 'ana', connection: 'shared' })).toEqual([]);
				expect(yield* read(admin, { by: 'nobody' })).toBe(400);
				expect(yield* read(member, { connection: 'anas' })).toEqual([['Renamed diary', 'Ana']]);
				expect(yield* read(member, { connection: 'shared' })).toBe(403);
				expect(yield* read(member, { person: 'ana' })).toBe(403);
			})
		)
);

it.live('supports v7 log query fields (levels, multi-by, event, exclude_events, invocation)', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, context, page, ana } = yield* setup;
			yield* writeStatus('anas', { state: 'error', error: 'Boom' }).pipe(Effect.provide(context));
			yield* writeStatus('shared', { state: 'connected' }).pipe(Effect.provide(context));
			const caller = yield* page(ana);
			yield* caller.act('items', 'create', [{ title: 1 }]);

			const admin = yield* t.session(t.admin.actor.kind === 'member' ? t.admin.actor.id : '');
			const Body = Schema.Struct({
				value: Schema.Struct({
					rows: Schema.Array(
						Schema.Struct({
							event: Schema.String,
							level: Schema.String,
							invocation: Schema.String
						})
					)
				})
			});
			const queryRows = (query: Json) =>
				Effect.gen(function* () {
					const response = yield* t.handle(
						new Request('http://localhost/__fuselage/shell/logs/query', {
							method: 'POST',
							headers: { cookie: admin, 'content-type': 'application/json' },
							body: JSON.stringify(query)
						})
					);
					expect(response.status).toBe(200);
					const body = yield* Effect.promise(() => response.json());
					return (yield* Schema.decodeUnknownEffect(Body)(body)).value.rows;
				});

			const warnOrErr = yield* queryRows({ levels: ['warn', 'error'] });
			expect(warnOrErr.length).toBeGreaterThanOrEqual(2);
			expect(warnOrErr.every((r) => r.level === 'warn' || r.level === 'error')).toBe(true);

			const onlyState = yield* queryRows({ event: 'connection.state' });
			expect(onlyState.length).toBeGreaterThanOrEqual(2);
			expect(onlyState.every((r) => r.event === 'connection.state')).toBe(true);

			const withoutState = yield* queryRows({ exclude_events: ['connection.state'] });
			expect(withoutState.some((r) => r.event === 'connection.state')).toBe(false);
			expect(withoutState.some((r) => r.event === 'act.refused')).toBe(true);

			const multiBy = yield* queryRows({ by: ['connection', 'person'] });
			expect(multiBy.some((r) => r.event === 'connection.state')).toBe(true);
			expect(multiBy.some((r) => r.event === 'act.refused')).toBe(true);

			const targetInvocation = onlyState[0]?.invocation;
			expect(targetInvocation).toBeDefined();
			if (targetInvocation !== undefined) {
				const byInvocation = yield* queryRows({ invocation: targetInvocation });
				expect(byInvocation.length).toBeGreaterThanOrEqual(1);
				expect(byInvocation.every((r) => r.invocation === targetInvocation)).toBe(true);
			}
		})
	)
);
