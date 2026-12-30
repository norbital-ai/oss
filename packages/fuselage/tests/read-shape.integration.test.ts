// A read's statements stay cheap as a workspace grows because of how they are shaped, not because of an index: the
// suite seeds one synthetic workspace at 1,000 and then 10,000 accounts (two deals each, a note on one, only the
// relationships indexed), reads it through the engine as an administrator and as a rep whose policy reaches deals through
// an `is` hop and notes (as a root and as a layer) through a chain of two, and EXPLAINs each statement (ANALYZE,
// BUFFERS) on this test's own database. A chain of hops is resolved once from its narrow end, never tested a row at a
// time; a search across a label that follows a relation finds its rows through the stored document. Row, loop and buffer counts
// only, never times. A page whose order is the key or a relationship reads no more at 10,000 accounts than at 1,000; a
// later page no more than the first; no hashed subplan reads a whole table; no layer and no label reads a table once a
// row (each reads its rows for the whole page at once, nested layers included); a list of ids and a batch of gets are
// each one statement that finds its rows as one set; a search over a stored document builds none; nothing spills to
// disk; and a statement's generic plan (what a prepared statement switches to after five runs) is within 2× of its
// custom plan, the functions it calls included.
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema } from 'effect';
import { createHash } from 'node:crypto';
import type { Sql } from '@norbital-ai/host-api';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { lower_read, read_engine } from '../src/engine/query/engine.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import type { Json } from '../src/decl/values.ts';

const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		account: {
			description: 'A customer account',
			record_label: 'record.name',
			fields: { name: { kind: 'text' }, region: { kind: 'text' } },
			search: { text: ['name'] }
		},
		deal: {
			description: 'A deal with an account',
			record_label: "record.account.name + ' · ' + record.title",
			fields: { title: { kind: 'text' }, stage: { kind: 'text' }, amount: { kind: 'money' } }
		},
		note: { description: 'A note on a deal', fields: { body: { kind: 'text' } } }
	},
	relationships: {
		'account.owner': { to: 'sys_user', optional: true },
		'deal.account': { to: 'account', inverse: 'deals' },
		'note.deal': { to: 'deal', inverse: 'notes', owned: true }
	},
	exposures: {
		account: {
			queries: {
				default: {
					account: { fields: 'all' },
					'account.deals': { fields: 'all' },
					'account.deals.notes': { fields: 'all' }
				}
			}
		},
		deal: {
			queries: {
				default: {
					deal: { fields: 'all' },
					'deal.account': { fields: 'all' },
					'deal.notes': { fields: 'all' }
				}
			}
		},
		note: { queries: { default: { note: { fields: 'all' } } } }
	},
	policies: {
		rep: {
			audience: 'member',
			description: 'The deals of the accounts a rep owns',
			grants: {
				account: {
					queries: {
						default: {
							scopes: {
								account: { owner: { eq: { var: 'actor.id' } } },
								// a layer's scope crossing two hops
								'account.deals.notes': {
									deal: { is: { account: { is: { owner: { eq: { var: 'actor.id' } } } } } }
								}
							}
						}
					}
				},
				deal: {
					queries: {
						default: {
							scopes: { deal: { account: { is: { owner: { eq: { var: 'actor.id' } } } } } }
						}
					}
				},
				note: {
					queries: {
						default: {
							scopes: {
								note: { deal: { is: { account: { is: { owner: { eq: { var: 'actor.id' } } } } } } }
							}
						}
					}
				}
			}
		},
		viewer: {
			audience: 'member',
			description: 'Every deal, the accounts of one region',
			grants: {
				deal: { queries: { default: { scopes: { 'deal.account': { region: { eq: 'r1' } } } } } }
			}
		}
	},
	integrations: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};
/** Accounts a rep owns at every size: the rep's reads stay the same size while the workspace grows tenfold. */
const OWNED = 20;
const LIMIT = 25;
/** What a write keeps of a label across a relation, given to rows a seed wrote as a replica (past every trigger). */
const KEEP_LABELS = `DO $$ BEGIN PERFORM set_config('store.write', '{"mode": "maintain"}', true); UPDATE deal SET account = account WHERE fus_record_label IS NULL; END $$`;

