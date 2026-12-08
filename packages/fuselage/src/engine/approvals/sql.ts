import { literal } from '@norbital-ai/store';
import { OPEN } from './machine.ts';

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
