import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { catalog_of, compile, read, semantic, similar, where, type Scope } from '../src/index.ts';
import { is_operand } from '../src/decode.ts';

const cat = catalog_of({
	tables: {
		document: {
			fields: {
				title: { kind: 'text' },
				day: { kind: 'date' },
				at: { kind: 'instant' },
				period: { kind: 'period', of: 'date' },
				vector: { kind: 'vector', dim: 2, metric: 'l2' }
			},
			search: {
				text: ['title'],
				semantic: { model: 'text', dim: 2, fields: ['title'] },
				indexes: {
					stored: { field: 'vector', dim: 2, metric: 'l2' },
					derived: { dim: 2, metric: 'cosine' }
				}
			}
		}
	}
});

describe('read contract', () => {
	it.effect('only a policy read may test whether a date period contains today', () =>
		Effect.gen(function* () {
			const scope = { period: { contains: { var: 'today' } } };
			expect((yield* Effect.flip(where(cat, 'document', scope))).code).toBe('invalid');
			const grant = (w: unknown) => where(cat, 'document', w, 0, 'where', 0, false, true);
			expect(yield* grant(scope)).toEqual({
				t: 'period',
				field: 'period',
				op: 'contains',
				arg: { _tag: 'Var', text: 'today' }
			});
			for (const text of ['now', 'today - days(7)'])
				expect((yield* Effect.flip(grant({ period: { contains: { var: text } } }))).code).toBe(
					'invalid'
				);
			expect((yield* Effect.flip(grant({ day: { eq: { var: 'today' } } }))).code).toBe('invalid');
		})
	);
	it.effect('takes materialized time and requestor variables, and rejects time variables', () =>
		Effect.gen(function* () {
			for (const { field, clock } of [
				{ field: 'day', clock: { today: '' } },
				{ field: 'at', clock: { now: '-1h' } },
				{ field: 'day', clock: { startOf: 'month', shift: -1 } }
			]) {
				expect((yield* Effect.flip(where(cat, 'document', { [field]: { gte: clock } }))).code).toBe(
					'invalid'
				);
				expect(is_operand(clock)).toBe(false);
			}
			expect(
				(yield* Effect.flip(
					where(cat, 'document', {
						period: { overlaps: { from: { startOf: 'month' }, to: '2026-10-31' } }
					})
				)).code
			).toBe('invalid');
			expect(yield* where(cat, 'document', { day: { gte: '2026-10-01' } })).toEqual({
				t: 'cmp',
				field: 'day',
				op: 'gte',
				arg: { _tag: 'Lit', value: '2026-10-01' }
			});
			for (const text of ['today', 'today - days(7)', 'start_of_month(today)'])
				expect(
					(yield* Effect.flip(where(cat, 'document', { day: { gte: { var: text } } }))).message
				).toContain('materialize time before reading');
			expect(
				(yield* Effect.flip(where(cat, 'document', { day: { gte: { var: 'actor.id' } } }))).message
			).toContain('not a date');
			expect(
				(yield* Effect.flip(where(cat, 'document', { title: { eq: { var: 'actor.email' } } }))).code
			).toBe('invalid');
			expect(yield* where(cat, 'document', { title: { eq: { var: 'actor.id' } } })).toEqual({
				t: 'cmp',
				field: 'title',
				op: 'eq',
				arg: { _tag: 'Var', text: 'actor.id' }
			});
		})
	);

	it.effect("a list test takes a list or the requestor's own, never another relation's rows", () =>
		Effect.gen(function* () {
			const teams = catalog_of({
				tables: {
					sys_team: { fields: { name: { kind: 'text' } } },
					task: { fields: { team: { kind: 'ref', to: 'sys_team' } } }
				}
			});
			const ids = ['0192e5b0-0000-7000-8000-000000000001', '0192e5b0-0000-7000-8000-000000000002'];
			const sql = (test: unknown) =>
				Effect.flatMap(read(teams, 'task', { where: { team: { in: test } }, limit: 1 }), (ir) =>
					compile(teams, ir, { resolve: () => Effect.succeed(ids) })
				);
			for (const test of [ids, { var: 'actor.teams' }]) {
				const compiled = (yield* sql(test)).sql;
				expect(compiled.text).toContain('a0."team" = ANY(');
				expect(compiled.params).toContain(JSON.stringify(ids));
			}
			for (const test of [
				{ member: 'sys_session', field: 'id' },
				{ member: 'm:accounts', field: 'owner.id' }
			]) {
				const refused = yield* Effect.flip(sql(test));
				expect(refused.code).toBe('invalid');
				expect(refused.message).toContain('where.team.in: takes a list');
			}
		})
	);

	it.effect('compiles declared and hidden search indexes and validates their probes', () =>
		Effect.gen(function* () {
			const stored = yield* similar(cat, 'document', 'stored', {}, { limit: 3 });
			expect(stored).toMatchObject({ kind: 'similar', index: 'stored' });
			const scope: Scope = { rows: () => undefined };
			const storedSql = yield* compile(
				cat,
				stored,
				{ scope },
				{ field: 'vector', vector: [1, 2], take: 3 }
			);
			expect(storedSql.sql.text).toContain('a0."vector"');
			expect(storedSql.sql.text).toContain('<->');
			const derived = yield* similar(cat, 'document', 'derived', {}, { limit: 3 });
			const derivedSql = yield* compile(
				cat,
				derived,
				{},
				{ field: 'derived', vector: [1, 2], take: 3 }
			);
			expect(derivedSql.sql.text).toContain('a0."$idx_derived"');
			expect(derivedSql.sql.text).toContain('<=>');
			for (const vector of [[1], [1, Number.POSITIVE_INFINITY]])
				expect(
					(yield* Effect.flip(compile(cat, derived, {}, { field: 'derived', vector, take: 3 })))
						.code
				).toBe('invalid');
			expect((yield* Effect.flip(similar(cat, 'document', 'missing', {}, { limit: 3 }))).code).toBe(
				'invalid'
			);
			const meaning = yield* semantic(cat, 'document', { to: 'needle', limit: 3 });
			expect(meaning).toMatchObject({ kind: 'similar', index: '$semantic' });
			expect(
				(yield* compile(cat, meaning, {}, { field: '$semantic', vector: [1, 2], take: 3 })).sql.text
			).toContain('a0."fus_embedding"');
		})
	);

	it.effect('compiles hybrid /semantic reads with an index-friendly bounded top-K vector CTE', () =>
		Effect.gen(function* () {
			const ir = yield* read(cat, 'document', { search: '/semantic needle', limit: 10 });
			const compiled = yield* compile(
				cat,
				{ ...ir, total: true },
				{},
				{ field: '$semantic', vector: [1, 2], take: 0 }
			);
			expect(compiled.sql.text).toMatch(
				/^WITH "\$vec" AS \(SELECT \w+\."id", \(\w+\."fus_embedding" <=> \$\d+::vector\) AS d FROM "document" \w+ WHERE \w+\."fus_embedding" IS NOT NULL ORDER BY \w+\."fus_embedding" <=> \$\d+::vector LIMIT 100\)/
			);
			expect(compiled.sql.text).toContain(
				`UNION ALL SELECT '{"$total": ' || count(*) || '}' AS j FROM "$fused"`
			);
			const wider = yield* read(cat, 'document', { search: '/semantic needle', limit: 50 });
			const widerSql = yield* compile(
				cat,
				wider,
				{},
				{ field: '$semantic', vector: [1, 2], take: 0 }
			);
			expect(widerSql.sql.text).toMatch(
				/ORDER BY \w+\."fus_embedding" <=> \$\d+::vector LIMIT 200\)/
			);
		})
	);
});
