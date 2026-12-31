// The read that tells whether a request's read plans still run (`read-guards.ts`), built whole from its inputs and
// described against the schema by `read-guards.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
import { Chain, digestOf, type ReadGuards } from '../write/sql.ts';

/** A stored read plan, run for its count alone: it fails once a release dropped what it names. */
export const preparedReadSql = ({ text, params }: Sql): Sql => ({
	text: `SELECT count(*) FROM (${text}) prepared`,
	params
});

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