type Node = {
	readonly 'Node Type': string;
	readonly 'Relation Name'?: string;
	readonly 'Subplan Name'?: string;
	readonly 'Parent Relationship'?: string;
	readonly 'Actual Rows'?: number;
	readonly 'Actual Loops'?: number;
	readonly 'Rows Removed by Filter'?: number;
	readonly 'Shared Hit Blocks'?: number;
	readonly 'Shared Read Blocks'?: number;
	readonly 'Temp Written Blocks'?: number;
	readonly Filter?: string;
	readonly 'Join Filter'?: string;
	readonly 'Index Cond'?: string;
	readonly 'Recheck Cond'?: string;
	readonly 'Hash Cond'?: string;
	readonly Output?: readonly string[];
	readonly Plans?: readonly Node[];
};
const NodeSchema: Schema.Codec<Node> = Schema.Struct({
	'Node Type': Schema.String,
	'Relation Name': Schema.optionalKey(Schema.String),
	'Subplan Name': Schema.optionalKey(Schema.String),
	'Parent Relationship': Schema.optionalKey(Schema.String),
	'Actual Rows': Schema.optionalKey(Schema.Number),
	'Actual Loops': Schema.optionalKey(Schema.Number),
	'Rows Removed by Filter': Schema.optionalKey(Schema.Number),
	'Shared Hit Blocks': Schema.optionalKey(Schema.Number),
	'Shared Read Blocks': Schema.optionalKey(Schema.Number),
	'Temp Written Blocks': Schema.optionalKey(Schema.Number),
	Filter: Schema.optionalKey(Schema.String),
	'Join Filter': Schema.optionalKey(Schema.String),
	'Index Cond': Schema.optionalKey(Schema.String),
	'Recheck Cond': Schema.optionalKey(Schema.String),
	'Hash Cond': Schema.optionalKey(Schema.String),
	Output: Schema.optionalKey(Schema.Array(Schema.String)),
	Plans: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<Node> => NodeSchema)))
});
const Explained = Schema.Array(Schema.Struct({ Plan: NodeSchema }));
const nodes = (n: Node): readonly Node[] => [n, ...(n.Plans ?? []).flatMap(nodes)];
const loops = (n: Node) => n['Actual Loops'] ?? 0;
/**
 * What one branch of a plan costs: buffers, rows its scans read (kept and dropped), subplan runs, spilled blocks, the
 * most times a table scan inside a correlated subplan ran (`rowScans`: once a row would be the page's rows), and the
 * most times each table's scans ran (`tableLoops`).
 */
