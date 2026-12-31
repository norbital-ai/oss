// The build's plan certificate: told that every table holds `ASSUMED_ROWS`, PostgreSQL reads by key what a statement
// reaches only by key, and tests a row against a set it hashed once. A table the statement also reads by condition, its
// own among them, is not held to this: a plan names the table a node reads, not which of the statement's reads it is.
// It reads plans only (`EXPLAIN`), on the scratch database the answer certificate loaded: the planner takes a table's
// size from its pages on disk, so a table must hold a row before its row count can be told.
// sql-inline: a certificate's own statements; every build runs them on its scratch database
import type { Json } from '@norbital-ai/store';
import type { Sql } from '@norbital-ai/host-api';

/** The rows the planner is told each table and index holds: enough that reading a table whole never costs least. */
export const ASSUMED_ROWS = 100_000;
/**
 * Tells the planner so, until the certificate's transaction is rolled back. A row count is scaled by pages held over
 * pages recorded, so the pages recorded are the pages held.
 */
export const ASSUME: Sql = {
	text: `UPDATE pg_class SET reltuples = ${ASSUMED_ROWS}, relpages = greatest(1, pg_relation_size(oid) / current_setting('block_size')::int) WHERE relnamespace = current_schema()::regnamespace AND relkind IN ('r', 'i')`,
	params: []
};
export const explained = (sql: Sql): Sql => ({
	text: `EXPLAIN (FORMAT JSON) ${sql.text}`,
	params: sql.params
});

const isRecord = (value: Json | undefined): value is { readonly [key: string]: Json } =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * What a statement's plan does that the statement does not mean, in words an author reads. `plan` is one `EXPLAIN (FORMAT
 * JSON)` answer; `keyed` the tables the statement reaches only by key or through a relationship
 * (`Compiled.dependencies`: its `models` that are not `scanned`).
 */
export function unintended(plan: Json, keyed: ReadonlySet<string>): string[] {
	const found = new Set<string>();
	const walk = (node: Json | undefined, parent: string): void => {
		if (!isRecord(node)) return;
		const { Plans: below, ...own } = node;
		// by key a statement reads the few rows its page names: not the table whole, nor an index walked for most of it
		const table = node['Relation Name'],
			rows = node['Plan Rows'];
		if (
			typeof table === 'string' &&
			keyed.has(table) &&
			(node['Node Type'] === 'Seq Scan' || (typeof rows === 'number' && rows >= ASSUMED_ROWS / 2))
		)
			found.add(`reads most of '${table}', which the statement reaches by key`);
		// a set a row is tested against is read once and hashed; one read again for each row is a lookup a row
		const name = node['Subplan Name'];
		if (
			node['Parent Relationship'] === 'SubPlan' &&
			node['Node Type'] === 'CTE Scan' &&
			typeof name === 'string' &&
			!parent.includes(`hashed ${name}`)
		)
			found.add(`reads the set ${String(node['CTE Name'])} again for every row it tests`);
		const text = JSON.stringify(own);
		for (const child of Array.isArray(below) ? below : []) walk(child, text);
	};
	const [top] = Array.isArray(plan) ? plan : [];
	walk(isRecord(top) ? top['Plan'] : undefined, '');
	return [...found];
}
