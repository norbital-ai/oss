// The stored rows without what waits for approval, as the SQL source of each held model (`as_of: 'approved'`).
// sql-inline: wraps or builds reads from what a workspace declares; no statement check describes them yet
import type { Sql } from '@norbital-ai/host-api';
import { literal, null_row_sql, q, type Catalog } from '@norbital-ai/store';
import { open_sql } from '../approvals/sql.ts';

/**
 * `model` as `source`: a row an open request changed is its checkpoint's image instead (null: the request created it).
 * A checkpoint without an image holds a row its request left as it was (a held delete).
 */
export const approved_source = (cat: Catalog, model: string, source: string): string => {
	const held = `fus_approvals a CROSS JOIN LATERAL jsonb_array_elements(a.records) r
		WHERE ${open_sql('a.state')} AND r ->> 'collection' = ${literal(model)} AND r ? 'o'`;
	// the CASE keeps a null image from the cast however the planner orders the filters it pushes down
	return `${q(source)} AS NOT MATERIALIZED (SELECT original.* FROM ${q(model)} original
		WHERE original.id::text NOT IN (SELECT r ->> 'id' FROM ${held})
		UNION ALL SELECT before.* FROM (SELECT r -> 'o' AS o FROM ${held}) image CROSS JOIN LATERAL jsonb_populate_record(
			${null_row_sql(model, cat.models.get(model)?.fields.keys() ?? [])},
			CASE WHEN jsonb_typeof(image.o) = 'object' THEN image.o END) before WHERE jsonb_typeof(image.o) = 'object')`;
};

/** `statement` with `ctes` in scope, ahead of its own. */
export const with_ctes = (statement: Sql, ctes: readonly string[]): Sql => {
	const own = /^WITH (RECURSIVE )?/.exec(statement.text);
	const body = own === null ? ` ${statement.text}` : `, ${statement.text.slice(own[0].length)}`;
	return { ...statement, text: `WITH ${own?.[1] ?? ''}${ctes.join(', ')}${body}` };
};
