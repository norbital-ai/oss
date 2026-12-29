// Native read plans persisted only after a provisional commit; guest flow output never supplies them.
import { Effect, Schema } from 'effect';
import { DbError, type Sql } from '@norbital-ai/host-api';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { Chain, digestOf, type ReadGuards } from '../write/sql.ts';

export const StoredReadGuards = Schema.Struct({
	sourceEpoch: Schema.String,
	tables: Schema.Array(Schema.String),
	fingerprints: Schema.Array(
		Schema.Struct({
			sql: Schema.Struct({ text: Schema.String, params: Schema.Array(Schema.Json) }),
			digest: Schema.String
		})
	)
});
export type StoredReadGuards = typeof StoredReadGuards.Type;

/** Initial admission never replaces an existing baseline on an idempotent retry. Decisions refresh only after validation. */
export function readGuardBaseline(
	request_id: string,
	guards: ReadGuards,
	sourceEpoch: string,
	refresh?: string
): Sql {
	const c = new Chain();
	c.cte('idem', 'SELECT 1 AS active');
	const fingerprints = guards.fingerprints.map(
		(fingerprint) =>
			`jsonb_build_object('sql', ${c.p({ text: fingerprint.sql.text, params: fingerprint.sql.params })}::jsonb, 'digest', ${digestOf(c.embed(fingerprint.sql))})`
	);
	const baseline = `jsonb_build_object('sourceEpoch', ${c.p(sourceEpoch)}::text, 'tables', ${c.p(guards.tables)}::jsonb, 'fingerprints', jsonb_build_array(${fingerprints.join(', ')}))`;
	const match = UUID_PATTERN.test(request_id) ? `id = ${c.p(request_id)}::uuid` : 'false';
	const replace =
		refresh === undefined
			? " AND NOT (route ? '__fuselageReadGuards')"
			: ` AND route ->> '__fuselageReadGuardRefresh' = ${c.p(refresh)}`;
	c.cte(
		'read_guard_baseline',
		`UPDATE fus_approvals SET route = jsonb_set(route - '__fuselageReadGuardRefresh', '{__fuselageReadGuards}', ${baseline})
WHERE ${match}${replace} RETURNING id`
	);
	c.assert(
		`(SELECT count(*) FROM read_guard_baseline) = 1 OR EXISTS (SELECT 1 FROM fus_approvals WHERE ${match} AND route ? '__fuselageReadGuards')`,
		'conflict',
		JSON.stringify({ model: 'approval_request', ids: [request_id] })
	);
	return c.sql('(SELECT count(*) FROM read_guard_baseline)::int AS updated');
}

/** Whether every read a request was prepared from still runs: `false` once a release dropped a table or column of one. */
export const still_reads = (db: Pick<TenantDbShape, 'read'>, { fingerprints }: StoredReadGuards) =>
	db
		.read(
			fingerprints.map(({ sql }) => ({
				text: `SELECT count(*) FROM (${sql.text}) prepared`,
				params: sql.params
			}))
		)
		.pipe(
			Effect.as(true),
			Effect.catchIf(
				(error) => error instanceof DbError && error.sqlstate.startsWith('42'),
				() => Effect.succeed(false)
			)
		);
