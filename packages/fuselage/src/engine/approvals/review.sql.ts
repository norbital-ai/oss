// The statement a resubmission's review reads its request by (`review.ts`), built whole from its inputs and described
// against the schema by `review.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { q, type Catalog } from '@norbital-ai/store';
import { sql } from '../db/sql.ts';

/** The checkpoints a request on `model` holds, and whether each of that model's records still stands. */
export const checkpointsSql = (cat: Catalog, model: string, request: string): Sql =>
	sql(
		`SELECT entry.collection AS model, entry.id, entry.op, entry.before, coalesce(entry.unnamed, false) AS unnamed,
		coalesce(entry.rebased, false) AS rebased, entry.o,
		CASE WHEN entry.collection = a.collection THEN EXISTS (SELECT 1 FROM ${q(cat.exposures.get(model)?.model.name ?? model)} t
			WHERE t.id = entry.id::${cat.models.get(model)?.fields.get('id')?.pg ?? 'text'}) ELSE true END AS stands
		FROM fus_approvals a, jsonb_to_recordset(a.records) AS entry(collection text,id text,op text,before int,unnamed boolean,rebased boolean,o jsonb) WHERE a.id=$1::uuid`,
		request
	);
