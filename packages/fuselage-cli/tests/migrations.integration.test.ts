import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import * as BunServices from '@effect/platform-bun/BunServices';
import { describe, expect, it } from '@effect/vitest';
import { Effect, FileSystem, Schema } from 'effect';
import {
	APPLIED,
	AppliedRow,
	checksum_of,
	generate,
	executable,
	INTROSPECT,
	IntrospectRow,
	lock_of,
	MIGRATIONS_TABLE,
	physical_definitions_of,
	physical_hash,
	record_applied
} from '@norbital-ai/store';
import { scratchPath } from '../../../scripts/lib/scratch.ts';
import { migrationFileRules, prepare_migrations } from '../src/compiler/migrations.ts';
import {
	apply_migrations,
	migration_lines,
	read_migrations as read_history,
	migration_objects,
	migration_schema
} from '../../fuselage/src/engine/schema/migrations.ts';
import { source_objects } from '../../fuselage/src/engine/schema/engine.ts';
import { audit_triggers } from '../../fuselage/src/engine/schema/audit.ts';
import { schema_slice, type SchemaSlice } from '../../fuselage/src/engine/schema/plan.ts';
import { history_schema_objects } from '../../fuselage/src/engine/schema/history.ts';
import { PgliteDb } from '@norbital-ai/host-api/node';
import { TenantDb, type TenantDbShape } from '../../fuselage/src/engine/db/tenant-db.ts';
import { TestDb } from '../src/test/database.ts';
import type { EngineManifest } from '../../fuselage/src/engine/manifest.ts';
import { manifest } from '../../fuselage/tests/engine-fixture.ts';
import { read_histories } from '../../fuselage/src/engine/query/history.ts';
import { HistorySnapshotSchema } from '../../fuselage/src/protocol/record-contracts.ts';

const initial: EngineManifest = {
	...manifest,
	models: {
		entry: {
			description: 'An entry',
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		}
	},
	relationships: {},
	exposures: { entry: { queries: { default: { entry: { fields: 'all' } } } } },
	policies: {}
};
const extended: EngineManifest = {
	...initial,
	models: {
		entry: {
			description: 'An entry',
			record_label: 'record.name',
			fields: {
				name: { kind: 'text' },
				note: { kind: 'text', optional: true }
			}
		}
	}
};
const root = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const directory = yield* scratchPath(`migrations-${randomUUID()}`);
	yield* fs.makeDirectory(directory, { recursive: true });
	return yield* Effect.acquireRelease(Effect.succeed(directory), (directory) =>
		fs.remove(directory, { recursive: true, force: true }).pipe(Effect.orDie)
	);
});
/** A source's history with the definitions its last proof derived, as a release carries both. */
const read_migrations = (source: string) =>
	read_history(source, join(source, '..', '.norbital', 'cache', 'physical.json'));
const ID = '11111111-1111-1111-1111-111111111111';
const Rows = Schema.Struct({ name: Schema.String });
const Count = Schema.Struct({ n: Schema.Number });
const receipts = (db: TenantDbShape) =>
	db.rows(Count, { text: 'select count(*)::int as n from store_migration', params: [] });

