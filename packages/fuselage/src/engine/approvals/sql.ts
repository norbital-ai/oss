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
