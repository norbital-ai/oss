// The approvals' own reads (`approvals.ts`), each built whole from its inputs and described against the schema by
// `approvals.verify.sql.ts`. What a request or a decision writes is pieces of the act's statement.
import type { Sql } from '@norbital-ai/host-api';
import { literal, q, type Catalog } from '@norbital-ai/store';
import { sql } from '../db/sql.ts';
import type { CompiledDynamicCron } from '../runs/timers.ts';
import { STORED } from './sql.ts';

/** One stored request. */
export const requestSql = (id: string): Sql => sql(`${STORED} WHERE id = $1::uuid`, id);

/** The zones the held records `ids` name for each dynamic-zone cron of their model. */
export const zonesSql = (
	cat: Catalog,
	zoned: readonly {
		readonly dc: Pick<CompiledDynamicCron, 'model' | 'column'>;
		readonly ids: readonly string[];
	}[]
): Sql => ({
	text: zoned
		.map(
			(
				{ dc },
				index
			) => `SELECT DISTINCT ${literal(`${dc.model}.${dc.column}`)}::text AS key, ${q(dc.column)}::text AS zone
	FROM ${q(cat.exposures.get(dc.model)?.model.name ?? dc.model)} WHERE id = ANY(ARRAY(SELECT x::${cat.models.get(dc.model)?.fields.get('id')?.pg ?? 'text'} FROM jsonb_array_elements_text($${index + 1}::jsonb) x))
	AND ${q(dc.column)} IS NOT NULL`
		)
		.join('\nUNION ALL\n'),
	params: zoned.map(({ ids }) => JSON.stringify(ids))
});
