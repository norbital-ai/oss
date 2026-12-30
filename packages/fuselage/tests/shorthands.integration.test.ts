// Phase 4A authoring shorthands: model field expansions (`'all'`, `{ exclude }`, `queries.default: 'all'`),
// policy grant lowering (`read`, `crud`), declarative native write/delete `where` (+ `refuse`) with zero guest calls,
// and sparse locale `{ partial: true }` metadata.
import { Context, Effect, Layer, Schema } from 'effect';
import { describe, expect, it } from '@effect/vitest';
import { PgliteDb } from '@norbital-ai/host-api/node';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { split_model } from '../src/decl/model-data.ts';
import { messages, PARTIAL_MESSAGES } from '../src/decl/runtime/app.ts';
import { ROLE_NAMES } from '../src/decl/layout.ts';
import { SYSTEM_COLUMNS } from '@norbital-ai/store';
import { compile_authority } from '../src/engine/access/authority.ts';
import type { EngineActor } from '../src/engine/contracts.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { engine_manifest, type LoadedManifest } from '../src/engine/manifest.ts';
import type { PlannedCommit } from '../src/engine/services.ts';
import { act } from '../src/engine/write/act.ts';
import type { Json } from '../src/decl/values.ts';
import { NOW, TODAY } from './write-fixture.ts';

const untyped = (acts: { readonly [callable: string]: Json }) => acts;

const emptyLoaded = (): LoadedManifest =>
	Schema.decodeUnknownSync(
		Schema.Record(Schema.Literals(ROLE_NAMES), Schema.Record(Schema.String, Schema.Unknown))
	)(Object.fromEntries(ROLE_NAMES.map((role) => [role, {}])));

