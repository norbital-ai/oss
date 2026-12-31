// A seed restore's statements (`seed.ts`), each built whole from its inputs and described against the schema by
// `seed.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { database_value, literal, null_row_sql, q, type Catalog } from '@norbital-ai/store';
import type { Json } from '../../decl/values.ts';
import { rowSql, type RowWhere } from '../access/pred.ts';
import { history_piece, type rollups } from './commit.ts';
import { Chain } from './sql.ts';

/** A seed statement's write context: trusted stamps for the row trigger, and its own history (no raw-SQL trigger). */
const seedContext = (chain: Chain, now: string) =>
	chain.cte(
		'context',
		`SELECT set_config('store.write', jsonb_build_object('mode', 'seed', 'actor', NULL, 'at', ${chain.shared('now', now)}::timestamptz)::text, true),
	set_config('fuselage.write', statement_timestamp()::text, true),
	set_config('synchronous_commit', 'off', true)`
	);
/** The history of a seed piece's rows, from its own RETURNING images. */
const seedHistory = (
	chain: Chain,
	cat: Catalog,
	now: string,
	c: string,
	op: 'create' | 'update',
	o: string,
	n: string,
	rows: string
) => {
	chain.cte(
		'seed_changes',
		`SELECT ${literal(c)}::text AS c, id::text AS id, revision, ${chain.shared('now', now)}::timestamptz AS at, 'system:seed'::text AS actor,
	'${op}'::text AS op, 'seed'::text AS cause, ${o} AS o, ${n} AS n FROM ${rows}`
	);
	history_piece(
		chain,
		'seed_changes',
		cat.models.get(c)?.fields.get('id')?.pg === 'uuid' ? { uuid: true } : {}
	);
};

/** One chunk of `c`'s seeded rows, with their history. */
export const insertSql = (
	cat: Catalog,
	c: string,
	chunk: readonly Record<string, Json>[],
	now: string
): Sql => {
	// a key a row omits takes its column's default, never null: one recordset per key
	// shape, the shapes one statement
	const shapes = new Map<string, [Record<string, Json>, ...Record<string, Json>[]]>();
	for (const r of chunk) {
		const k = Object.keys(r).sort().join('\0');
		const list = shapes.get(k);
		if (list === undefined) shapes.set(k, [r]);
		else list.push(r);
	}
	const lists = [...shapes.values()];
	const chain = new Chain();
	const context = seedContext(chain, now);
	const inserts = lists.map((list, i) => {
		const cols = Object.keys(list[0]);
		return chain.cte(
			`ins${i}`,
			`INSERT INTO ${q(c)} (${cols.map(q).join(', ')})
                            SELECT ${cols.map((f) => `r.${q(f)}`).join(', ')} FROM jsonb_populate_recordset(${null_row_sql(c, cat.models.get(c)?.fields.keys() ?? [])}, ${chain.p(list)}::jsonb) r
                            WHERE EXISTS (SELECT 1 FROM ${context}) ON CONFLICT (id) DO NOTHING RETURNING *`
		);
	});
	chain.cte('ins', inserts.map((name) => `SELECT * FROM ${name}`).join(' UNION ALL '));
	if (cat.models.get(c)?.fields.has('revision'))
		seedHistory(chain, cat, now, c, 'create', 'NULL::jsonb', 'to_jsonb(ins)', 'ins');
	return chain.sql('(SELECT count(*)::int FROM ins) AS n');
};

