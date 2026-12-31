// The backfill's page statement (`backfill.ts`), built whole from its inputs and described against the schema by
// `backfill.verify.sql.ts`.
import { q } from '@norbital-ai/store';
import { catalog_of } from '../access/pred.ts';
import { open_sql } from '../approvals/sql.ts';
import type { Commit } from '../db/captured.ts';
import { storedRowSql } from '../db/stored.ts';
import type { EngineManifest } from '../manifest.ts';
import { enqueue, next_due } from '../runs/queue.ts';
import { Chain } from '../write/sql.ts';
import { generation, key, SYNC_BACKFILL } from './backfill.ts';
import type { RemoteSync } from './index.ts';
import { enqueueReplicas } from './outbox.ts';

const PAGE_ROWS = 250;
const PAGE_BYTES = 1024 * 1024;

/** One page of a write sync's current rows, queued for its connection, and the run of the page after it. */
export const pageCommit = (
	m: EngineManifest,
	s: RemoteSync,
	x: { readonly instance: string; readonly generation: string; readonly after: string | null },
	now: string
): Commit => {
	const cat = catalog_of(m);
	const c = new Chain(),
		at = c.p(now),
		name = c.p(s.name),
		instance = c.p(x.instance),
		version = c.p(x.generation);
	const target = c.cte(
		'target',
		`SELECT i.id FROM sys_integration i WHERE i.id = ${instance}
	AND i.active AND i.integration = ${c.p(s.definition)} AND ${generation(m, s, c, 'i.updated_at')} = ${version}`
	);
	// pages walk the primary key in its own order, from after the last page's highest key
	const candidates = c.cte(
		'candidates',
		`SELECT t.id, t.revision, ${storedRowSql(cat, s.model, 't')} AS image
	FROM ${q(s.model)} t WHERE EXISTS (SELECT 1 FROM ${target})
	${x.after === null ? '' : `AND t.id > ${c.p(x.after)}::${cat.models.get(s.model)?.fields.get('id')?.pg ?? 'text'}`} ORDER BY t.id LIMIT ${PAGE_ROWS}`
	);
	const page = c.cte(
		'page',
		`SELECT id, revision, image FROM (
	SELECT *, row_number() OVER (ORDER BY id) AS n,
	sum(octet_length(image::text)) OVER (ORDER BY id) AS bytes FROM ${candidates}
) bounded WHERE n = 1 OR bytes <= ${PAGE_BYTES}`
	);
	// a derived revision (a rollup) is sent by no write, so it is nothing left to send here either
	const queued = enqueueReplicas(
		c,
		now,
		`SELECT ${name}::text AS sync, ${instance}::text AS instance,
	${c.p(s.model)}::text AS model, p.id::text AS record,
		CASE WHEN r.id IS NULL THEN 'create' ELSE 'update' END AS op, p.revision AS record_revision, true AS preserve_local,
		(SELECT coalesce(jsonb_agg(k), '[]'::jsonb) FROM jsonb_object_keys(p.image) k
		WHERE k NOT IN ('id', 'revision', 'created_at', 'created_by', 'updated_at', 'updated_by')) AS changed,
		p.image, NULL::text AS writer FROM ${page} p
	LEFT JOIN sys_sync_row r ON r.sync = ${name} AND r.instance = ${instance} AND r.record = p.id::text
	WHERE ${s.entry.initialize === 'unbound' ? 'r.id IS NULL AND ' : ''}(r.acked_revision IS NULL OR r.acked_revision < p.revision - (SELECT count(*) FROM fus_history h
		WHERE h.collection = ${c.p(s.model)} AND h.record = p.id::text::uuid AND h.revision > r.acked_revision
		AND h.revision <= p.revision AND h.cause = 'derived'))
	AND NOT EXISTS (SELECT 1 FROM sys_outbox o WHERE o.sync = ${name} AND o.instance = ${instance}
		AND o.record = p.id::text AND o.record_revision >= p.revision)
	AND NOT EXISTS (SELECT 1 FROM fus_approvals a CROSS JOIN LATERAL jsonb_array_elements(a.records) held
		WHERE ${open_sql('a.state')} AND held ->> 'collection' = ${c.p(s.model)} AND held ->> 'id' = p.id::text)`
	);
	const next = `(SELECT id::text FROM ${page} ORDER BY id DESC LIMIT 1)`;
	enqueue(
		c,
		{
			select: `SELECT ${c.p(SYNC_BACKFILL)}::text AS automation,
	jsonb_build_object('sync', ${name}::text, 'instance', ${instance}::text, 'generation', ${version}::text, 'after', ${next}) AS input,
	${at}::timestamptz AS due_at, ${key(`${name}::text`, `${instance}::text`, `${version}::text`, next)} AS key,
	'schedule'::text AS cause, 0 AS depth WHERE (SELECT count(*) FROM ${candidates}) = ${PAGE_ROWS}
	OR (SELECT count(*) FROM ${candidates}) > (SELECT count(*) FROM ${page})`
		},
		{ conflict: 'keep' }
	);
	return {
		chain: c,
		select: `(SELECT count(*)::int FROM ${queued}) AS queued, ${next_due(c)}::text AS next`
	};
};
