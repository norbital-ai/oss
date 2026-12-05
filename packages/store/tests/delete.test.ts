import { expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { build, type Json, type Sql, type TableSpec } from '../src/index.ts';
import { database, exec as executeSql, required, schema, script, table } from './support.ts';

const rejected = Effect.fnUntraced(function* (pg: Effect.Success<typeof database>, statement: Sql) {
	const error = yield* Effect.flip(
		Effect.tryPromise({
			try: () => pg.query(statement.text, [...statement.params]),
			catch: (cause) => cause
		})
	);
	return yield* Schema.decodeUnknownEffect(Schema.Struct({ code: Schema.String }))(error);
});

const one = (
	pg: Effect.Success<typeof database>,
	text: string,
	params: readonly Json[] = []
) => Effect.map(executeSql(pg)({ text, params }), (rows) => rows[0] ?? null);

for (const audited of [false, true]) {
	it.effect(
		`enforces cascade, nulling and restrictive deletes on ${audited ? 'audited' : 'plain'} tables`,
		() =>
			Effect.gen(function* () {
				const audit: Pick<TableSpec, 'audit'> = audited ? { audit: true } : {};
				const records = schema({
					parent: table({ ...audit, key: 'text', fields: { name: { kind: 'text' } } }),
					owned: table({
						...audit,
						key: 'text',
						fields: { parent: { kind: 'ref', to: 'parent', owned: true } }
					}),
					cascade: table({
						...audit,
						key: 'text',
						fields: { parent: { kind: 'ref', to: 'parent', on_delete: 'cascade' } }
					}),
					grandchild: table({
						...audit,
						key: 'text',
						fields: { parent: { kind: 'ref', to: 'owned', owned: true } }
					}),
					nullable: table({
						...audit,
						key: 'text',
						fields: { parent: { kind: 'ref', to: 'parent', optional: true, on_delete: 'set_null' } }
					}),
					restrict: table({
						...audit,
						key: 'text',
						fields: { parent: { kind: 'ref', to: 'parent', on_delete: 'restrict' } }
					}),
					default_ref: table({
						...audit,
						key: 'text',
						fields: { parent: { kind: 'ref', to: 'parent' } }
					}),
					override: table({
						...audit,
						key: 'text',
						fields: { parent: { kind: 'ref', to: 'parent', owned: true, on_delete: 'restrict' } }
					})
				});
				const pg = yield* database;
				yield* script(pg, `${(yield* build(records)).join(';\n')};`);
				expect(
					yield* executeSql(pg)({
						text: `SELECT c.relname AS owner, confdeltype::text AS deletion, confupdtype::text AS updating
					FROM pg_constraint JOIN pg_class c ON c.oid = conrelid WHERE contype = 'f' ORDER BY owner`,
						params: []
					})
				).toEqual([
					{ owner: 'cascade', deletion: 'c', updating: 'r' },
					{ owner: 'default_ref', deletion: 'r', updating: 'r' },
					{ owner: 'grandchild', deletion: 'c', updating: 'r' },
					{ owner: 'nullable', deletion: 'n', updating: 'r' },
					{ owner: 'override', deletion: 'r', updating: 'r' },
					{ owner: 'owned', deletion: 'c', updating: 'r' },
					{ owner: 'restrict', deletion: 'r', updating: 'r' }
				]);
				yield* script(
					pg,
					`INSERT INTO parent (id, name) VALUES
						('deleted', 'deleted'),
						('restricted', 'restricted'),
						('default', 'default'),
						('override', 'override'),
						('kept', 'kept');
					INSERT INTO owned (id, parent) VALUES ('owned', 'deleted'), ('blocked', 'restricted');
					INSERT INTO cascade (id, parent) VALUES ('cascade', 'deleted');
					INSERT INTO grandchild (id, parent) VALUES ('grandchild', 'owned'), ('blocked-grandchild', 'blocked');
					INSERT INTO nullable (id, parent) VALUES ('nullable', 'deleted');
					INSERT INTO restrict (id, parent) VALUES ('restrict', 'restricted');
					INSERT INTO default_ref (id, parent) VALUES ('default', 'default');
					INSERT INTO override (id, parent) VALUES ('override', 'override');`
				);

				for (const id of ['restricted', 'default', 'override']) {
					expect(
						yield* rejected(pg, { text: 'DELETE FROM parent WHERE id = $1', params: [id] })
					).toEqual({ code: '23001' });
					expect((yield* one(pg, 'SELECT id FROM parent WHERE id = $1', [id]))?.['id']).toBe(id);
				}
				expect((yield* one(pg, "SELECT parent FROM owned WHERE id = 'blocked'"))?.['parent']).toBe(
					'restricted'
				);
				expect(
					(yield* one(pg, "SELECT parent FROM grandchild WHERE id = 'blocked-grandchild'"))?.[
						'parent'
					]
				).toBe('blocked');
				expect(
					(yield* one(pg, "SELECT parent FROM restrict WHERE id = 'restrict'"))?.['parent']
				).toBe('restricted');
				expect(
					(yield* one(pg, "SELECT parent FROM default_ref WHERE id = 'default'"))?.['parent']
				).toBe('default');
				expect(
					(yield* one(pg, "SELECT parent FROM override WHERE id = 'override'"))?.['parent']
				).toBe('override');

				expect(
					yield* executeSql(pg)({
						text: "DELETE FROM parent WHERE id = 'deleted' RETURNING id",
						params: []
					})
				).toEqual([{ id: 'deleted' }]);
				expect(yield* one(pg, "SELECT id FROM parent WHERE id = 'deleted'")).toBeNull();
				expect(yield* one(pg, "SELECT id FROM owned WHERE id = 'owned'")).toBeNull();
				expect(yield* one(pg, "SELECT id FROM cascade WHERE id = 'cascade'")).toBeNull();
				expect(yield* one(pg, "SELECT id FROM grandchild WHERE id = 'grandchild'")).toBeNull();
				expect(
					(yield* one(pg, "SELECT parent FROM nullable WHERE id = 'nullable'"))?.['parent']
				).toBeNull();
				expect(
					(yield* executeSql(pg)({ text: 'SELECT id FROM parent ORDER BY id', params: [] })).map(
						(row) => row['id']
					)
				).toEqual(['default', 'kept', 'override', 'restricted']);
			})
	);
}

it.effect('advances an audited child after native SET NULL', () =>
	Effect.gen(function* () {
		const records = schema({
			parent: table({ key: 'text', fields: { name: { kind: 'text' } } }),
			child: table({
				audit: true,
				key: 'text',
				fields: {
					name: { kind: 'text' },
					parent: { kind: 'ref', to: 'parent', optional: true, on_delete: 'set_null' }
				},
				computed: { name_upper: { kind: 'text', expr: { upper: { field: 'name' } } } }
			})
		});
		const pg = yield* database;
		yield* script(pg, `${(yield* build(records)).join(';\n')};`);
		yield* script(pg, "INSERT INTO parent (id, name) VALUES ('parent', 'Parent');");
		yield* script(
			pg,
			`BEGIN;
			SET LOCAL store.write = '{"mode":"write","actor":"creator","at":null}';
			INSERT INTO child (id, name, parent) VALUES ('child', 'Created', 'parent');
			COMMIT`
		);
		const created = required(
			yield* one(pg, "SELECT revision, created_by FROM child WHERE id = 'child'")
		);
		expect(created['revision']).toBe(1);
		expect(created['created_by']).toBe('creator');

		yield* script(
			pg,
			`BEGIN;
			SET LOCAL store.write = '{"mode":"write","actor":"writer","at":null}';
			UPDATE child SET name = 'Kept' WHERE id = 'child';
			COMMIT`
		);
		const written = required(
			yield* one(pg, "SELECT revision, updated_by FROM child WHERE id = 'child'")
		);
		expect(written['revision']).toBe(2);
		expect(written['updated_by']).toBe('writer');

		// A native command's fixed timestamp makes the later FK action observable without a sleep.
		yield* script(
			pg,
			`BEGIN; SET LOCAL store.write = '{"mode":"write","actor":null,"at":"2000-01-01T00:00:00Z"}';
			UPDATE child SET name = name WHERE id = 'child'; COMMIT`
		);
		const before = required(
			yield* one(pg, "SELECT revision, updated_at, created_at FROM child WHERE id = 'child'")
		);
		yield* script(pg, "DELETE FROM parent WHERE id = 'parent';");
		const after = required(
			yield* one(
				pg,
				"SELECT name, parent, name_upper, revision, updated_at, updated_by, created_at FROM child WHERE id = 'child'"
			)
		);
		expect(after['name']).toBe('Kept');
		expect(after['parent']).toBeNull();
		expect(after['name_upper']).toBe('KEPT');
		expect(after['revision']).toBe(Number(before['revision']) + 1);
		expect(after['updated_at']).not.toEqual(before['updated_at']);
		expect(after['updated_by']).toBeNull();
		expect(after['created_at']).toEqual(before['created_at']);
	})
);