// Squash history, `was` renames, drift, snapshot and checksum refusals are Store's (store/tests/migration-history,
// migrate); this file owns Fuselage's edge: generated editable source and its application to a live database.
/** Synthetic versioned predecessor lacking only the full-image-on-version-change branch. */
const prior_versioned_audit: Parameters<typeof generate>[3] = (schema) =>
	Effect.map(history_schema_objects(schema.tables, schema.currency), (history) => [
		...source_objects().map((object) =>
			object.id !== 'engine:fus_audit'
				? object
				: {
						...object,
						create: object.create.map((sql) =>
							sql.replace(
								/\t\tif operation='update' and \(select meta->>'schema'[\s\S]*?\t\tend if;\n/,
								''
							)
						)
					}
		),
		...history,
		...audit_triggers(schema.tables)
	]);

describe('committed workspace migrations', () => {
	it.live('a new label function is generated once, so an author can rebase its migration', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const directory = yield* root;
				yield* prepare_migrations(directory, initial, { kind: 'generate' });
				yield* prepare_migrations(
					directory,
					{
						...initial,
						models: {
							...initial.models,
							extra: {
								description: 'Another entry',
								record_label: 'record.name',
								fields: { name: { kind: 'text' } }
							}
						}
					},
					{ kind: 'generate' }
				);
				const bundle = yield* read_migrations(join(directory, 'migrations'));
				const added = bundle.files.at(-1)?.sql ?? '';
				expect(added.match(/create or replace function "fus_record_label_extra_/g)).toHaveLength(1);
				expect(added).not.toContain('-- step runtime:functions');
			})
		).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'marking a text adds what keeps its translations to that model alone, and the database clears them with the text',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const directory = yield* root;
					const plain = {
						description: 'A place',
						record_label: 'record.name',
						fields: { name: { kind: 'text' } }
					} as const;
					const before: EngineManifest = {
						...initial,
						models: { ...initial.models, place: plain }
					};
					const marked: EngineManifest = {
						...before,
						workspace: { ...before.workspace, languages: ['en', 'zh'] },
						models: {
							...before.models,
							entry: { ...plain, fields: { name: { kind: 'text', translate: true } } }
						}
					};
					yield* prepare_migrations(directory, before, { kind: 'generate' });
					yield* prepare_migrations(directory, marked, { kind: 'generate' });
					yield* prepare_migrations(directory, marked, { kind: 'generate' });
					const bundle = yield* read_migrations(join(directory, 'migrations'));
					expect(bundle.files).toHaveLength(2);
					expect(bundle.files[0]?.sql).not.toContain('i18n');
					expect(bundle.files[1]?.sql).toContain('add column "fus_i18n" jsonb');
					expect(bundle.files[1]?.sql).not.toContain('"place"');
					const db = TenantDb.typed(PgliteDb.make(yield* TestDb.open(marked, bundle)));
					const kept = db.value(Schema.NullOr(Schema.String), {
						text: 'select fus_i18n::text from entry where id=$1',
						params: [ID]
					});
					yield* db.write({ text: "insert into entry(id,name) values($1,'Pump')", params: [ID] });
					yield* db.write({
						text: `update entry set fus_i18n='{"name":{"of":"en","zh":"水泵"}}' where id=$1`,
						params: [ID]
					});
					yield* db.write({ text: "update entry set name='Pump' where id=$1", params: [ID] });
					expect(yield* kept).toContain('水泵');
					yield* db.write({ text: "update entry set name='Valve' where id=$1", params: [ID] });
					expect(yield* kept).toBe('{}');
				})
			).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'what keeps translations is the same in whatever order its texts are declared, so the next migration leaves it alone',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const directory = yield* root;
					const marked: EngineManifest = {
						...initial,
						workspace: { ...initial.workspace, languages: ['en', 'zh'] },
						models: {
							entry: {
								description: 'An entry',
								record_label: 'record.title',
								fields: {
									title: { kind: 'text', translate: true },
									about: { kind: 'text', translate: true }
								}
							}
						}
					};
					yield* prepare_migrations(directory, marked, { kind: 'generate' });
					yield* prepare_migrations(
						directory,
						{
							...marked,
							models: {
								...marked.models,
								...{ extra: initial.models['entry'] ?? expect.fail('the fixture has an entry') }
							}
						},
						{ kind: 'generate' }
					);
					const { files } = yield* read_migrations(join(directory, 'migrations'));
					expect(files).toHaveLength(2);
					expect(files[0]?.sql).toContain('fus_i18n');
					expect(files[1]?.sql).not.toContain('"entry"');
				})
			).pipe(Effect.provide(BunServices.layer))
	);
	it.live('test checkpoints retain committed backfills through transitions and resets', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const directory = yield* root;
				const source = join(directory, 'migrations');
				yield* prepare_migrations(directory, initial, { kind: 'generate' });
				const baseline = yield* read_migrations(source);
				const file = baseline.files[0];
				if (file === undefined) return yield* Effect.die('initial migration missing');
				yield* fs.writeFileString(
					join(source, file.name),
					`${file.sql}\ninsert into entry(id,name) values('${ID}','Committed backfill');\n`
				);
				yield* prepare_migrations(directory, initial, { kind: 'generate' });
				const bundle = yield* read_migrations(source);
				yield* Effect.scoped(
					Effect.gen(function* () {
						const db = TenantDb.typed(PgliteDb.make(yield* TestDb.open(initial, bundle)));
						expect(
							yield* db.value(Schema.String, {
								text: 'select name from entry where id=$1',
								params: [ID]
							})
						).toBe('Committed backfill');
						yield* TestDb.migrate(db, extended);
						expect(
							yield* db.rows(
								Schema.Struct({ name: Schema.String, note: Schema.NullOr(Schema.String) }),
								{
									text: 'select name,note from entry where id=$1',
									params: [ID]
								}
							)
						).toEqual([{ name: 'Committed backfill', note: null }]);
						const ledger = yield* db.rows(AppliedRow, { text: APPLIED, params: [] });
						expect(ledger).toHaveLength(2);
						expect(ledger[0]).toEqual({
							name: file.name,
							checksum: checksum_of(bundle.files[0] ?? file)
						});
						yield* db.write({
							text: "update entry set name='Changed in the test' where id=$1",
							params: [ID]
						});
					})
				);
				yield* Effect.scoped(
					Effect.gen(function* () {
						const db = TenantDb.typed(PgliteDb.make(yield* TestDb.open(initial, bundle)));
						expect(
							yield* db.value(Schema.String, {
								text: 'select name from entry where id=$1',
								params: [ID]
							})
						).toBe('Committed backfill');
						expect(yield* receipts(db)).toEqual([{ n: 1 }]);
					})
				);
			})
		).pipe(Effect.provide(BunServices.layer))
	);

	it.live('upgrades an earlier versioned audit body before schema backfills write history', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const db = TenantDb.typed(PgliteDb.make(yield* TestDb.open()));
				const directory = yield* root;
				const source = join(directory, 'migrations');
				const previous = yield* generate(
					null,
					migration_schema(initial),
					{ number: 1, name: 'initial' },
					prior_versioned_audit
				);
				yield* fs.makeDirectory(source, { recursive: true });
				yield* fs.writeFileString(join(source, previous.file.name), previous.file.sql);
				yield* fs.writeFileString(join(source, 'snapshot.json'), previous.snapshot);
				yield* db.transaction({
					statements: [
						{ text: MIGRATIONS_TABLE, params: [] },
						{ text: executable(previous.file), params: [] },
						record_applied(previous.file)
					]
				});
				yield* db.write({ text: "insert into entry(id,name) values($1,'Before')", params: [ID] });
				yield* prepare_migrations(directory, extended, { kind: 'generate' });
				const next = (yield* read_migrations(source)).files[1];
				if (next === undefined) return yield* Effect.die('schema migration missing');
				yield* fs.writeFileString(
					join(source, next.name),
					`${next.sql}\nupdate entry set name='Backfilled';\n`
				);
				yield* prepare_migrations(directory, extended, { kind: 'generate' });
				yield* apply_migrations(db, extended, yield* read_migrations(source));
				expect(
					yield* db.rows(Schema.Struct({ version: Schema.String, full: Schema.Boolean }), {
						text: "select meta->>'schema' as version,(meta->>'full')::boolean as full from fus_history where collection='entry' and revision=2",
						params: []
					})
				).toEqual([{ version: expect.any(String), full: true }]);
				expect(yield* fs.readFileString(join(source, previous.file.name))).toBe(previous.file.sql);
			})
		).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'verify refuses a proof older than the runtime functions; build then generates them',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const directory = yield* root;
					const source = join(directory, 'migrations');
					const current: EngineManifest = {
						...initial,
						models: {
							entry: {
								description: 'An entry',
								record_label: 'record.name',
								fields: { name: { kind: 'text' } },
								unique: [{ fields: ['name'], where: { name: { eq: 'selected' } } }]
							}
						}
					};
					const previous = yield* generate(
						null,
						migration_schema(current),
						{ number: 1, name: 'initial' },
						prior_versioned_audit
					);
					// The synthetic versioned predecessor is retained byte-for-byte with its original physical proof.
					const db = TenantDb.typed(PgliteDb.make(yield* TestDb.open())),
						inspect = { text: INTROSPECT, params: [] },
						empty = migration_lines(yield* db.rows(IntrospectRow, inspect), true, true);
					yield* db.write({ text: executable(previous.file), params: [] });
					const lines = migration_lines(yield* db.rows(IntrospectRow, inspect), true, true),
						definitions = { '': empty, [previous.file.name]: lines };
					yield* fs.makeDirectory(source, { recursive: true });
					yield* fs.writeFileString(join(source, previous.file.name), previous.file.sql);
					yield* fs.writeFileString(join(source, 'snapshot.json'), previous.snapshot);
					yield* fs.writeFileString(
						join(source, 'physical.json'),
						physical_definitions_of(definitions)
					);
					yield* fs.writeFileString(
						join(source, 'migrations.lock.json'),
						lock_of(previous.snapshot, [previous.file], {
							physical: { '': physical_hash(empty), [previous.file.name]: physical_hash(lines) }
						})
					);
					const names = Effect.map(read_migrations(source), ({ files }) =>
						files.map((f) => f.name)
					);
					const refused = yield* prepare_migrations(directory, current, { kind: 'verify' }).pipe(
						Effect.flip
					);
					expect(refused.message).toContain('run fuselage build');
					yield* prepare_migrations(directory, current, { kind: 'generate' });
					expect(yield* names).toEqual([previous.file.name, '0002_runtime_functions.sql']);
					const runtime = (yield* read_migrations(source)).files[1];
					if (runtime === undefined) return yield* Effect.die('runtime migration missing');
					yield* db.write({ text: executable(runtime), params: [] });
					expect(
						yield* db.value(Schema.JsonObject, {
							text: "select s.definition from fus_history_current c join fus_history_schema s on s.id=c.schema where c.model='entry'",
							params: []
						})
					).toMatchObject({
						fields: { name: { kind: 'text' } },
						unique: [{ fields: ['name'], where: { name: { eq: 'selected' } } }]
					});
					expect(yield* fs.readFileString(join(source, previous.file.name))).toBe(
						previous.file.sql
					);
					expect(yield* fs.readFileString(join(source, 'snapshot.json'))).toBe(previous.snapshot);
					yield* prepare_migrations(directory, current, { kind: 'verify' });
				})
			).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'build re-creates the native triggers a Fuselage release changed and drops the index it retired, so replay verifies',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const directory = yield* root;
					const source = join(directory, 'migrations');
					const locked: EngineManifest = {
						...initial,
						models: {
							entry: {
								description: 'An entry',
								record_label: 'record.name',
								locks: { closed: { where: { status: { eq: 'closed' } } } },
								fields: { name: { kind: 'text' }, status: { kind: 'text' } }
							}
						}
					};
					const fresh = yield* generate(
						null,
						migration_schema(locked),
						{ number: 1, name: 'initial' },
						migration_objects
					);
					// the previous release: row locks in the per-row trigger's argument, no statement triggers
					const sql = `${fresh.file.sql}
create index "entry__ix__retired" on "entry" ("status");
`
						.replace(/^create trigger store_statement_rules_\w+ .*;\n/gm, '')
						.replace(
							`on "entry" for each row execute function store_row_rules('{`,
							`on "entry" for each row execute function store_row_rules('{"locks":["closed"],`
						);
					expect(sql).not.toBe(fresh.file.sql);
					expect(sql).not.toContain('create trigger store_statement_rules_');
					const previous = { ...fresh.file, sql };
					const db = TenantDb.typed(PgliteDb.make(yield* TestDb.open())),
						inspect = { text: INTROSPECT, params: [] },
						empty = migration_lines(yield* db.rows(IntrospectRow, inspect), true, true);
					yield* db.write({ text: executable(previous), params: [] });
					const lines = migration_lines(yield* db.rows(IntrospectRow, inspect), true, true);
					yield* fs.makeDirectory(source, { recursive: true });
					yield* fs.writeFileString(join(source, previous.name), previous.sql);
					yield* fs.writeFileString(join(source, 'snapshot.json'), fresh.snapshot);
					yield* fs.writeFileString(
						join(source, 'physical.json'),
						physical_definitions_of({ '': empty, [previous.name]: lines })
					);
					yield* fs.writeFileString(
						join(source, 'migrations.lock.json'),
						lock_of(fresh.snapshot, [previous], {
							physical: { '': physical_hash(empty), [previous.name]: physical_hash(lines) }
						})
					);
					const refused = yield* prepare_migrations(directory, locked, { kind: 'verify' }).pipe(
						Effect.flip
					);
					expect(refused.message).toContain('run fuselage build');
					yield* prepare_migrations(directory, locked, { kind: 'generate' });
					const bundle = yield* read_migrations(source);
					expect(bundle.files.map((file) => file.name)).toEqual([
						previous.name,
						'0002_runtime_functions.sql'
					]);
					const runtime = bundle.files[1]?.sql ?? '';
					expect(runtime).toContain('drop trigger if exists "store_row_rules" on "entry"');
					expect(runtime).toContain(
						'create trigger store_statement_rules_update after update on "entry"'
					);
					expect(runtime).toContain('drop index if exists "entry__ix__retired"');
					// held history, built again: nothing duplicated, the proof stands
					yield* prepare_migrations(directory, locked, { kind: 'generate' });
					expect((yield* read_migrations(source)).files).toHaveLength(2);
					yield* prepare_migrations(directory, locked, { kind: 'verify' });
					yield* db.write({
						text: executable({ name: '0002_runtime_functions.sql', sql: runtime }),
						params: []
					});
					yield* db.write({
						text: "insert into entry(id,name,status) values($1,'a','closed')",
						params: [ID]
					});
					const blocked = yield* db
						.write({ text: "update entry set name='b' where id=$1", params: [ID] })
						.pipe(Effect.flip);
					expect(String(blocked)).toContain('closed');
				})
			).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'build keeps a label across a relation that a Fuselage release now keeps for search, on rows that exist',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const directory = yield* root;
					const source = join(directory, 'migrations');
					const labelled: EngineManifest = {
						...initial,
						models: {
							client: {
								description: 'A client',
								record_label: 'record.name',
								fields: { name: { kind: 'text' } }
							},
							visit: {
								description: 'A visit',
								record_label: "record.client.name + ' · ' + record.number",
								fields: { number: { kind: 'text' } }
							}
						},
						relationships: { 'visit.client': { to: 'client' } }
					};
					const fresh = yield* generate(
						null,
						migration_schema(labelled),
						{ number: 1, name: 'initial' },
						migration_objects
					);
					// the previous release: the label read when read, no column, no search document, nothing keeping either
					const kept =
						/^(create:function:fus_record_label_visit_|create:function:visit\.|create:function:store_label_follow|create:trigger:visit\.store_search|create:trigger:client\.fus_label_|create:index:visit\.visit__gin__)/;
					const sql = fresh.file.sql
						.split('\n\n-- step ')
						.filter((block) => !kept.test(block))
						.join('\n\n-- step ')
						.replace(
							/("client" uuid not null),\n\t"fus_record_label" text,\n\tfus_search tsvector [^\n]*\n/,
							'$1\n'
						);
					expect(sql).not.toContain('fus_record_label_visit_');
					expect(sql).not.toContain('"fus_record_label" text,');
					const previous = { ...fresh.file, sql };
					const db = TenantDb.typed(PgliteDb.make(yield* TestDb.open())),
						inspect = { text: INTROSPECT, params: [] },
						empty = migration_lines(yield* db.rows(IntrospectRow, inspect), true, true);
					yield* db.write({ text: executable(previous), params: [] });
					const lines = migration_lines(yield* db.rows(IntrospectRow, inspect), true, true);
					yield* fs.makeDirectory(source, { recursive: true });
					yield* fs.writeFileString(join(source, previous.name), previous.sql);
					yield* fs.writeFileString(join(source, 'snapshot.json'), fresh.snapshot);
					yield* fs.writeFileString(
						join(source, 'physical.json'),
						physical_definitions_of({ '': empty, [previous.name]: lines })
					);
					yield* fs.writeFileString(
						join(source, 'migrations.lock.json'),
						lock_of(fresh.snapshot, [previous], {
							physical: { '': physical_hash(empty), [previous.name]: physical_hash(lines) }
						})
					);
					const refused = yield* prepare_migrations(directory, labelled, { kind: 'verify' }).pipe(
						Effect.flip
					);
					expect(refused.message).toContain('run fuselage build');
					yield* prepare_migrations(directory, labelled, { kind: 'generate' });
					const bundle = yield* read_migrations(source);
					expect(bundle.files.map((file) => file.name)).toEqual([
						previous.name,
						'0002_runtime_functions.sql'
					]);
					const runtime = bundle.files[1]?.sql ?? '';
					// additive: the column, its rows given their label, then the search document over it in one rewrite
					const at = (text: string) => runtime.indexOf(text);
					expect(at('alter table "visit" add column "fus_record_label" text')).toBeGreaterThan(-1);
					expect(at('update "visit" m set "fus_record_label"')).toBeGreaterThan(
						at('alter table "visit" add column "fus_record_label" text')
					);
					expect(at('alter table "visit" add column fus_search')).toBeGreaterThan(
						at('update "visit" m set "fus_record_label"')
					);
					expect(runtime).toContain('create index "visit__gin__');
					expect(runtime).toContain(
						'create trigger store_search before insert or update of "client", "number" on "visit"'
					);
					expect(runtime).not.toMatch(/drop table|drop column if exists "?(?!fus_)/);
					// rows written by the previous release are found by the label once the migration ran, with no revision written
					const CLIENT = '22222222-2222-2222-2222-222222222222';
					yield* db.write({
						text: "insert into client(id,name) values($1,'Acme Rope')",
						params: [CLIENT]
					});
					yield* db.write({
						text: "insert into visit(id,client,number) values($1,$2,'V1')",
						params: [ID, CLIENT]
					});
					yield* db.write({
						text: executable({ name: '0002_runtime_functions.sql', sql: runtime }),
						params: []
					});
					const Kept = Schema.Struct({
						label: Schema.NullOr(Schema.String),
						found: Schema.Boolean,
						revision: Schema.Number
					});
					const read = db.rows(Kept, {
						text: "select fus_record_label as label, fus_search @@ fus_search_query('rope', false) as found, revision from visit",
						params: []
					});
					expect(yield* read).toEqual([{ label: 'Acme Rope · V1', found: true, revision: 1 }]);
					// …and kept as the client it follows changes
					yield* db.write({
						text: "update client set name='Basalt Twine' where id=$1",
						params: [CLIENT]
					});
					expect(yield* read).toEqual([{ label: 'Basalt Twine · V1', found: false, revision: 1 }]);
					yield* prepare_migrations(directory, labelled, { kind: 'verify' });
				})
			).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'a platform column new to a workspace is filled from the rows it holds, once, with no SQL to paste',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const directory = yield* root;
					const source = join(directory, 'migrations');
					const now = schema_slice(initial);
					const { sys_notification } = now.tables;
					if (sys_notification === undefined)
						return yield* Effect.die('the platform holds no notices');
					const { source: added, ...fields } = sys_notification.fields;
					expect(added).toBeDefined();
					// the release before: notices that do not say who is speaking
					const before = {
						...now,
						tables: { ...now.tables, sys_notification: { ...sys_notification, fields } }
					};
					yield* prepare_migrations(directory, before, { kind: 'generate' });
					const [first] = (yield* read_migrations(source)).files;
					if (first === undefined) return yield* Effect.die('initial migration missing');
					const db = TenantDb.typed(PgliteDb.make(yield* TestDb.open()));
					yield* db.write({ text: executable(first), params: [] });
					yield* db.write({
						text: "insert into sys_notification(id,recipient,member,title,at) values ('event:1:ana','{}','ana','Update tonight',now()), ('n1','{}','ana','Order approved',now())",
						params: []
					});
					yield* prepare_migrations(directory, initial, { kind: 'generate' });
					const { files } = yield* read_migrations(source);
					const next = files[1];
					if (files.length !== 2 || next === undefined)
						return yield* Effect.die('one migration was due');
					const at = (text: string) => next.sql.indexOf(text);
					expect(at('add column "source"')).toBeGreaterThan(-1);
					expect(at('update "sys_notification" set "source"')).toBeGreaterThan(
						at('add column "source"')
					);
					expect(at('alter column "source" set not null')).toBeGreaterThan(
						at('update "sys_notification" set "source"')
					);
					yield* db.write({ text: executable(next), params: [] });
					expect(
						yield* db.rows(Schema.Struct({ id: Schema.String, source: Schema.String }), {
							text: 'select id, source from sys_notification order by id',
							params: []
						})
					).toEqual([
						{ id: 'event:1:ana', source: 'workspace' },
						{ id: 'n1', source: 'app' }
					]);
					// a workspace that has had the step is asked for nothing more, and a new one has no rows to fill
					yield* prepare_migrations(directory, initial, { kind: 'generate' });
					expect((yield* read_migrations(source)).files).toHaveLength(2);
					yield* prepare_migrations(directory, initial, { kind: 'verify' });
					const fresh = yield* generate(
						null,
						now,
						{ number: 1, name: 'initial' },
						migration_objects
					);
					expect(fresh.file.sql).not.toContain('update "sys_notification"');
				})
			).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'a notice left with no member by a connection goes before every notice needs one, and that connection notifies',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const directory = yield* root;
					const source = join(directory, 'migrations');
					const now = schema_slice(initial);
					const { sys_integration, sys_notification } = now.tables;
					if (sys_integration === undefined || sys_notification === undefined)
						return yield* Effect.die('the platform holds no connections or no notices');
					const { notifies: added, ...fields } = sys_integration.fields;
					expect(added).toBeDefined();
					// the release before: a notice sent on a connection left a row of its own, with no member
					const before: SchemaSlice = {
						...now,
						tables: {
							...now.tables,
							sys_integration: { ...sys_integration, fields },
							sys_notification: {
								...sys_notification,
								fields: { ...sys_notification.fields, member: { kind: 'text', optional: true } },
								indexes: [{ on: ['member', 'at'], where: { member: { is_null: false } } }]
							}
						}
					};
					yield* prepare_migrations(directory, before, { kind: 'generate' });
					const [first] = (yield* read_migrations(source)).files;
					if (first === undefined) return yield* Effect.die('initial migration missing');
					const db = TenantDb.typed(PgliteDb.make(yield* TestDb.open()));
					yield* db.write({ text: executable(first), params: [] });
					yield* db.write({
						text: "insert into sys_integration(id,integration,name) values ('desk','whatsapp','Desk'), ('bot','telegram','Bot')",
						params: []
					});
					yield* db.write({
						text: `insert into sys_notification(id,recipient,member,title,at) values ('n1:ana','{"channel":"inbox"}','ana','Order approved',now()), ('n1:desk','{"channel":"desk"}',null,'Order approved',now())`,
						params: []
					});
					yield* prepare_migrations(directory, initial, { kind: 'generate' });
					const { files } = yield* read_migrations(source);
					const next = files[1];
					if (files.length !== 2 || next === undefined)
						return yield* Effect.die('one migration was due');
					expect(next.sql).toContain(
						'alter table "sys_notification" alter column "member" set not null'
					);
					yield* db.write({ text: executable(next), params: [] });
					expect(
						yield* db.rows(Schema.Struct({ id: Schema.String, member: Schema.String }), {
							text: 'select id, member from sys_notification',
							params: []
						})
					).toEqual([{ id: 'n1:ana', member: 'ana' }]);
					expect(
						yield* db.rows(Schema.Struct({ id: Schema.String, notifies: Schema.Boolean }), {
							text: 'select id, notifies from sys_integration order by id',
							params: []
						})
					).toEqual([
						{ id: 'bot', notifies: false },
						{ id: 'desk', notifies: true }
					]);
				})
			).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'appends schema versions in sequential SQL without changing applied migration files',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const db = TenantDb.typed(PgliteDb.make(yield* TestDb.open()));
					const directory = yield* root;
					const source = join(directory, 'migrations');
					yield* prepare_migrations(directory, initial, { kind: 'generate' });
					const original = (yield* read_migrations(source)).files[0];
					if (original === undefined) return yield* Effect.die('initial migration missing');
					yield* apply_migrations(db, initial, yield* read_migrations(source));
					yield* db.write({
						text: 'insert into entry(id,name) values($1,$2)',
						params: [ID, 'Before migration']
					});
					const next: EngineManifest = {
						...initial,
						models: {
							entry: {
								description: 'Entry',
								record_label: 'record.title',
								fields: { title: { kind: 'text', was: 'name' } }
							}
						},
						exposures: { entry: { queries: { default: { entry: { fields: 'all' } } } } }
					};
					yield* prepare_migrations(directory, next, { kind: 'generate' });
					expect(yield* fs.readFileString(join(source, original.name))).toBe(original.sql);
					const bundle = yield* read_migrations(source);
					expect(bundle.files.map((file) => file.name)).toEqual([
						'0001_initial.sql',
						'0002_schema.sql'
					]);
					yield* apply_migrations(db, next, bundle);
					const snapshot = yield* Schema.decodeUnknownEffect(HistorySnapshotSchema)(
						(yield* read_histories(
							db,
							next,
							{
								model: 'entry',
								view: true,
								records: [{ id: ID, at: { _tag: 'Revision', revision: 1 } }]
							},
							{ as: 'workspace' },
							{ now: '2026-11-03T00:00:00.000Z', today: '2026-11-03', tz: 'UTC' }
						))[0]
					);
					expect(snapshot.values.name).toBe('Before migration');
					expect(snapshot.compatible.title).toBe('Before migration');
					expect(snapshot.schema_version).toBe(
						yield* db.value(Schema.String, {
							text: "select meta->>'schema' from fus_history where collection='entry' and record=$1 and revision=1",
							params: [ID]
						})
					);
					yield* prepare_migrations(directory, next, { kind: 'verify' });
				})
			).pipe(Effect.provide(BunServices.layer))
	);
	it.live('a live-data check rolls back a split and backfill; corrected data retries once', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const db = TenantDb.typed(PgliteDb.make(yield* TestDb.open()));
				const directory = yield* root;
				const source = join(directory, 'migrations');
				const old: EngineManifest = {
					...initial,
					models: {
						entry: {
							description: 'An entry',
							record_label: 'record.name',
							fields: { name: { kind: 'text' }, minor: { kind: 'int' } }
						}
					}
				};
				const next: EngineManifest = {
					...old,
					models: {
						entry: {
							description: 'An entry',
							record_label: 'record.name',
							fields: {
								name: { kind: 'text' },
								minor: { kind: 'int' },
								given: { kind: 'text', optional: true },
								family: { kind: 'text', optional: true },
								amount: { kind: 'decimal', scale: 2, optional: true }
							}
						}
					}
				};
				yield* prepare_migrations(directory, old, { kind: 'generate' });
				yield* apply_migrations(db, old, yield* read_migrations(source));
				yield* db.write({
					text: 'insert into entry (id, name, minor) values ($1, $2, 12345), ($3, $4, 6789)',
					params: [ID, 'Ada Lovelace', '22222222-2222-2222-2222-222222222222', 'Prince']
				});
				yield* prepare_migrations(directory, next, { kind: 'generate' });
				const file = (yield* read_migrations(source)).files[1];
				if (file === undefined) return yield* Effect.die('second migration missing');
				yield* fs.writeFileString(
					join(source, file.name),
					`${file.sql}
update entry set given = split_part(name, ' ', 1), family = split_part(name, ' ', 2), amount = minor::numeric / 100;
-- check: names_have_two_parts
select id from entry where given is null or given = '' or family is null or family = '';
`
				);
				// Empty replay passes; only the populated database reveals the ambiguous source row.
				yield* prepare_migrations(directory, next, { kind: 'generate' });
				const bundle = yield* read_migrations(source);
				expect(yield* Effect.flip(apply_migrations(db, next, bundle))).toMatchObject({
					_tag: 'DbError',
					sqlstate: 'BM005'
				});
				expect(yield* receipts(db)).toEqual([{ n: 1 }]);
				expect(
					yield* db.rows(Rows, { text: 'select name from entry order by id', params: [] })
				).toEqual([{ name: 'Ada Lovelace' }, { name: 'Prince' }]);
				expect(
					yield* db.rows(Count, {
						text: "select count(*)::int as n from information_schema.columns where table_name='entry' and column_name in ('given','family','amount')",
						params: []
					})
				).toEqual([{ n: 0 }]);
				yield* db.write({
					text: "update entry set name='Grace Hopper' where name='Prince'",
					params: []
				});
				yield* apply_migrations(db, next, bundle);
				const converted = Schema.Struct({
					id: Schema.String,
					given: Schema.String,
					family: Schema.String,
					amount: Schema.String
				});
				const rows = yield* db.rows(converted, {
					text: 'select id, given, family, amount::text from entry order by id',
					params: []
				});
				expect(
					rows.map(({ amount, ...row }) => ({
						...row,
						amount: Number(amount) === (row.id === ID ? 123.45 : 67.89)
					}))
				).toEqual([
					{ id: ID, given: 'Ada', family: 'Lovelace', amount: true },
					{
						id: '22222222-2222-2222-2222-222222222222',
						given: 'Grace',
						family: 'Hopper',
						amount: true
					}
				]);
				// Re-applying a receipt must not overwrite edits made after the backfill.
				yield* db.write({ text: "update entry set given='Edited' where id=$1", params: [ID] });
				yield* apply_migrations(db, next, bundle);
				expect(yield* receipts(db)).toEqual([{ n: 2 }]);
				expect(
					yield* db.rows(Schema.Struct({ given: Schema.String }), {
						text: 'select given from entry where id=$1',
						params: [ID]
					})
				).toEqual([{ given: 'Edited' }]);
			})
		).pipe(Effect.provide(BunServices.layer))
	);

	it.live('generate keeps an edited file; a history applies once; a refused file rolls back', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				// the kit's database first: the worker's PGlite warm-up is not this file's work
				const db = TenantDb.typed(PgliteDb.make(yield* TestDb.open()));
				const directory = yield* root;
				const source = join(directory, 'migrations');
				yield* prepare_migrations(directory, initial, { kind: 'generate' });
				const bundle = yield* read_migrations(source);
				yield* apply_migrations(db, initial, bundle);
				// applied once: a second apply is a no-op
				yield* apply_migrations(db, initial, bundle);
				expect(yield* receipts(db)).toEqual([{ n: 1 }]);
				expect(
					(yield* db.rows(AppliedRow, { text: APPLIED, params: [] })).map((row) => row.checksum)
				).toEqual(bundle.files.map(checksum_of));

				yield* prepare_migrations(directory, extended, { kind: 'generate' });
				yield* db.write({
					text: 'insert into entry (id, name) values ($1, $2)',
					params: [ID, 'Kept']
				});
				const file = (yield* read_migrations(source)).files[1];
				if (file === undefined) return yield* Effect.die('second migration missing');
				// Scratch replay has no entries; this collision occurs only against the live database's existing row.
				const edited = `${file.sql}\nupdate entry set name = 'Changed';\ninsert into entry (id, name) select id, 'Duplicate' from entry;\n`;
				const lock = join(source, 'migrations.lock.json'),
					stale = yield* fs.readFileString(lock);
				yield* fs.writeFileString(join(source, file.name), edited);
				yield* prepare_migrations(directory, extended, { kind: 'generate' });
				expect(yield* fs.readFileString(join(source, file.name))).toBe(edited);
				// a build whose proof went elsewhere leaves the same inputs here: the lock still gets its proof
				const proved = yield* fs.readFileString(lock);
				yield* fs.writeFileString(lock, stale);
				yield* prepare_migrations(directory, extended, { kind: 'generate' });
				expect(yield* fs.readFileString(lock)).toBe(proved);
				expect(
					yield* Effect.flip(apply_migrations(db, extended, yield* read_migrations(source)))
				).toMatchObject({ _tag: 'DbError', sqlstate: '23505' });
				expect(yield* db.rows(Rows, { text: 'select name from entry', params: [] })).toEqual([
					{ name: 'Kept' }
				]);
				expect(yield* receipts(db)).toEqual([{ n: 1 }]);
			})
		).pipe(Effect.provide(BunServices.layer))
	);

	it.live(
		'a squash to head deletes the SQL it replaces; databases at head carry on, one short of it is refused',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const database = Effect.map(TestDb.open(), (pg) => TenantDb.typed(PgliteDb.make(pg)));
					const directory = yield* root;
					const source = join(directory, 'migrations');
					const squash = (m: EngineManifest, name: string) =>
						prepare_migrations(directory, m, { kind: 'generate', squash: name });
					const ledger = (db: TenantDbShape) => db.rows(AppliedRow, { text: APPLIED, params: [] });
					const [ran, behind] = [yield* database, yield* database];
					yield* prepare_migrations(directory, initial, { kind: 'generate' });
					const first = yield* read_migrations(source);
					yield* apply_migrations(ran, initial, first);
					yield* apply_migrations(behind, initial, first);
					yield* ran.write({
						text: 'insert into entry (id, name) values ($1, $2)',
						params: [ID, 'Kept']
					});
					yield* prepare_migrations(directory, extended, { kind: 'generate' });
					const second = (yield* read_migrations(source)).files[1];
					if (second === undefined) return yield* Effect.die('second migration missing');
					yield* fs.writeFileString(
						join(source, second.name),
						`${second.sql}\n-- step fill (data)\nupdate entry set note = name;\n`
					);
					// no database can have run what the lock does not hold yet
					expect((yield* Effect.flip(squash(extended, 'head'))).message).toContain(
						'the lock already holds'
					);
					yield* prepare_migrations(directory, extended, { kind: 'generate' });
					yield* apply_migrations(ran, extended, yield* read_migrations(source));

					// the same build may change the models: its migration follows the baseline, for every database to run
					const next: EngineManifest = {
						...initial,
						models: {
							entry: {
								description: 'An entry',
								record_label: 'record.name',
								fields: {
									name: { kind: 'text' },
									note: { kind: 'text', optional: true },
									code: { kind: 'text', optional: true }
								}
							}
						}
					};
					yield* squash(next, 'head');
					const kept = ['migrations.lock.json', 'snapshot.json', 'squashes'];
					expect((yield* fs.readDirectory(source)).toSorted()).toEqual([
						'0003_schema.sql',
						...kept
					]);
					yield* prepare_migrations(directory, next, { kind: 'verify' });
					const squashed = yield* read_migrations(source);
					expect(squashed.squashes.map((file) => file.name)).toEqual([
						expect.stringMatching(/^0002_squash_head_[a-f0-9]{12}\.sql$/)
					]);
					const fresh = yield* database;
					for (const db of [ran, fresh]) yield* apply_migrations(db, next, squashed);
					expect(yield* Effect.flip(apply_migrations(behind, next, squashed))).toMatchObject({
						code: 'migration_changed',
						message: expect.stringContaining(`has not applied ${second.name}`)
					});
					expect(yield* receipts(behind)).toEqual([{ n: 1 }]);

					// what an earlier release committed beside them is not read, and goes with the next squash
					yield* fs.makeDirectory(join(source, 'archive', 'retained'), { recursive: true });
					yield* fs.writeFileString(join(source, 'physical.json'), '{}');
					yield* prepare_migrations(directory, next, { kind: 'verify' });
					yield* squash(next, 'again');
					expect((yield* fs.readDirectory(source)).toSorted()).toEqual(kept);
					expect(yield* fs.readDirectory(join(source, 'squashes'))).toHaveLength(1);
					const last = yield* read_migrations(source);
					expect(last.files).toEqual([]);
					for (const db of [ran, fresh]) yield* apply_migrations(db, next, last);
					expect((yield* ledger(ran)).map((row) => row.name)).toEqual([
						'0001_initial.sql',
						'0002_schema.sql',
						'0003_schema.sql'
					]);
					expect((yield* ledger(fresh)).map((row) => row.name)).toEqual([
						squashed.squashes[0]?.name,
						'0003_schema.sql'
					]);
					expect(
						yield* ran.rows(
							Schema.Struct({ name: Schema.String, note: Schema.NullOr(Schema.String) }),
							{ text: 'select name, note from entry', params: [] }
						)
					).toEqual([{ name: 'Kept', note: 'Kept' }]);
					expect((yield* Effect.flip(squash(next, 'more'))).message).toContain('nothing to squash');
				})
			).pipe(Effect.provide(BunServices.layer))
	);

	it.live('an unaccepted destructive step writes nothing; accepting it then generates', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const directory = yield* root;
				const source = join(directory, 'migrations');
				yield* prepare_migrations(directory, initial, { kind: 'generate' });
				yield* prepare_migrations(directory, extended, { kind: 'generate' });
				const before = yield* Effect.forEach(yield* fs.readDirectory(source), (name) =>
					Effect.map(fs.readFileString(join(source, name)), (text) => [name, text] as const)
				);
				// dropping `note` is destructive
				expect(
					(yield* Effect.flip(prepare_migrations(directory, initial, { kind: 'generate' }))).message
				).toContain('accept');
				const after = yield* Effect.forEach(yield* fs.readDirectory(source), (name) =>
					Effect.map(fs.readFileString(join(source, name)), (text) => [name, text] as const)
				);
				expect(after.sort()).toEqual(before.sort());
				yield* prepare_migrations(directory, initial, { kind: 'generate', accept: true });
				expect((yield* read_migrations(source)).files).toHaveLength(3);
			})
		).pipe(Effect.provide(BunServices.layer))
	);

	// data is the edit's to change; the schema is the model's, so a hand edit may not leave the two apart
	const DRIFT = [
		`alter table entry add column extra text`,
		`alter table entry alter column note set not null`,
		`alter table entry alter column name set default 'x'`,
		`alter table entry alter column note type text collate "C"`,
		`alter table entry add constraint positive check (length(name) > 0)`,
		`create index extra on entry (name)`,
		`create table extra (id int)`,
		`create view extra as select 1 as one`,
		`create sequence extra`,
		`create function extra() returns int language sql as 'select 1'`,
		`create aggregate extra(int) (sfunc = int4pl, stype = int)`,
		`create type extra as enum ('a')`,
		`create domain extra as text`,
		`create schema extra`,
		`create rule extra as on insert to entry do instead nothing`,
		`create policy extra on entry using (true)`,
		`alter table entry disable trigger all`,
		`alter table entry set (fillfactor = 50)`
	];
	it.effect(
		'proves a data edit and refuses every edit that leaves the declared schema',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const directory = yield* root;
					const source = join(directory, 'migrations');
					yield* prepare_migrations(directory, initial, { kind: 'generate' });
					yield* prepare_migrations(directory, extended, { kind: 'generate' });
					const file = (yield* read_migrations(source)).files[1];
					if (file === undefined) return yield* Effect.die('second migration missing');
					const passed: string[] = [];
					for (const statement of DRIFT) {
						yield* fs.writeFileString(join(source, file.name), `${file.sql}\n${statement};\n`);
						const proof = yield* Effect.result(
							prepare_migrations(directory, extended, { kind: 'generate' })
						);
						if (proof._tag === 'Success') passed.push(statement);
					}
					expect(passed).toEqual([]);
					yield* fs.writeFileString(
						join(source, file.name),
						`${file.sql}\nupdate entry set note = name where note is null;\n`
					);
					yield* prepare_migrations(directory, extended, { kind: 'generate' });
				})
			).pipe(Effect.provide(BunServices.layer)),
		60_000
	);

	it.live(
		'generates shape data steps without deadlocking, flags them empty until filled or accepted, and ignores legacy files',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const directory = yield* root;
					const source = join(directory, 'migrations');
					const before: EngineManifest = {
						...initial,
						models: {
							entry: {
								description: 'An entry',
								record_label: 'record.name',
								fields: {
									name: { kind: 'text' },
									payload: {
										kind: 'json',
										optional: true,
										shape: { kind: 'object', fields: { label: { kind: 'text' } } }
									}
								}
							}
						}
					};
					const after: EngineManifest = {
						...before,
						models: {
							entry: {
								description: 'An entry',
								record_label: 'record.name',
								fields: {
									name: { kind: 'text' },
									payload: {
										kind: 'json',
										optional: true,
										shape: {
											kind: 'object',
											fields: {
												label: { kind: 'text' },
												code: { kind: 'text', optional: true }
											}
										}
									}
								}
							}
						}
					};
					yield* prepare_migrations(directory, before, { kind: 'generate' });
					yield* prepare_migrations(directory, after, { kind: 'generate' });
					const second = join(source, '0002_schema.sql');
					expect(yield* fs.exists(second)).toBe(true);
					const generatedSql = yield* fs.readFileString(second);
					expect(generatedSql).toContain('-- action-required:');
					expect(
						migrationFileRules([{ name: '0002_schema.sql', sql: generatedSql }]).map((f) => f.code)
					).toEqual(['check/empty-migration-data-step']);

					const acceptedSql = generatedSql.replace(
						'-- step data:entry.payload (data)',
						'-- step data:entry.payload (data)\n-- accept: data:entry.payload'
					);
					yield* fs.writeFileString(second, acceptedSql);
					expect(migrationFileRules([{ name: '0002_schema.sql', sql: acceptedSql }])).toEqual([]);
					yield* prepare_migrations(directory, after, { kind: 'generate' });
					yield* prepare_migrations(directory, after, { kind: 'verify' });

					const backfilledSql = generatedSql.replace(
						'-- step data:entry.payload (data)',
						'-- step data:entry.payload (data)\nupdate entry set payload = payload where payload is not null;'
					);
					yield* fs.writeFileString(second, backfilledSql);
					expect(migrationFileRules([{ name: '0002_schema.sql', sql: backfilledSql }])).toEqual([]);
					yield* prepare_migrations(directory, after, { kind: 'generate' });
					yield* prepare_migrations(directory, after, { kind: 'verify' });

					const legacySql = generatedSql.replace(/^-- action-required:.*\n/m, '');
					expect(migrationFileRules([{ name: '0002_schema.sql', sql: legacySql }])).toEqual([]);
				})
			).pipe(Effect.provide(BunServices.layer))
	);
});