/** A model's roll-up, its `where` compiled over the child row `c`. */
export type SeedRollup = {
	readonly rollup: ReturnType<typeof rollups>[number];
	readonly where: RowWhere | undefined;
};
/** One page of `c`'s parents after `after`, every roll-up derived in one write of each parent whose value moves. */
export const derivePageSql = (
	cat: Catalog,
	c: string,
	modelRollups: readonly SeedRollup[],
	after: string | null,
	limit: number,
	now: string
): Sql => {
	const ch = new Chain();
	const id = cat.models.get(c)?.fields.get('id')?.pg === 'uuid' ? 'uuid' : 'text';
	const from = ch.p(after);
	const page = ch.cte(
		'page',
		`SELECT id FROM ${q(c)} WHERE ${from}::${id} IS NULL OR id > ${from}::${id} ORDER BY id LIMIT ${limit}`
	);
	const fields: string[] = [];
	const sums: string[] = [];
	for (const { rollup: r, where: compiled } of modelRollups) {
		const where = compiled === undefined ? 'true' : rowSql(compiled, 'c', ch);
		const agg = r.kind === 'count' ? 'count(*)' : `coalesce(sum(c.${q(r.childField)}), 0)`;
		fields.push(q(r.field));
		sums.push(
			`(SELECT ${agg} FROM ${q(r.child)} c WHERE c.${q(r.fk)} = ${page}.id AND ${where}) AS ${q(r.field)}`
		);
	}
	const computed = ch.cte('computed', `SELECT ${page}.id, ${sums.join(', ')} FROM ${page}`);
	const context = seedContext(ch, now);
	ch.cte(
		'derived',
		`UPDATE ${q(c)} p SET ${fields.map((f) => `${f} = d.${f}`).join(', ')} FROM ${computed} d
				WHERE p.id = d.id AND ROW(${fields.map((f) => `p.${f}`).join(', ')}) IS DISTINCT FROM ROW(${fields.map((f) => `d.${f}`).join(', ')})
				AND EXISTS (SELECT 1 FROM ${context}) RETURNING new.id, new.revision, to_jsonb(old) AS o, to_jsonb(new) AS n`
	);
	seedHistory(ch, cat, now, c, 'update', 'derived.o', 'derived.n', 'derived');
	return ch.sql(
		`(SELECT count(*)::int FROM derived) AS n, (SELECT count(*)::int FROM ${page}) AS seen, (SELECT id::text FROM ${page} ORDER BY id DESC LIMIT 1) AS last`
	);
};

/** Refuses the seed at the first given value of the roll-up `field` that is not the derived one. */
export const driftSql = (
	cat: Catalog,
	c: string,
	field: string,
	values: readonly { readonly id: Json; readonly value: Json }[]
): Sql => ({
	text: `SELECT fus_assert(false, 'seed_drift', jsonb_build_object('model', $2::text, 'field', $3::text, 'id', p.id::text, 'value', p.${q(field)}::text)::text)
					FROM ${q(c)} p JOIN jsonb_populate_recordset(${null_row_sql(c, cat.models.get(c)?.fields.keys() ?? [])}, $1::jsonb) g ON g.id = p.id
					WHERE p.${q(field)} IS DISTINCT FROM g.${q(field)} LIMIT 1`,
	params: [
		JSON.stringify(values.map(({ id, value }) => ({ id, [field]: database_value(value) }))),
		c,
		field
	]
});

/** Raises the acknowledged revision of `c`'s rows already sent by the syncs `syncNames` to their stored one. */
export const ackedSql = (c: string, syncNames: readonly string[]): Sql => ({
	text: `UPDATE sys_sync_row r SET acked_revision = greatest(r.acked_revision, p.revision)
					FROM ${q(c)} p
					WHERE r.sync IN (SELECT jsonb_array_elements_text($1::jsonb)) AND r.record = p.id::text
					AND r.acked_revision IS NOT NULL AND r.acked_revision < p.revision`,
	params: [JSON.stringify(syncNames)]
});

/** Each `seq` counter raised to the highest seeded value of its period and scope. */
export const countersSql = (
	counters: readonly {
		readonly model: string;
		readonly field: string;
		readonly scope: string;
		readonly value: number;
	}[]
): Sql => ({
	text: `INSERT INTO fus_seq (model, field, scope, value)
				SELECT v.model, v.field, v.scope, v.value FROM jsonb_to_recordset($1::jsonb) AS v(model text, field text, scope text, value int)
				ON CONFLICT (model, field, scope) DO UPDATE SET value = greatest(fus_seq.value, excluded.value)`,
	params: [JSON.stringify(counters)]
});

/** Turns synchronous commit on for the transaction it opens, and gives that transaction an id. */
export const synchronousSql = (): Sql => ({
	text: "SELECT set_config('synchronous_commit', 'on', true), pg_current_xact_id()::text",
	params: []
});