describe('Phase 4A authoring shorthands', () => {
	it('expands model query/create/update shorthands and keeps models without queries unexposed', () => {
		const internal = split_model('internal_audit', {
			description: 'Unexposed table',
			fields: { note: { kind: 'text' } }
		});
		expect(internal.exposure).toBeUndefined();

		const parts = split_model('items', {
			description: 'Item with computed, seq, rollup, and owned ref',
			fields: {
				code: { kind: 'text' },
				title: { kind: 'text' },
				secret: { kind: 'text', optional: true },
				number: { kind: 'seq', pattern: 'IT-{0000}' },
				parent: { kind: 'ref', to: 'parents', inverse: 'items', owned: true },
				line_count: { kind: 'count', of: 'sub_items' },
				total: { kind: 'sum', of: 'sub_items.amount' },
				upper_code: { kind: 'text', computed: 'upper(code)' }
			},
			queries: {
				default: 'all',
				slim: { fields: { exclude: ['secret'] } }
			},
			create: { fields: 'all' },
			update: { fields: { exclude: ['code'] } },
			delete: {}
		});

		expect(parts.exposure?.queries.default).toEqual({ items: { fields: 'all' } });
		expect(parts.exposure?.queries['slim']).toEqual({
			items: {
				fields: [
					'code',
					'title',
					'number',
					'parent',
					'line_count',
					'total',
					'upper_code',
					...SYSTEM_COLUMNS
				]
			}
		});
		// create excludes computed, seq, sum, count; retains owned ref
		expect(parts.exposure?.create?.columns).toEqual({
			items: ['code', 'title', 'secret', 'parent']
		});
		// update excludes computed, seq, sum, count, owned ref, and explicitly excluded 'code'
		expect(parts.exposure?.update?.columns).toEqual({
			items: ['title', 'secret']
		});

		// unknown excluded fields fail closed
		expect(() =>
			split_model('bad_out', {
				description: 'Bad query exclude',
				fields: { title: { kind: 'text' } },
				queries: { default: { fields: { exclude: ['missing'] } } }
			})
		).toThrow(/unknown field 'missing'/);
		expect(() =>
			split_model('bad_upd', {
				description: 'Bad update exclude',
				fields: {
					title: { kind: 'text' },
					parent: { kind: 'ref', to: 'parents', owned: true }
				},
				queries: { default: 'all' },
				update: { fields: { exclude: ['parent'] } }
			})
		).toThrow(/unknown field 'parent'/);
	});

	it('tags messages(entries, { partial: true }) non-enumerably without altering plain catalog shape', () => {
		const full = messages({ 'app.title': 'App' });
		const sparse = messages({ 'app.title': 'Appli' }, { partial: true });
		expect(PARTIAL_MESSAGES in full).toBe(false);
		expect(PARTIAL_MESSAGES in sparse).toBe(true);
		expect(Object.keys(sparse)).toEqual(['app.title']);
		expect(JSON.stringify(sparse)).toBe('{"app.title":"Appli"}');
		expect(Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String))(sparse)).toEqual({
			'app.title': 'Appli'
		});
	});

	it('lowers policy read and crud shorthands cleanly alongside explicit overrides', () => {
		const loaded = emptyLoaded();
		loaded.workspace[''] = { tz: 'UTC', locale: 'en' };
		loaded.model['docs'] = {
			name: 'docs',
			spec: {
				description: 'Docs',
				fields: {
					title: { kind: 'text' },
					secret: { kind: 'text', optional: true },
					owner: { kind: 'ref', to: 'sys_user', default: { var: 'actor.id' } }
				},
				queries: {
					default: 'all',
					slim: { fields: { exclude: ['secret'] } }
				},
				create: { fields: 'all' },
				update: { fields: 'all' },
				delete: {}
			}
		};
		loaded.policy['reader'] = {
			audience: 'member',
			description: 'Read default + slim',
			grants: {
				docs: {
					read: true,
					queries: { slim: {} }
				}
			}
		};
		loaded.policy['scoped_crud'] = {
			audience: 'member',
			description: 'CRUD with explicit overrides',
			grants: {
				docs: {
					crud: true,
					read: { where: { owner: { eq: { var: 'actor.id' } } } },
					update: {
						fields: ['title'],
						where: { owner: { eq: { var: 'actor.id' } } },
						refuse: 'not_owner'
					}
				}
			}
		};
		loaded.policy['all_but'] = {
			audience: 'member',
			description: 'Every declared field but one',
			grants: { docs: { read: true, update: { fields: { exclude: ['secret'] } } } }
		};
		const manifest = engine_manifest(loaded);
		expect(manifest.policies['reader']?.grants['docs']).toEqual({
			queries: { default: {}, slim: {} }
		});
		expect(manifest.policies['scoped_crud']?.grants['docs']).toEqual({
			queries: { default: { scopes: { docs: { owner: { eq: { var: 'actor.id' } } } } } },
			create: {},
			update: {
				columns: { docs: ['title'] },
				where: { owner: { eq: { var: 'actor.id' } } },
				refuse: 'not_owner'
			},
			delete: {}
		});
		// a grant's `{ exclude }` is resolved against the fields the model's verb declares; an unknown one fails closed
		expect(manifest.policies['all_but']?.grants['docs']?.update).toEqual({
			columns: { docs: ['title', 'owner'] }
		});
		loaded.policy['all_but'] = {
			audience: 'member',
			description: 'An unknown excluded field',
			grants: { docs: { read: true, update: { fields: { exclude: ['missing'] } } } }
		};
		expect(() => engine_manifest(loaded)).toThrow(
			/update grant 'docs.fields.exclude': unknown field 'missing'/
		);
	});

	it.live(
		'executes shorthands and declarative write/delete where natively with ZERO guest isolate calls',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const loaded = emptyLoaded();
					loaded.workspace[''] = { tz: 'UTC', locale: 'en' };
					loaded.messages[''] = {
						not_owner: 'Only the owner may edit this ticket.',
						only_draft: 'Only draft tickets may be deleted.',
						not_project_owner: 'Only the project owner may add tasks.'
					};
					loaded.model['projects'] = {
						name: 'projects',
						spec: {
							description: 'Projects',
							record_label: 'record.name',
							fields: {
								name: { kind: 'text' },
								owner: { kind: 'ref', to: 'sys_user', default: { var: 'actor.id' } }
							},
							queries: { default: 'all' },
							create: { fields: 'all' },
							update: { fields: 'all' },
							delete: {}
						}
					};
					loaded.model['tickets'] = {
						name: 'tickets',
						spec: {
							description: 'Tickets',
							record_label: 'record.title',
							fields: {
								code: { kind: 'text' },
								title: { kind: 'text' },
								secret: { kind: 'text', optional: true },
								owner: { kind: 'ref', to: 'sys_user', default: { var: 'actor.id' } },
								project: { kind: 'ref', to: 'projects', inverse: 'tickets', optional: true },
								status: {
									kind: 'state',
									initial: 'draft',
									states: { draft: { to: ['published'] }, published: {} }
								}
							},
							queries: {
								default: 'all',
								slim: { fields: { exclude: ['secret'] } }
							},
							create: { fields: 'all' },
							update: { fields: { exclude: ['code'] } },
							delete: {}
						}
					};
					loaded.policy['reader'] = {
						audience: 'member',
						description: 'Read-only via read: true',
						grants: {
							projects: { read: true },
							tickets: { read: true, queries: { slim: {} } }
						}
					};
					loaded.policy['full_crud'] = {
						audience: 'member',
						description: 'Full CRUD via crud: true',
						grants: {
							projects: { crud: true },
							tickets: { crud: true, update: { moves: 'all' } }
						}
					};
					loaded.policy['owner_guarded'] = {
						audience: 'member',
						description: 'Declarative write/delete where without guest verdicts',
						grants: {
							projects: { read: true },
							tickets: {
								read: true,
								create: {
									where: {
										and: [
											{ owner: { eq: { var: 'actor.id' } } },
											{
												or: [
													{ project: { is_null: true } },
													{ project: { is: { owner: { eq: { var: 'actor.id' } } } } }
												]
											}
										]
									},
									refuse: 'not_project_owner'
								},
								update: {
									where: { owner: { eq: { var: 'actor.id' } } },
									refuse: 'not_owner',
									moves: 'all'
								},
								delete: {
									where: {
										and: [{ owner: { eq: { var: 'actor.id' } } }, { status: { eq: 'draft' } }]
									},
									refuse: 'only_draft'
								}
							}
						}
					};
					loaded.policy['default_refuse'] = {
						audience: 'member',
						description: 'Declarative delete where without explicit refuse key',
						grants: {
							tickets: {
								read: true,
								delete: { where: { owner: { eq: { var: 'actor.id' } } } }
							}
						}
					};

					const manifest = engine_manifest(loaded);
					// TestWorkspace without a guest bundle fails immediately with `no_guest` if any guest isolate is invoked.
					const context = yield* Layer.build(TestWorkspace.layer({ manifest, now: NOW }));
					const t = Context.get(context, TestWorkspace);

					const alice = yield* t.as(t.member(['owner_guarded'], { email: 'alice@example.com' }));
					const bob = yield* t.as(t.member(['owner_guarded'], { email: 'bob@example.com' }));
					const bobDefaultRefuse = yield* t.as(
						t.member(['default_refuse'], { email: 'bob2@example.com' })
					);
					const reader = yield* t.as(t.member(['reader'], { email: 'reader@example.com' }));
					const editor = yield* t.as(t.member(['full_crud'], { email: 'editor@example.com' }));

					// Editor (crud: true) creates a project owned by editor
					const projRes = yield* editor.wire_act(
						untyped({ 'projects.create': [{ name: 'Editor Project' }] })
					);
					if (projRes.kind !== 'committed') throw new Error(projRes.kind);
					const editorProjectId = projRes.records[0]?.id;
					if (editorProjectId === undefined) throw new Error('missing project');

					// Alice creates own ticket without project (allowed natively, 0 guest calls)
					const created = yield* alice.wire_act(
						untyped({
							'tickets.create': [{ code: 'T-1', title: 'Initial', secret: 'top-secret' }]
						})
					);
					if (created.kind !== 'committed') throw new Error(created.kind);
					const ticket = created.records[0];
					if (ticket === undefined) throw new Error('missing ticket');

					// Alice cannot create a ticket under Editor's project (relation `where` on create, 0 guest calls)
					const badCreate = yield* alice
						.wire_act(
							untyped({
								'tickets.create': [{ code: 'T-2', title: 'Intruder', project: editorProjectId }]
							})
						)
						.pipe(Effect.flip);
					expect(badCreate._tag).toBe('ActRefused');
					if (badCreate._tag === 'ActRefused') {
						expect(badCreate.key).toBe('not_project_owner');
						expect(badCreate.message).toBe('Only the project owner may add tasks.');
					}

					// Reader sees slim query without `secret`
					const slimPage = (yield* reader.wire_query({ tickets: { query: 'slim' } }))['tickets'];
					const slimRows = slimPage !== undefined && 'rows' in slimPage ? slimPage.rows : [];
					expect(slimRows).toHaveLength(1);
					expect(slimRows[0]).not.toHaveProperty('secret');
					expect(slimRows[0]).toHaveProperty('title', 'Initial');

					// Reader cannot create
					const readerWrite = yield* reader
						.wire_act(untyped({ 'tickets.create': [{ code: 'T-3', title: 'Nope' }] }))
						.pipe(Effect.flip);
					expect(readerWrite._tag).toBe('ActRefused');

					// Alice updates own ticket title (allowed natively, 0 guest calls)
					const updated = yield* alice.wire_act(
						untyped({
							'tickets.update': [
								{ target: { id: ticket.id, revision: ticket.revision }, set: { title: 'Updated' } }
							]
						})
					);
					if (updated.kind !== 'committed') throw new Error(updated.kind);
					const rev2 = updated.records[0]?.revision;
					if (rev2 === undefined) throw new Error('missing revision');

					// Update rejects excluded `code` column
					const excludedCol = yield* alice
						.wire_act(
							untyped({
								'tickets.update': [
									{ target: { id: ticket.id, revision: rev2 }, set: { code: 'HACK' } }
								]
							})
						)
						.pipe(Effect.flip);
					expect(excludedCol._tag).toBe('ActRefused');

					// Bob cannot update Alice's ticket -> refused natively with `not_owner` (0 guest calls)
					const bobUpdate = yield* bob
						.wire_act(
							untyped({
								'tickets.update': [
									{ target: { id: ticket.id, revision: rev2 }, set: { title: 'Hijack' } }
								]
							})
						)
						.pipe(Effect.flip);
					expect(bobUpdate._tag).toBe('ActRefused');
					if (bobUpdate._tag === 'ActRefused') {
						expect(bobUpdate.key).toBe('not_owner');
						expect(bobUpdate.message).toBe('Only the owner may edit this ticket.');
					}

					// Bob with default_refuse cannot delete Alice's ticket -> refused with default 'forbidden' (0 guest calls)
					const bobDelDefault = yield* bobDefaultRefuse
						.wire_act(
							untyped({ 'tickets.delete': [{ target: { id: ticket.id, revision: rev2 } }] })
						)
						.pipe(Effect.flip);
					expect(bobDelDefault._tag).toBe('ActRefused');
					if (bobDelDefault._tag === 'ActRefused') {
						expect(bobDelDefault.code).toBe('forbidden');
						expect(bobDelDefault.key).toBe('forbidden');
					}

					// Alice publishes her ticket, then tries to delete -> refused natively with `only_draft`
					const pub = yield* alice.wire_act(
						untyped({
							'tickets.update': [
								{ target: { id: ticket.id, revision: rev2 }, set: { status: 'published' } }
							]
						})
					);
					if (pub.kind !== 'committed') throw new Error(pub.kind);
					const rev3 = pub.records[0]?.revision;
					if (rev3 === undefined) throw new Error('missing revision');

					const delPublished = yield* alice
						.wire_act(
							untyped({ 'tickets.delete': [{ target: { id: ticket.id, revision: rev3 } }] })
						)
						.pipe(Effect.flip);
					expect(delPublished._tag).toBe('ActRefused');
					if (delPublished._tag === 'ActRefused') {
						expect(delPublished.key).toBe('only_draft');
						expect(delPublished.message).toBe('Only draft tickets may be deleted.');
					}

					// Editor (crud: true) can delete the published ticket
					const delEditor = yield* editor.wire_act(
						untyped({ 'tickets.delete': [{ target: { id: ticket.id, revision: rev3 } }] })
					);
					expect(delEditor.kind).toBe('committed');
				})
			)
	);

	it.live(
		'a row read through one policy and outside what the policy that writes reads is refused in that policy’s words',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const loaded = emptyLoaded();
					loaded.workspace[''] = { tz: 'UTC', locale: 'en' };
					loaded.messages[''] = { not_owner: 'Only the owner may change this note.' };
					loaded.model['notes'] = {
						name: 'notes',
						spec: {
							description: 'Notes',
							record_label: 'record.title',
							fields: {
								title: { kind: 'text' },
								owner: { kind: 'ref', to: 'sys_user', default: { var: 'actor.id' } }
							},
							queries: { default: 'all' },
							create: { fields: 'all' },
							update: { fields: 'all' },
							delete: {}
						}
					};
					const own = { owner: { eq: { var: 'actor.id' } } } as const;
					loaded.policy['reader'] = {
						audience: 'member',
						description: 'Every note',
						grants: { notes: { read: true } }
					};
					loaded.policy['writer'] = {
						audience: 'member',
						description: 'Writes their own notes, and reads no other',
						grants: {
							notes: {
								read: { where: own },
								create: {},
								update: { where: own, refuse: 'not_owner' },
								delete: { where: own, refuse: 'not_owner' }
							}
						}
					};
					const context = yield* Layer.build(
						TestWorkspace.layer({ manifest: engine_manifest(loaded), now: NOW })
					);
					const t = Context.get(context, TestWorkspace);
					const alice = yield* t.as(t.member(['reader', 'writer'], { email: 'alice@example.com' }));
					const bob = yield* t.as(t.member(['reader', 'writer'], { email: 'bob@example.com' }));
					const made = yield* alice.wire_act(untyped({ 'notes.create': [{ title: 'Hers' }] }));
					if (made.kind !== 'committed') throw new Error(made.kind);
					const [target] = made.records;
					if (target === undefined) throw new Error('no record');
					for (const act of [
						{ 'notes.update': [{ target, set: { title: 'His' } }] },
						{ 'notes.delete': [{ target }] }
					]) {
						const refusal = yield* bob.wire_act(untyped(act)).pipe(Effect.flip);
						expect(refusal).toMatchObject({
							_tag: 'ActRefused',
							code: 'refused',
							key: 'not_owner',
							message: 'Only the owner may change this note.',
							row: 0
						});
					}
				})
			)
	);

	it.live(
		'records fingerprints and SHARE ROW EXCLUSIVE table locks for declarative evalWriteWhere writes and rejects unsupported create relation predicates cleanly',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const loaded = emptyLoaded();
					loaded.workspace[''] = { tz: 'UTC', locale: 'en' };
					loaded.model['projects'] = {
						name: 'projects',
						spec: {
							description: 'Projects',
							record_label: 'record.name',
							fields: {
								name: { kind: 'text' },
								owner: { kind: 'text' }
							},
							queries: { default: 'all' },
							create: { fields: 'all' },
							update: { fields: 'all' },
							delete: {}
						}
					};
					loaded.model['tickets'] = {
						name: 'tickets',
						spec: {
							description: 'Tickets',
							record_label: 'record.title',
							fields: {
								title: { kind: 'text' },
								project: { kind: 'ref', to: 'projects', inverse: 'tickets' }
							},
							queries: { default: 'all' },
							create: { fields: 'all' },
							update: { fields: 'all' },
							delete: {}
						}
					};
					loaded.policy['rel_guarded'] = {
						audience: 'member',
						description: 'Declarative relation where on create and update',
						grants: {
							projects: { read: true },
							tickets: {
								read: true,
								create: {
									where: { project: { is: { owner: { eq: { var: 'actor.id' } } } } }
								},
								update: {
									where: { project: { is: { owner: { eq: { var: 'actor.id' } } } } }
								}
							}
						}
					};
					loaded.policy['bad_create_many'] = {
						audience: 'member',
						description: 'Unsupported count/many relation predicate on create where',
						grants: {
							projects: {
								read: true,
								create: {
									where: { tickets: { count: { eq: 0 } } }
								}
							},
							tickets: { read: true }
						}
					};
					const manifest = engine_manifest(loaded);
					const pg = yield* TestDb.open(manifest);
					const db = TenantDb.typed(PgliteDb.make(pg));
					const userId = '00000000-0000-4000-8300-000000000010';
					const projectId = '00000000-0000-4000-8400-000000000010';
					const ticketId = '00000000-0000-4000-8500-000000000010';
					yield* Effect.tryPromise({
						try: async () => {
							await pg.query(`INSERT INTO "projects" ("id", "name", "owner") VALUES ($1, $2, $3)`, [
								projectId,
								'Alpha',
								userId
							]);
							await pg.query(
								`INSERT INTO "tickets" ("id", "title", "project") VALUES ($1, $2, $3)`,
								[ticketId, 'First', projectId]
							);
						},
						catch: (e) => new Error(String(e))
					});

					const actor: EngineActor = {
						kind: 'member',
						id: userId,
						email: 'alice@example.com',
						phone: null,
						external: false,
						teams: [],
						team_path: [],
						admin: false,
						party: null
					};
					const guardedAuth = yield* compile_authority(
						manifest,
						{ actor, policies: ['rel_guarded'], admin: false },
						'rel-guarded'
					);
					const bindings = { now: NOW, today: TODAY, tz: 'UTC' };

					// 1. Declarative `create` with one-relation `where` records fingerprints AND locks `projects`!
					const createPlans: PlannedCommit[] = [];
					const createOut = yield* act(
						{ manifest, db },
						{
							model: 'tickets',
							verb: 'create',
							input: [{ title: 'New Ticket', project: projectId }],
							authority: guardedAuth,
							bindings,
							invocationId: 'inv-create-1',
							key: 'key-create-1',
							mode: {
								pending: new Map(),
								sink: (planned) => {
									createPlans.push(planned);
								}
							}
						}
					);
					expect(createOut.kind).toBe('committed');
					expect(createPlans).toHaveLength(1);
					expect((createPlans[0]?.commit.fingerprints ?? []).length).toBeGreaterThan(0);
					expect(createPlans[0]?.lock).toEqual({
						tables: ['projects'],
						mode: 'SHARE ROW EXCLUSIVE'
					});

					// 2. Declarative `update` with relation `where` records fingerprints AND locks BOTH `projects` and `tickets`!
					const updatePlans: PlannedCommit[] = [];
					const updateOut = yield* act(
						{ manifest, db },
						{
							model: 'tickets',
							verb: 'update',
							input: [{ target: ticketId, set: { title: 'Renamed' } }],
							authority: guardedAuth,
							bindings,
							invocationId: 'inv-update-1',
							key: 'key-update-1',
							mode: {
								pending: new Map(),
								sink: (planned) => {
									updatePlans.push(planned);
								}
							}
						}
					);
					expect(updateOut.kind).toBe('committed');
					expect(updatePlans).toHaveLength(1);
					expect((updatePlans[0]?.commit.fingerprints ?? []).length).toBeGreaterThan(0);
					expect(updatePlans[0]?.lock).toEqual({
						tables: ['projects', 'tickets'],
						mode: 'SHARE ROW EXCLUSIVE'
					});

					// 3. Declarative `create` with `count` relation predicate fails cleanly with FuselageError `invalid_input`
					const badAuth = yield* compile_authority(
						manifest,
						{ actor, policies: ['bad_create_many'], admin: false },
						'bad-create'
					);
					const badRes = yield* Effect.result(
						act(
							{ manifest, db },
							{
								model: 'projects',
								verb: 'create',
								input: [{ name: 'ShouldFail', owner: userId }],
								authority: badAuth,
								bindings,
								invocationId: 'inv-bad-create',
								key: 'key-bad-create',
								mode: { pending: new Map(), sink: () => undefined }
							}
						)
					);
					expect(badRes._tag).toBe('Failure');
					if (badRes._tag === 'Failure') {
						expect(badRes.failure).toMatchObject({
							code: 'invalid_input',
							phase: 'admission'
						});
					}
				})
			)
	);
});