type Cost = {
	readonly buffers: number;
	readonly scanned: number;
	/**
	 * Rows the statement's decision of which way to read (`$narrow`) and the sets its hops hold (`$h…`) read: no further
	 * than their bounds, √(take × N) for a page's own hop.
	 */
	readonly decided: number;
	readonly subplanLoops: number;
	readonly subplans: number;
	readonly temp: number;
	readonly rows: number;
	readonly hashedWhole: readonly string[];
	readonly rowScans: number;
	readonly tableLoops: ReadonlyMap<string, number>;
};
const costOf = (root: Node, sizes: ReadonlyMap<string, number>): Cost => {
	const all = nodes(root);
	const texts = all
		.flatMap((n) => [
			n.Filter,
			n['Join Filter'],
			n['Index Cond'],
			n['Recheck Cond'],
			n['Hash Cond'],
			...(n.Output ?? [])
		])
		.filter((x) => x !== undefined)
		.join('\n');
	const hashed = new Set(
		[...texts.matchAll(/hashed SubPlan (\w+)/g)].map((m) => `SubPlan ${m[1]}`)
	);
	// a hashed subplan builds its table once; one that reads every row of a table to answer a page is the shape to avoid
	const hashedWhole = all
		.filter((n) => hashed.has(n['Subplan Name'] ?? ''))
		.flatMap((n) =>
			nodes(n).flatMap((x) => {
				const relation = x['Relation Name'];
				const size = relation === undefined ? undefined : sizes.get(relation);
				return relation !== undefined &&
					size !== undefined &&
					size >= 1000 &&
					x['Node Type'] === 'Seq Scan' &&
					(x['Actual Rows'] ?? 0) + (x['Rows Removed by Filter'] ?? 0) >= size
					? [relation]
					: [];
			})
		);
	const correlated = all.filter(
		(n) => n['Parent Relationship'] === 'SubPlan' && !hashed.has(n['Subplan Name'] ?? '')
	);
	const deciding = new Set(
		all
			.filter(
				(n) =>
					n['Subplan Name'] === 'CTE $narrow' || n['Subplan Name']?.startsWith('CTE $h') === true
			)
			.flatMap(nodes)
	);
	const read = (from: readonly Node[]) =>
		from
			.filter((n) => n['Relation Name'] !== undefined)
			.reduce(
				(sum, n) => sum + ((n['Actual Rows'] ?? 0) + (n['Rows Removed by Filter'] ?? 0)) * loops(n),
				0
			);
	const tableLoops = new Map<string, number>();
	for (const n of all) {
		const relation = n['Relation Name'];
		if (relation !== undefined)
			tableLoops.set(relation, Math.max(tableLoops.get(relation) ?? 0, loops(n)));
	}
	return {
		rowScans: Math.max(
			0,
			...correlated.flatMap((n) =>
				nodes(n)
					.filter((x) => x['Relation Name'] !== undefined)
					.map(loops)
			)
		),
		tableLoops,
		buffers: (root['Shared Hit Blocks'] ?? 0) + (root['Shared Read Blocks'] ?? 0),
		scanned: read(all.filter((n) => !deciding.has(n))),
		decided: read([...deciding]),
		subplanLoops: correlated.reduce((sum, n) => sum + loops(n), 0),
		subplans: correlated.length,
		temp: all.reduce((sum, n) => sum + (n['Temp Written Blocks'] ?? 0), 0),
		rows: root['Actual Rows'] ?? 0,
		hashedWhole
	};
};
/** A statement of part of another's text: the parameters it names, renumbered from `$1`. */
const statementOf = (text: string, params: readonly Json[]): Sql => {
	const used = [...new Set([...text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))].sort(
		(x, y) => x - y
	);
	const at = new Map(used.map((n, i) => [n, i + 1]));
	return {
		text: text.replace(/\$(\d+)/g, (_, n: string) => `$${at.get(Number(n))}`),
		params: used.map((n) => params[n - 1] ?? null)
	};
};
const TOTAL = ` UNION ALL SELECT '{"$total": ' || `;
/** Where a page's rows begin: its byte budget's select. */
const PAGE = 'SELECT CASE WHEN w."$b"';
/**
 * A first page's statement is its page and its count (`UNION ALL`), each EXPLAINed as a statement of its own; a later
 * page's is its page alone.
 */
const parts = (s: Sql): { readonly page: Sql; readonly count?: Sql } => {
	const at = s.text.lastIndexOf(TOTAL);
	// a statement's own `WITH` (its decision of which way to read) serves both
	const own = s.text.startsWith('WITH ') ? s.text.slice(0, s.text.indexOf(PAGE)) : '';
	return at < 0
		? { page: s }
		: {
				page: statementOf(s.text.slice(0, at), s.params),
				count: statementOf(
					`${own}SELECT '{"$total": ' || ${s.text.slice(at + TOTAL.length)}`,
					s.params
				)
			};
};
/** A parameter as a literal, for `EXECUTE` of a statement prepared with its text. */
const literal = (value: Json): string =>
	value === null
		? 'NULL'
		: `'${(typeof value === 'string' ? value : JSON.stringify(value)).replaceAll("'", "''")}'`;
