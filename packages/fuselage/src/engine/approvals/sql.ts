import { literal } from '@norbital-ai/store';
import { OPEN } from './machine.kernel.ts';

/** Native state spelling comes from the machine; compact preserves history SQL's existing bytes. */
export const open_sql = (column: 'state' | 'a.state' | 'ap.state', compact = false): string =>
	`${column} IN (${OPEN.map(literal).join(compact ? ',' : ', ')})`;
/**
 * A request's operation on its record: `action` is the act's verb, and an `upsert` or an `import` did to the record what
 * its checkpoint says.
 */
export const record_op_sql = (a: 'fus_approvals' | 'a'): string =>
	`CASE WHEN ${a}.action IN ('create', 'update', 'delete') THEN ${a}.action ELSE (SELECT r ->> 'op' FROM jsonb_array_elements(${a}.records) r
		WHERE r ->> 'collection' = ${a}.collection AND r ->> 'id' = ${a}.record LIMIT 1) END`;
/** The step request `a` waits on. */
export const step_sql = (a: string): string => `(${a}.route -> 'steps' -> ${a}.step)`;
/** A stored step's gates as a jsonb array: `all` of them, or the one gate it is (snapshot.ts `stepGates`). */
export const gates_sql = (step: string): string =>
	`coalesce(${step} -> 'all', jsonb_build_array(${step}))`;

/**
 * Unified eligibility predicate (isomorphic to `route.ts` `canApprove` & `isExactRequester`):
 * - Pending: non-requester (never previewed by requester) who can sign an unsatisfied gate, respecting `distinct_approvers`.
 * - ChangesRequested: exact requester with no active preview (`previewBy IS NULL`).
 */
export const eligible = (team: string, id: string, ref: string, previewBy: string): string =>
	`coalesce((a.state = 'Pending' AND ${id}::text IS NOT NULL
			AND a.requestor <> ${ref} AND a.requestor_user IS DISTINCT FROM ${id}::text
			AND (${previewBy}::text IS NULL OR (a.requestor <> ('member:' || ${previewBy}::text) AND a.requestor_user IS DISTINCT FROM ${previewBy}::text))
			AND (NOT coalesce((a.route ->> 'distinct_approvers')::boolean, false)
				OR (NOT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(a.route -> '__fuselageGateSigners', '[]'::jsonb)) gs WHERE gs ? ${id}::text)
					AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(a.route -> '__fuselagePriorSigners', '[]'::jsonb)) ps WHERE (ps -> 'signers') ? ${id}::text)))
			AND EXISTS (SELECT 1 FROM jsonb_array_elements(${gates_sql(step_sql('a'))}) WITH ORDINALITY AS gate(g, ord)
				WHERE (gate.g -> 'teams' ?| ARRAY(SELECT jsonb_array_elements_text(${team}::jsonb)) OR gate.g -> 'users' ? ${id}::text)
				AND coalesce(jsonb_array_length(a.route -> '__fuselageGateSigners' -> (gate.ord - 1)::int), 0) < (gate.g ->> 'required')::int
				AND NOT coalesce((a.route -> '__fuselageGateSigners' -> (gate.ord - 1)::int) ? ${id}::text, false)))
			OR (a.state = 'ChangesRequested' AND ${previewBy}::text IS NULL AND a.requestor = ${ref}), false)`;
/**
 * Selects stored requests (list.ts `StoredRow`). `fus_approvals` is a ledger no migration may write, so its columns
 * keep the names they were created with (`state`, `collection`, `requestor`); every read of it gives them the engine's.
 */
export const STORED = `SELECT id::text AS id,
		(SELECT revision FROM approval_request WHERE id = fus_approvals.id) AS revision, state AS status, step, requestor AS requester, requestor_user AS "user", route, collection AS model, record,
		${record_op_sql('fus_approvals')} AS action, action AS verb, records, log, to_json(at)#>>'{}' AS at_text FROM fus_approvals`;
