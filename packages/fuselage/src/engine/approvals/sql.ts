import { literal } from '@norbital-ai/store';
import { OPEN } from './machine.kernel.ts';
import { RETURNING } from './route.kernel.ts';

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

/** Whether who asked (`<kind>:<id>`) is still there: an active member, a key nobody revoked, or anyone else. */
const active_sql = (requestor: 'requestor' | 'a.requestor'): string =>
	`CASE split_part(${requestor}, ':', 1)
		WHEN 'member' THEN EXISTS (SELECT 1 FROM sys_user m WHERE m.id = substr(${requestor}, 8) AND m.active)
		WHEN 'api_key' THEN EXISTS (SELECT 1 FROM sys_api_key k WHERE k.id = substr(${requestor}, 9) AND k.revoked_at IS NULL)
		ELSE true END`;
/** A request's `requester_active` (`route.kernel.ts` `answerable` reads it). */
export const REQUESTER_ACTIVE = active_sql('a.requestor');
/** `answerable` of request `a`, for a write's own statement: the kernel's kinds, in SQL. */
export const ANSWERABLE = `(NOT a.route ? '__fuselageReadGuards' AND split_part(a.requestor, ':', 1) IN (${RETURNING.map(literal).join(', ')}) AND ${REQUESTER_ACTIVE})`;

/**
 * Eligibility predicate for mutating records held by an open approval request:
 * only the exact requester with no active preview (`previewBy IS NULL`) while the request is in `ChangesRequested`.
 * Pending requests are never mutated directly; approvers must use `request_changes` first.
 */
export const eligible = (ref: string, previewBy: string): string =>
	`coalesce(a.state = 'ChangesRequested' AND ${previewBy}::text IS NULL AND a.requestor = ${ref}, false)`;
/**
 * Selects stored requests (list.ts `StoredRow`). `fus_approvals` is a ledger no migration may write, so its columns
 * keep the names they were created with (`state`, `collection`, `requestor`); every read of it gives them the engine's.
 */
export const STORED = `SELECT id::text AS id,
		(SELECT revision FROM approval_request WHERE id = fus_approvals.id) AS revision, state AS status, step, requestor AS requester, requestor_user AS "user", ${active_sql('requestor')} AS requester_active, route, collection AS model, record,
		${record_op_sql('fus_approvals')} AS action, action AS verb, records, log, to_json(at)#>>'{}' AS at_text FROM fus_approvals`;
