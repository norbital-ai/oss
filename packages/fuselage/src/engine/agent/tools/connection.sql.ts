// The statement of a request through a connection (`connection.ts`), built whole from its inputs and described against
// the schema by `connection.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/**
 * The active connections of `integration` that `member` may use, two at most: their own, and where `workspace` the
 * shared ones; or the one with id `instance`.
 */
export const usableConnectionsSql = (
	integration: string,
	member: string | null,
	workspace: boolean,
	instance: string | undefined
): Sql => ({
	text: `SELECT id, epoch FROM sys_integration
			WHERE integration = $1 AND active AND (owner = $2 OR (owner IS NULL AND $3))
			AND ($4::text IS NULL OR id = $4) LIMIT 2`,
	params: [integration, member, workspace, instance ?? null]
});