const Calls = Schema.Struct({ calls: Schema.Number });
/** A seeded deal's id, as the seed makes it (`md5('deal' || i || '.' || k)::uuid`). */
const dealId = (i: number, k: number) => {
	const h = createHash('md5').update(`deal${i}.${k}`).digest('hex');
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

it.live(
	'reads stay shaped as the workspace grows: pages by key or relationship, counts, later pages, generic plans',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const db = Context.get(yield* Layer.build(TestDb.layer(manifest)), TenantDb);
				const reads: Sql[] = [];
				const recorded = TenantDb.typed({
					read: (statements) => {
						reads.push(...statements);
						return db.read(statements);
					},
					write: db.write,
					transaction: db.transaction
				});
				const t = Context.get(
					yield* Layer.build(
						TestWorkspace.layer({ manifest, db: Layer.succeed(TenantDb, recorded) })
					),
					TestWorkspace
				);
				const rep = t.member(['rep']);
				const admin = yield* t.as(t.admin),
					member = yield* t.as(rep);
				const sizes = new Map<string, number>();
				/** Accounts `from`..`to`, two deals each, a note on the first; the first OWNED accounts are the rep's. Synthetic rows,
				 * consistent by construction: written without the row rules and audit a write runs. */
				const seed = (from: number, to: number) =>
					Effect.gen(function* () {
						yield* t.db.transaction({
							statements: [
								{ text: 'SET LOCAL session_replication_role = replica', params: [] },
								{
									text: `INSERT INTO account (id, name, region, owner) SELECT md5('account' || i)::uuid, 'Account ' || i || CASE WHEN i % 100 = 0 THEN ' alpha' ELSE '' END, 'r' || (i % 10), CASE WHEN i <= ${OWNED} THEN $3 END FROM generate_series($1::int, $2::int) i`,
									params: [from, to, rep.id]
								},
								{
									text: `INSERT INTO deal (id, account, title, stage, amount) SELECT md5('deal' || i || '.' || k)::uuid, md5('account' || i)::uuid, 'Deal ' || i || '.' || k, CASE WHEN k = 1 THEN 'won' ELSE 'open' END, (i * 7 + k) % 1000 FROM generate_series($1::int, $2::int) i, generate_series(1, 2) k`,
									params: [from, to]
								},
								{
									text: `INSERT INTO note (id, deal, body) SELECT md5('note' || i)::uuid, md5('deal' || i || '.1')::uuid, 'Note ' || i FROM generate_series($1::int, $2::int) i`,
									params: [from, to]
								}
							]
						});
						yield* t.db.write({ text: KEEP_LABELS, params: [] });
						yield* t.db.write({ text: 'ANALYZE account, deal, note', params: [] });
						for (const [model, n] of [
							['account', to],
							['deal', to * 2],
							['note', to]
						] as const)
							sizes.set(model, n);
					});
				/** The statement a read sends, as the engine compiled it. */
				const sentBy = (read: Effect.Effect<unknown, unknown>) =>
					Effect.gen(function* () {
						reads.length = 0;
						const answer = yield* read;
						const sent = reads.filter((s) => /"(account|deal|note)"/.test(s.text));
						expect(sent).toHaveLength(1);
						const [statement] = sent;
						if (statement === undefined) throw new Error('no statement');
						return { statement, answer };
					});
				const explain = (s: Sql) =>
					Effect.map(
						t.db.value(Explained, {
							text: `EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) ${s.text}`,
							params: s.params
						}),
						([x]) => {
							if (x === undefined) throw new Error('no plan');
							return x.Plan;
						}
					);
				/** Its plan forced generic (as after five runs of a prepared statement), with the search functions it calls. */
				const generic = (s: Sql) =>
					Effect.gen(function* () {
						const [, , , before, plan, after] = yield* t.db.read([
							{ text: "SET track_functions = 'all'", params: [] },
							{ text: 'SET plan_cache_mode = force_generic_plan', params: [] },
							{ text: `PREPARE fus_read_shape AS ${s.text}`, params: [] },
							{
								text: "SELECT coalesce(sum(calls), 0)::int AS calls FROM pg_stat_xact_user_functions WHERE funcname LIKE 'fus_search%'",
								params: []
							},
							{
								text: `EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) EXECUTE fus_read_shape(${s.params.map(literal).join(', ')})`,
								params: []
							},
							{
								text: "SELECT coalesce(sum(calls), 0)::int AS calls FROM pg_stat_xact_user_functions WHERE funcname LIKE 'fus_search%'",
								params: []
							},
							{ text: 'DEALLOCATE fus_read_shape', params: [] },
							{ text: 'RESET plan_cache_mode', params: [] },
							{ text: 'RESET track_functions', params: [] }
						]);
						const [x] = yield* Schema.decodeUnknownEffect(Explained)(plan?.rows[0]?.['QUERY PLAN']);
						const calls = (rows: typeof before) =>
							Schema.decodeUnknownSync(Calls)(rows?.rows[0]).calls;
						if (x === undefined) throw new Error('no generic plan');
						return { plan: x.Plan, calls: calls(after) - calls(before) };
					});
				const custom = (s: Sql) =>
					Effect.gen(function* () {
						const [, before, plan, after] = yield* t.db.read([
							{ text: "SET track_functions = 'all'", params: [] },
							{
								text: "SELECT coalesce(sum(calls), 0)::int AS calls FROM pg_stat_xact_user_functions WHERE funcname LIKE 'fus_search%'",
								params: []
							},
							{
								text: `EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) ${s.text}`,
								params: s.params
							},
							{
								text: "SELECT coalesce(sum(calls), 0)::int AS calls FROM pg_stat_xact_user_functions WHERE funcname LIKE 'fus_search%'",
								params: []
							},
							{ text: 'RESET track_functions', params: [] }
						]);
						const [x] = yield* Schema.decodeUnknownEffect(Explained)(plan?.rows[0]?.['QUERY PLAN']);
						const calls = (rows: typeof before) =>
							Schema.decodeUnknownSync(Calls)(rows?.rows[0]).calls;
						if (x === undefined) throw new Error('no custom plan');
						return { plan: x.Plan, calls: calls(after) - calls(before) };
					});
				const Page = Schema.Struct({
					rows: Schema.Array(Schema.Struct({ id: Schema.String })),
					next: Schema.NullOr(Schema.String),
					total: Schema.optionalKey(Schema.Number)
				});
				/** Every case's first page, its count and its second page at one size. */
				const pages = {
					// accounts with their deals and each deal's notes: a layer under a layer, each read once for the page
					'accounts with deals and their notes': (after?: string) =>
						admin.wire_query({
							account: {
								limit: LIMIT,
								deals: { notes: {} },
								...(after === undefined ? {} : { after })
							}
						}),
					// a rep's deals, by key and by their relationship, with both layers: the `is` hop scopes them
					'rep deals by key': (after?: string) =>
						member.wire_query({
							deal: {
								limit: LIMIT,
								account: {},
								notes: {},
								...(after === undefined ? {} : { after })
							}
						}),
					'rep deals by relationship': (after?: string) =>
						member.wire_query({
							deal: {
								limit: LIMIT,
								order_by: { account: 'asc' },
								account: {},
								notes: {},
								...(after === undefined ? {} : { after })
							}
						}),
					// every deal, by key and by relationship, with the label that reads its account
					'all deals by key': (after?: string) =>
						admin.wire_query({
							deal: { limit: LIMIT, notes: {}, ...(after === undefined ? {} : { after }) }
						}),
					'all deals by relationship': (after?: string) =>
						admin.wire_query({
							deal: {
								limit: LIMIT,
								order_by: { account: 'asc' },
								...(after === undefined ? {} : { after })
							}
						}),
					// a chain of two hops on a root, and in a layer's scope: each resolved once, from the rep's own accounts
					'rep notes through two hops': (after?: string) =>
						member.wire_query({
							note: { limit: LIMIT, ...(after === undefined ? {} : { after }) }
						}),
					'accounts of a rep with deals and their notes': (after?: string) =>
						member.wire_query({
							account: {
								limit: LIMIT,
								deals: { notes: {} },
								...(after === undefined ? {} : { after })
							}
						}),
					'half the deals, through the hop': (after?: string) =>
						admin.wire_query({
							deal: {
								limit: LIMIT,
								where: { account: { is: { region: { in: ['r0', 'r1', 'r2', 'r3', 'r4'] } } } },
								...(after === undefined ? {} : { after })
							}
						})
				} as const;
				type Measured = {
					readonly first: Cost;
					readonly count: Cost | undefined;
					readonly later: Cost | undefined;
				};
				const measure = Effect.gen(function* () {
					const out = new Map<string, Measured>();
					for (const [name, read] of Object.entries(pages)) {
						const { statement, answer } = yield* sentBy(read());
						const [root] = Object.values(
							Schema.decodeUnknownSync(Schema.Record(Schema.String, Page))(answer)
						);
						if (root === undefined) throw new Error(`${name}: no root`);
						expect.soft(root.total, `${name}: a first page counts`).toBeTypeOf('number');
						const split = parts(statement);
						const plan = {
							page: yield* explain(split.page),
							count: split.count === undefined ? undefined : yield* explain(split.count)
						};
						let later: Cost | undefined;
						if (root.next !== null) {
							const second = yield* sentBy(read(root.next));
							const [next] = Object.values(
								Schema.decodeUnknownSync(Schema.Record(Schema.String, Page))(second.answer)
							);
							expect.soft(next?.total, `${name}: a later page counts nothing`).toBeUndefined();
							const secondParts = parts(second.statement);
							expect
								.soft(secondParts.count, `${name}: a later page sends no count`)
								.toBeUndefined();
							later = costOf(yield* explain(secondParts.page), sizes);
						}
						out.set(name, {
							first: costOf(plan.page, sizes),
							count: plan.count === undefined ? undefined : costOf(plan.count, sizes),
							later
						});
					}
					return out;
				});
				const shapeOf = (name: string, size: number, m: Measured) => {
					for (const [part, cost] of [
						['page', m.first],
						['count', m.count],
						['later page', m.later]
					] as const) {
						if (cost === undefined) continue;
						const at = `${name} (${part}, ${size} accounts)`;
						expect.soft(cost.temp, `${at}: spills nothing`).toBe(0);
						expect
							.soft(cost.hashedWhole, `${at}: no hashed subplan reads a whole table`)
							.toEqual([]);
						// a subplan runs for the rows a page returns (its labels' text), never for the rows a read drops
						if (part !== 'count')
							expect
								.soft(cost.subplanLoops, `${at}: subplans run per page row`)
								.toBeLessThanOrEqual((LIMIT + 1) * Math.max(cost.subplans, 1));
						// a layer and a label read their rows for the whole page at once: no table is read once a row
						expect
							.soft(cost.rowScans, `${at}: no subplan reads a table once a row`)
							.toBeLessThanOrEqual(1);
						if (part !== 'count')
							for (const table of name.startsWith('accounts')
								? ['deal', 'note']
								: name.startsWith('rep notes')
									? []
									: ['note'])
								expect
									.soft(
										cost.tableLoops.get(table) ?? 0,
										`${at}: its layer '${table}' is read once, not once a row`
									)
									.toBeLessThanOrEqual(1);
						// a chain of hops is resolved once from its narrow end: no table it crosses is read once a row
						if (name.startsWith('rep') || name.includes('of a rep'))
							for (const table of ['account', 'deal'])
								expect
									.soft(
										cost.tableLoops.get(table) ?? 0,
										`${at}: the hop into '${table}' is resolved once, not tested a row at a time`
									)
									.toBeLessThanOrEqual(1);
					}
					if (m.later !== undefined) {
						// its own rows' layers sit on other pages: a few blocks either way, never a scan the first page did not make
						expect
							.soft(m.later.buffers, `${name}: a later page reads no more than the first`)
							.toBeLessThanOrEqual(m.first.buffers * 1.25 + 8);
						expect
							.soft(
								m.later.scanned + m.later.decided,
								`${name}: a later page reads no more rows than the first`
							)
							.toBeLessThanOrEqual((m.first.scanned + m.first.decided) * 1.25 + 8);
					}
				};
				/** How many search documents a statement builds as it runs. */
				const documents = (s: Sql) =>
					Effect.gen(function* () {
						const count = {
							text: "SELECT coalesce(sum(calls), 0)::int AS calls FROM pg_stat_xact_user_functions WHERE funcname = 'fus_search_document'",
							params: []
						};
						const [, before, , after] = yield* t.db.read([
							{ text: "SET track_functions = 'all'", params: [] },
							count,
							s,
							count,
							{ text: 'RESET track_functions', params: [] }
						]);
						const calls = (rows: typeof before) =>
							Schema.decodeUnknownSync(Calls)(rows?.rows[0]).calls;
						return calls(after) - calls(before);
					});
				yield* seed(1, 1_000);
				const small = yield* measure;
				yield* seed(1_001, 10_000);
				const large = yield* measure;
				for (const [name, m] of small) shapeOf(name, 1_000, m);
				for (const [name, m] of large) shapeOf(name, 10_000, m);
				// a page ordered by the key or a relationship reads what it returns, whatever the workspace holds: a set of a
				// page's keys spreads over more index pages as the index grows, never more than one a key
				for (const [name, m] of large) {
					const before = small.get(name);
					if (before === undefined) throw new Error(name);
					expect
						.soft(m.first.buffers, `${name}: page buffers at 10× the rows`)
						.toBeLessThanOrEqual(before.first.buffers * 1.5 + 16 + 4 * (LIMIT + 1));
					// which way a gated page reads is decided by counting the related side no further than √(take × N)
					expect
						.soft(m.first.decided, `${name}: its decision reads no further than its bound`)
						.toBeLessThanOrEqual(2 * Math.ceil(Math.sqrt((LIMIT + 1) * 20_000)) + 16);
					expect
						.soft(m.first.scanned, `${name}: page rows read at 10× the rows`)
						.toBeLessThanOrEqual(before.first.scanned * 1.5 + 16);
				}

				// a search's term is folded once per statement, in a custom plan and in the generic plan a prepared statement
				// switches to: never once per row it tests
				const search = yield* sentBy(
					admin.wire_query({ account: { limit: LIMIT, search: 'alpha' } })
				);
				const aggregate = yield* sentBy(
					member.wire_query({ deal: { aggregate: { by: ['account.region'], sum: ['amount'] } } })
				);
				const ranged = yield* sentBy(
					admin.wire_query({
						deal: {
							limit: LIMIT,
							where: {
								id: {
									in: [...Array(40)].map(
										(_, i) => `00000000-0000-7000-8000-${String(i).padStart(12, '0')}`
									)
								},
								stage: { eq: 'open' }
							}
						}
					})
				);
				// a search across a label that follows a relation finds its rows through the document the database keeps:
				// the administrator's and the rep's (whose label crosses to every account it reads) build none
				const across = yield* sentBy(
					admin.wire_query({ deal: { limit: LIMIT, search: 'account 77' } })
				);
				const repAcross = yield* sentBy(
					member.wire_query({ deal: { limit: LIMIT, search: 'alpha' } })
				);
				expect
					.soft(
						yield* documents(across.statement),
						'a search across a related label builds no document'
					)
					.toBe(0);
				expect
					.soft(
						yield* documents(repAcross.statement),
						'a rep search across a related label builds no document'
					)
					.toBe(0);
				// a reader who sees only some of the accounts builds its own document for the rows the stored one finds alone
				const viewerAcross = yield* sentBy(
					(yield* t.as(t.member(['viewer']))).wire_query({
						deal: { limit: LIMIT, search: 'alpha' }
					})
				);
				const candidates = yield* t.db.value(Schema.Number, {
					text: "SELECT count(*)::int FROM deal WHERE fus_search @@ fus_search_query('alpha', false)",
					params: []
				});
				expect
					.soft(
						yield* documents(viewerAcross.statement),
						'a partial reader builds documents for the rows the index finds'
					)
					.toBeLessThanOrEqual(2 * candidates + 4);
				for (const [name, s] of [
					['search', search.statement],
					['search across a related label', across.statement],
					['aggregate by a related field', aggregate.statement],
					['ids in a list', ranged.statement]
				] as const) {
					const c = yield* custom(s),
						g = yield* generic(s);
					const [cc, gc] = [costOf(c.plan, sizes), costOf(g.plan, sizes)];
					expect
						.soft(gc.buffers, `${name}: generic plan buffers`)
						.toBeLessThanOrEqual(cc.buffers * 2 + 16);
					expect
						.soft(gc.scanned, `${name}: generic plan rows read`)
						.toBeLessThanOrEqual(cc.scanned * 2 + 16);
					expect
						.soft(g.calls, `${name}: generic plan search calls`)
						.toBeLessThanOrEqual(c.calls * 2 + 4);
					expect.soft(gc.temp, `${name}: generic plan spills nothing`).toBe(0);
				}
				// every page's own statement, generic against custom
				for (const [name, read] of Object.entries(pages)) {
					const { statement } = yield* sentBy(read());
					const c = yield* custom(statement),
						g = yield* generic(statement);
					const [cc, gc] = [costOf(c.plan, sizes), costOf(g.plan, sizes)];
					expect
						.soft(gc.buffers, `${name}: generic plan buffers`)
						.toBeLessThanOrEqual(cc.buffers * 2 + 16);
					expect
						.soft(gc.scanned, `${name}: generic plan rows read`)
						.toBeLessThanOrEqual(cc.scanned * 2 + 16);
				}
				// an aggregate reads a related field by joining it once: no subplan per row
				const agg = costOf((yield* custom(aggregate.statement)).plan, sizes);
				expect.soft(agg.subplanLoops, 'aggregate by a related field: no subplan per row').toBe(0);
				expect.soft(agg.hashedWhole).toEqual([]);

				// a search over the stored document builds none as it reads: the index finds its rows
				expect
					.soft(yield* documents(search.statement), 'a search over a stored document builds none')
					.toBe(0);

				// a list of ids is one statement that finds its rows as one set, its layer read once for them all
				const ids = Array.from({ length: 200 }, (_, i) => dealId(i * 37 + 1, 1));
				const listed = yield* sentBy(
					admin.wire_query({ deal: { limit: 200, where: { id: { in: ids } }, notes: {} } })
				);
				const listedCost = costOf(yield* explain(parts(listed.statement).page), sizes);
				expect
					.soft(listedCost.tableLoops.get('deal'), 'a list of ids: its rows found as one set')
					.toBeLessThanOrEqual(1);
				expect
					.soft(listedCost.tableLoops.get('note'), 'a list of ids: its layer read once')
					.toBeLessThanOrEqual(1);
				expect.soft(listedCost.rowScans, 'a list of ids: no lookup an id').toBeLessThanOrEqual(1);
				expect.soft(listedCost.temp, 'a list of ids: spills nothing').toBe(0);

				// gets of one shape in one batch are one statement that finds their rows as one set: never one an id
				const engine = read_engine({ db: recorded, manifest });
				const gets = yield* Effect.forEach(ids, (id) => lower_read(manifest, 'get', ['deal', id]));
				reads.length = 0;
				const got = yield* engine.run(
					gets,
					{ as: 'workspace' },
					{ now: t.clock.now(), today: t.clock.now().slice(0, 10), tz: 'UTC' }
				);
				expect(
					got.map((row) =>
						row !== null && typeof row === 'object' && 'id' in row ? row['id'] : null
					)
				).toEqual(ids);
				const batched = reads.filter((statement) => /"deal"/.test(statement.text));
				expect(batched, 'a batch of gets: one statement').toHaveLength(1);
				const [batch] = batched;
				if (batch === undefined) throw new Error('no batch');
				const batchCost = costOf(yield* explain(batch), sizes);
				expect
					.soft(batchCost.tableLoops.get('deal'), 'a batch of gets: its rows found as one set')
					.toBeLessThanOrEqual(1);
				expect.soft(batchCost.rowScans, 'a batch of gets: no lookup an id').toBeLessThanOrEqual(1);
				expect.soft(batchCost.temp, 'a batch of gets: spills nothing').toBe(0);
			})
		),
	120_000
);
