import { capturePiece } from '../db/captured.ts';
import type { Chain } from '../write/sql.ts';

/**
 * Purge requests and their dependent rows in the owning captured statement: each request's notices by their keys, and
 * the notices `otherNotices` selects (their ids).
 */
export function purgeProposals(c: Chain, where: string, otherNotices?: string): void {
	capturePiece(c, 'approvals_gone', 'fus_approvals', `DELETE FROM fus_approvals a WHERE ${where}`);
	capturePiece(
		c,
		'approval_requests_gone',
		'approval_request',
		'DELETE FROM approval_request WHERE id = ANY(ARRAY(SELECT id FROM approvals_gone))'
	);
	// a request's notices are keyed `approval-needed:<id>:…` (its approvers') and `approval:<id>:…` (its requester's): text
	// sorts by code point, so each prefix is one range of the unique `once` index
	capturePiece(
		c,
		'notices_gone',
		'sys_notification',
		`DELETE FROM sys_notification n WHERE n.id = ANY(ARRAY(
		SELECT m.id FROM approvals_gone a CROSS JOIN LATERAL (VALUES ('approval-needed:'), ('approval:')) k(kind)
		JOIN sys_notification m ON m.once >= k.kind || a.id::text || ':' AND m.once < k.kind || a.id::text || ';'${
			otherNotices === undefined
				? ''
				: `
		UNION ALL ${otherNotices}`
		}))`
	);
}
