import { describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { build, constraint_index, type Sql } from '../src/index.ts';
import { database, exec, required, schema, script, table } from './support.ts';

const declaration = schema({
	ticket: table({
		audit: true,
		natural: ['code'],
		fields: {
			code: { kind: 'text' },
			title: { kind: 'text' },
			note: { kind: 'text', optional: true },
			checked_at: { kind: 'instant', optional: true },
			labels: { kind: 'text', many: true, default: [] },
			status: {
				kind: 'state',
				initial: 'draft',
				states: {
					draft: { to: ['review'] },
					review: { to: ['draft', 'done'] },
					done: {}
				}
			}
		},
		locks: {
			review: { where: { status: { eq: 'review' } }, except: ['status', 'note'] },
			done: { where: { status: { eq: 'done' } } }
		}
	})
});
const fresh = Effect.gen(function* () {
	const pg = yield* database;
	yield* script(pg, `${(yield* build(declaration)).join(';\n')};`);
	return pg;
});
const rejected = Effect.fnUntraced(function* (
	pg: Effect.Success<typeof database>,
	statement: Sql
) {
	const error = yield* Effect.flip(
		Effect.tryPromise({
			try: () =>
				pg.query(
					statement.text,
					statement.params.map((value) =>
						value !== null && typeof value === 'object' ? JSON.stringify(value) : value
					)
				),
			catch: (cause: unknown) => cause
		})
	);
	return yield* Schema.decodeUnknownEffect(
		Schema.Struct({ code: Schema.String, column: Schema.String, message: Schema.String })
	)(error);
});
const locked = Effect.fnUntraced(function* (
	pg: Effect.Success<typeof database>,
	statement: Sql,
	column: string,
	rule: 'review' | 'done'
) {
	const error = yield* Effect.flip(
		Effect.tryPromise({
			try: () =>
				pg.query(
					statement.text,
					statement.params.map((value) =>
						value !== null && typeof value === 'object' ? JSON.stringify(value) : value
					)
				),
			catch: (cause: unknown) => cause
		})
	);
	const native = yield* Schema.decodeUnknownEffect(
		Schema.Struct({ code: Schema.String, column: Schema.String, constraint: Schema.String })
	)(error);
	expect(native).toMatchObject({ code: '23514', column });
	expect((yield* constraint_index(declaration)).get(native.constraint)).toMatchObject({
		model: 'ticket',
		kind: 'locked',
		fields: [],
		rule
	});
});

describe('native state and lock triggers', () => {
	it.effect('defaults every create to its initial state and refuses noninitial creates', () =>
		Effect.gen(function* () {
			const pg = yield* fresh;
			const created = yield* exec(pg)({
				text: "INSERT INTO ticket (id, code, title) VALUES (uuidv7(), 'A', 'A'), (uuidv7(), 'B', 'B') RETURNING status",
				params: []
			});
			expect(created.map((row) => row['status'])).toEqual(['draft', 'draft']);
			const refusal = yield* rejected(pg, {
				text: "INSERT INTO ticket (id, code, title, status) VALUES (uuidv7(), 'C', 'C', 'draft'), (uuidv7(), 'D', 'D', 'done')",
				params: []
			});
			expect(refusal).toMatchObject({ code: '23514', column: 'status' });
			expect(refusal.message).toContain('status = draft');
			expect(yield* exec(pg)({ text: 'SELECT id FROM ticket', params: [] })).toHaveLength(2);
		})
	);

	it.effect('refuses an entire mixed batch when one state transition is undeclared', () =>
		Effect.gen(function* () {
			const pg = yield* fresh;
			yield* script(
				pg,
				`INSERT INTO ticket (id, code, title) VALUES (uuidv7(), 'A', 'A'), (uuidv7(), 'B', 'B');
				UPDATE ticket SET status = 'review' WHERE code = 'B';
				UPDATE ticket SET status = 'done' WHERE code = 'B';`
			);
			const refusal = yield* rejected(pg, {
				text: "UPDATE ticket SET status = 'review'",
				params: []
			});
			expect(refusal).toMatchObject({ code: '23514', column: 'status' });
			expect(refusal.message).toContain('status cannot move from done to review');
			expect(
				(yield* exec(pg)({
					text: 'SELECT code, status, revision FROM ticket ORDER BY code',
					params: []
				})).map((row) => [row['code'], row['status'], row['revision']])
			).toEqual([
				['A', 'draft', 1],
				['B', 'done', 3]
			]);
		})
	);

	it.effect(
		'enforces predicate locks against the stored row, while permitting unchanged values and exempt fields',
		() =>
			Effect.gen(function* () {
				const pg = yield* fresh;
				const row = required(
					(yield* exec(pg)({
						text: "INSERT INTO ticket (id, code, title) VALUES (uuidv7(), 'A', 'A') RETURNING id",
						params: []
					}))[0]
				);
				const id = String(row['id']);
				yield* exec(pg)({
					text: "UPDATE ticket SET status = 'review' WHERE id = $1",
					params: [id]
				});
				yield* locked(
					pg,
					{
						text: 'UPDATE ticket SET title = $2, note = $3 WHERE id = $1',
						params: [id, 'blocked', 'also rolled back']
					},
					'title',
					'review'
				);
				yield* locked(
					pg,
					{
						text: "UPDATE ticket SET labels = labels || ARRAY['blocked']::text[] WHERE id = $1",
						params: [id]
					},
					'labels',
					'review'
				);
				yield* locked(
					pg,
					{
						text: 'UPDATE ticket SET note = $2, checked_at = now() WHERE id = $1',
						params: [id, 'also rolled back']
					},
					'checked_at',
					'review'
				);
				expect(
					(yield* exec(pg)({
						text: 'SELECT title, note, labels, checked_at, status, revision FROM ticket WHERE id = $1',
						params: [id]
					}))[0]
				).toEqual({
					title: 'A',
					note: null,
					labels: [],
					checked_at: null,
					status: 'review',
					revision: 2
				});
				const changed = required(
					(yield* exec(pg)({
						text: "UPDATE ticket SET status = 'review', title = 'A', labels = labels || ARRAY[]::text[], note = 'allowed' WHERE id = $1 RETURNING title, labels, note, checked_at, status, revision",
						params: [id]
					}))[0]
				);
				expect(changed).toEqual({
					title: 'A',
					labels: [],
					note: 'allowed',
					checked_at: null,
					status: 'review',
					revision: 3
				});
				yield* exec(pg)({
					text: "UPDATE ticket SET status = 'done' WHERE id = $1",
					params: [id]
				});
				yield* locked(
					pg,
					{
						text: 'UPDATE ticket SET note = $2 WHERE id = $1',
						params: [id, 'blocked']
					},
					'note',
					'done'
				);
				yield* locked(
					pg,
					{
						text: 'DELETE FROM ticket WHERE id = $1',
						params: [id]
					},
					'id',
					'done'
				);
				expect(
					(yield* exec(pg)({
						text: 'SELECT title, note, labels, checked_at, status, revision FROM ticket WHERE id = $1',
						params: [id]
					}))[0]
				).toEqual({
					title: 'A',
					note: 'allowed',
					labels: [],
					checked_at: null,
					status: 'done',
					revision: 4
				});
			})
	);
});
