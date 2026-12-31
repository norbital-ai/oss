// The statements that hold a settings change to its reviewed revision (`settings.ts`), each built whole from its inputs
// and described against the schema by `settings.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { UNWRITTEN } from './settings.ts';

/** The row a change is reviewed against: its id, and the query of its revision by that id. */
type Reviewed = { readonly id: string; readonly version: string };

/** Fails unless `target` is at the reviewed `revision`, and locks its row until the transaction ends. */
export const unchangedSql = (target: Reviewed, revision: string): Sql => ({
	text: `SELECT fus_assert(coalesce((${target.version} FOR UPDATE), '${UNWRITTEN}') = $2, 'stale_settings', NULL)`,
	params: [target.id, revision]
});

/** The revision `target` is at. */
export const revisionSql = (target: Reviewed): Sql => ({
	text: `SELECT coalesce((${target.version}), '${UNWRITTEN}')`,
	params: [target.id]
});
