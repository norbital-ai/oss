// The read shapes answer what the reads always answered: each shape the compiler now writes (the gated `is`, a chain of
// hops resolved from its narrow end on a root and in a layer's scope, a quantifier tested against its set, a label read
// with its related record's presence, an aggregate joining its related field, a computed sort key read once, a later
// page's leading bound, the count on the first page only, a list of ids cast once, a search's term folded once, a search
// across a label that follows a relation found through the text the database keeps for it) against the answer worked out
// from the stored rows, on one synthetic workspace, for an administrator and for readers a policy narrows through an
// `is` and through a layer's scope.
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema } from 'effect';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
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
		}
	},
	relationships: {
		'account.owner': { to: 'sys_user', optional: true },
		'deal.account': { to: 'account', inverse: 'deals' }
	},
	exposures: {
		account: {
			queries: {
				default: { account: { fields: 'all' } },
				ledger: { account: { fields: 'all' }, 'account.deals': { fields: 'all' } }
			},
			update: { columns: { account: ['name'] } }
		},
		deal: {
			queries: {
				default: { deal: { fields: 'all' }, 'deal.account': { fields: 'all' } },
				brief: { deal: { fields: ['title'] } },
				chain: { deal: { fields: ['title'] } },
				deep: {
					deal: { fields: 'all' },
					'deal.account': { fields: 'all' },
					'deal.account.deals': { fields: 'all' }
				}
			},
			create: { columns: { deal: ['account', 'title', 'stage', 'amount'] } }
		}
	},
	policies: {
		rep: {
			audience: 'member',
			description: 'The deals of the accounts a rep owns',
			grants: {
				account: {
					queries: {
						default: { scopes: { account: { owner: { eq: { var: 'actor.id' } } } } },
						// every account of a region, and only the deals of its own accounts: a layer's scope crossing two hops
						ledger: {
							scopes: {
								account: { region: { eq: 'r1' } },
								'account.deals': {
									account: { is: { owner: { is: { id: { eq: { var: 'actor.id' } } } } } }
								}
							}
						}
					}
				},
				deal: {
					queries: {
						default: {
							scopes: { deal: { account: { is: { owner: { eq: { var: 'actor.id' } } } } } }
						},
						// a policy's `is` crosses a relationship whatever layers the query declares
						brief: {
							scopes: { deal: { account: { is: { owner: { eq: { var: 'actor.id' } } } } } }
						},
						// …and a chain of two
						chain: {
							scopes: {
								deal: { account: { is: { owner: { is: { id: { eq: { var: 'actor.id' } } } } } } }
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
/** A write over this suite's ad hoc models, which the type registry does not name. */
const untyped = (acts: { readonly [callable: string]: Json }) => acts;
const ACCOUNTS = 400,
	OWNED = 12;

const Deal = Schema.Struct({
	id: Schema.String,
	$label: Schema.optionalKey(Schema.NullOr(Schema.String))
});
const Page = Schema.Struct({
	rows: Schema.Array(Deal),
	next: Schema.NullOr(Schema.String),
	total: Schema.optionalKey(Schema.Number)
});
const Stored = Schema.Struct({
	id: Schema.String,
	title: Schema.String,
	stage: Schema.String,
	amount: Schema.String,
	account: Schema.String,
	name: Schema.String,
	region: Schema.String,
	owner: Schema.NullOr(Schema.String)
});
const Bucket = Schema.Struct({
	key: Schema.Struct({ 'account.region': Schema.NullOr(Schema.String) }),
	count: Schema.Number,
	sum: Schema.Struct({ amount: Schema.NullOr(Schema.String) })
});

it.live('each read shape answers as the stored rows say', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const t = Context.get(yield* Layer.build(TestWorkspace.layer({ manifest })), TestWorkspace);
			const rep = t.member(['rep']);
			const admin = yield* t.as(t.admin),
				member = yield* t.as(rep),
				viewer = yield* t.as(t.member(['viewer']));
			yield* t.db.transaction({
				statements: [
					{ text: 'SET LOCAL session_replication_role = replica', params: [] },
					{
						text: `INSERT INTO account (id, name, region, owner) SELECT md5('account' || i)::uuid, 'Account ' || i || CASE WHEN i % 40 = 0 THEN ' alpha' ELSE '' END, 'r' || (i % 4), CASE WHEN i <= ${OWNED} THEN $2 END FROM generate_series(1, $1::int) i`,
						params: [ACCOUNTS, rep.id]
					},
					{
						text: `INSERT INTO deal (id, account, title, stage, amount) SELECT md5('deal' || i || '.' || k)::uuid, md5('account' || i)::uuid, 'Deal ' || i || '.' || k, CASE WHEN k = 1 THEN 'won' ELSE 'open' END, (((i * 7 + k) % 1000) || '.50')::numeric FROM generate_series(1, $1::int) i, generate_series(1, 2) k`,
						params: [ACCOUNTS]
					}
				]
			});
			// what a write keeps of the label across the account, given to the rows the seed wrote as a replica
			yield* t.db.write({
				text: `DO $$ BEGIN PERFORM set_config('store.write', '{"mode": "maintain"}', true); UPDATE deal SET account = account; END $$`,
				params: []
			});
			yield* t.db.write({ text: 'ANALYZE account, deal', params: [] });
			const stored = yield* t.db.rows(Stored, {
				text: `SELECT d.id::text, d.title, d.stage, d.amount::text, d.account::text, a.name, a.region, a.owner::text FROM deal d JOIN account a ON a.id = d.account ORDER BY d.id`,
				params: []
			});
			/** Every page of a read, by its cursor: the rows in order, the first page's total, and whether a later one counted. */
			const paged = (read: (after?: string) => Effect.Effect<unknown, unknown>) =>
				Effect.gen(function* () {
					const rows: (typeof Deal.Type)[] = [];
					let after: string | undefined,
						total: number | undefined,
						laterCounted = false;
					for (;;) {
						const [page] = Object.values(
							Schema.decodeUnknownSync(Schema.Record(Schema.String, Page))(yield* read(after))
						);
						if (page === undefined) throw new Error('no page');
						if (after === undefined) total = page.total;
						else if (page.total !== undefined) laterCounted = true;
						rows.push(...page.rows);
						if (page.next === null) return { rows, total, laterCounted };
						after = page.next;
					}
				});
			const ids = (rows: readonly { readonly id: string }[]) => rows.map((row) => row.id);
			const mine = stored.filter((row) => row.owner === rep.id);

			// the gated `is`: a rep's few accounts read from their side, every page, the count on the first
			const repByKey = yield* paged((after) =>
				member.wire_query({ deal: { limit: 7, ...(after === undefined ? {} : { after }) } })
			);
			expect(ids(repByKey.rows)).toEqual(ids(mine));
			expect(repByKey.total).toBe(mine.length);
			expect(repByKey.laterCounted).toBe(false);
			const brief = yield* paged((after) =>
				member.wire_query({
					deal: { query: 'brief', limit: 7, ...(after === undefined ? {} : { after }) }
				})
			);
			expect(ids(brief.rows)).toEqual(ids(mine));
			// …and a wide `is` (half the accounts) walked in its order
			const half = stored.filter((row) => ['r0', 'r1'].includes(row.region));
			const halfByKey = yield* paged((after) =>
				admin.wire_query({
					deal: {
						limit: 50,
						where: { account: { is: { region: { in: ['r0', 'r1'] } } } },
						...(after === undefined ? {} : { after })
					}
				})
			);
			expect(ids(halfByKey.rows)).toEqual(ids(half));
			expect(halfByKey.total).toBe(half.length);

			// a later page by a relationship starts at its cursor's account and keeps the order: account, then id
			const byAccount = [...stored].sort((x, y) =>
				x.account < y.account ? -1 : x.account > y.account ? 1 : x.id < y.id ? -1 : 1
			);
			const relationship = yield* paged((after) =>
				admin.wire_query({
					deal: {
						limit: 33,
						order_by: { account: 'desc' },
						...(after === undefined ? {} : { after })
					}
				})
			);
			expect(ids(relationship.rows)).toEqual(
				ids(
					[...byAccount].sort((x, y) =>
						x.account > y.account ? -1 : x.account < y.account ? 1 : x.id < y.id ? -1 : 1
					)
				)
			);
			const repRelationship = yield* paged((after) =>
				member.wire_query({
					deal: {
						limit: 5,
						order_by: { account: 'asc' },
						...(after === undefined ? {} : { after })
					}
				})
			);
			expect(ids(repRelationship.rows)).toEqual(
				ids(byAccount.filter((row) => row.owner === rep.id))
			);

			// a label across a relationship: the related record's name where the reader sees it, else no label (its id)
			const labels = (yield* paged((after) =>
				viewer.wire_query({ deal: { limit: 100, ...(after === undefined ? {} : { after }) } })
			)).rows;
			expect(labels.map((row) => row.$label)).toEqual(
				stored.map((row) => (row.region === 'r1' ? `${row.name} · ${row.title}` : row.id))
			);
			expect(
				(yield* paged((after) =>
					admin.wire_query({ deal: { limit: 100, ...(after === undefined ? {} : { after }) } })
				)).rows.map((row) => row.$label)
			).toEqual(stored.map((row) => `${row.name} · ${row.title}`));

			// an aggregate by a related field, its relationship joined once: the stored rows' sums, under each reader's scope
			const sums = (rows: readonly (typeof Stored.Type)[]) =>
				[...Map.groupBy(rows, (row) => row.region)]
					.sort(([x], [y]) => (x < y ? -1 : 1))
					.map(([region, of]) => ({
						key: { 'account.region': region },
						count: of.length,
						sum: {
							amount:
								of.reduce((total, row) => total + Math.round(Number(row.amount) * 100), 0) / 100
						}
					}));
			for (const [caller, rows] of [
				[admin, stored],
				[member, mine]
			] as const) {
				const { deal } = Schema.decodeUnknownSync(
					Schema.Struct({ deal: Schema.Struct({ rows: Schema.Array(Bucket) }) })
				)(
					yield* caller.wire_query({
						deal: { aggregate: { by: ['account.region'], sum: ['amount'] } }
					})
				);
				expect(
					deal.rows.map((row) => ({ ...row, sum: { amount: Number(row.sum.amount) } }))
				).toEqual(sums(rows));
			}

			// a list of ids, cast once: the rows it names, in order
			const named = stored.filter((_, i) => i % 9 === 0).slice(0, 30);
			const listed = yield* paged((after) =>
				admin.wire_query({
					deal: {
						limit: 8,
						where: { id: { in: ids(named) } },
						...(after === undefined ? {} : { after })
					}
				})
			);
			expect(ids(listed.rows)).toEqual(ids(named));
			expect(listed.total).toBe(named.length);

			// a search: its term folded once and its rank computed once per row; every page in rank order, as one page has it
			const Found = Schema.Struct({
				account: Schema.Struct({
					rows: Schema.Array(Schema.Struct({ id: Schema.String })),
					next: Schema.NullOr(Schema.String)
				})
			});
			const whole = Schema.decodeUnknownSync(Found)(
				yield* admin.wire_query({ account: { search: 'alpha', limit: 1000 } })
			).account.rows;
			expect(whole).toHaveLength(ACCOUNTS / 40);
			const found: string[] = [];
			let after: string | undefined;
			do {
				const page: typeof Found.Type = Schema.decodeUnknownSync(Found)(
					yield* admin.wire_query({
						account: { search: 'alpha', limit: 3, ...(after === undefined ? {} : { after }) }
					})
				);
				found.push(...ids(page.account.rows));
				after = page.account.next ?? undefined;
			} while (after !== undefined);
			expect(found).toEqual(ids(whole));
			const repFound = Schema.decodeUnknownSync(Found)(
				yield* member.wire_query({ account: { search: 'account', limit: 1000 } })
			).account.rows;
			expect(new Set(ids(repFound))).toEqual(
				new Set(stored.filter((row) => row.owner === rep.id).map((row) => row.account))
			);

			// a chain of two hops on a root: the rep's deals, every page
			const chained = yield* paged((after) =>
				member.wire_query({
					deal: { query: 'chain', limit: 7, ...(after === undefined ? {} : { after }) }
				})
			);
			expect(ids(chained.rows)).toEqual(ids(mine));
			expect(chained.total).toBe(mine.length);
			// …and in a layer's scope: every account of the region, its deals only where the rep owns it
			const Ledger = Schema.Struct({
				account: Schema.Struct({
					rows: Schema.Array(
						Schema.Struct({
							id: Schema.String,
							deals: Schema.Array(Schema.Struct({ id: Schema.String }))
						})
					)
				})
			});
			const ledger = Schema.decodeUnknownSync(Ledger)(
				yield* member.wire_query({
					account: { query: 'ledger', limit: 1000, deals: { fields: ['title'], limit: 10 } }
				})
			).account.rows;
			const regional = [
				...new Set(stored.filter((row) => row.region === 'r1').map((row) => row.account))
			].sort();
			expect(ledger.map((row) => row.id)).toEqual(regional);
			expect(ledger.map((row) => ids(row.deals))).toEqual(
				regional.map((account) =>
					ids(stored.filter((row) => row.account === account && row.owner === rep.id))
				)
			);

			// quantifiers across a relation and a chain ending in one: the stored rows' answers
			const Accounts = Schema.Struct({
				account: Schema.Struct({ rows: Schema.Array(Schema.Struct({ id: Schema.String })) })
			});
			const accounts = (where: object) =>
				Effect.map(
					admin.wire_query({ account: { query: 'ledger', where, limit: 1000 } }),
					(answer) => ids(Schema.decodeUnknownSync(Accounts)(answer).account.rows)
				);
			const dealsOf = Map.groupBy(stored, (row) => row.account);
			const accountsWhere = (keep: (deals: readonly (typeof Stored.Type)[]) => boolean) =>
				[...dealsOf]
					.filter(([, deals]) => keep(deals))
					.map(([account]) => account)
					.sort();
			expect(
				yield* accounts({ deals: { some: { stage: { eq: 'won' }, amount: { gte: 900 } } } })
			).toEqual(
				accountsWhere((deals) =>
					deals.some((row) => row.stage === 'won' && Number(row.amount) >= 900)
				)
			);
			expect(yield* accounts({ deals: { none: { amount: { gte: 900 } } } })).toEqual(
				accountsWhere((deals) => !deals.some((row) => Number(row.amount) >= 900))
			);
			expect(yield* accounts({ deals: { every: { amount: { gte: 500 } } } })).toEqual(
				accountsWhere((deals) => deals.every((row) => Number(row.amount) >= 500))
			);
			const deepest = yield* paged((after) =>
				admin.wire_query({
					deal: {
						query: 'deep',
						limit: 50,
						where: { account: { is: { deals: { some: { amount: { gte: 990 } } } } } },
						...(after === undefined ? {} : { after })
					}
				})
			);
			const rich = new Set(
				accountsWhere((deals) => deals.some((row) => Number(row.amount) >= 990))
			);
			expect(ids(deepest.rows)).toEqual(ids(stored.filter((row) => rich.has(row.account))));

			// a search across a label that follows a relation: the rows whose label the reader reads matches the term, every
			// page in the order one page has it; a reader who sees only some accounts matches only the labels it reads
			const Deals = Schema.Struct({
				deal: Schema.Struct({ rows: Schema.Array(Deal), next: Schema.NullOr(Schema.String) })
			});
			const matching = (term: string, visible: string) =>
				t.db.rows(Schema.Struct({ id: Schema.String }), {
					text: `SELECT d.id::text FROM deal d JOIN account a ON a.id = d.account WHERE fus_search_document(coalesce(CASE WHEN ${visible} THEN a.name || ' · ' || d.title END, '')) @@ fus_search_query($1, false) ORDER BY d.id`,
					params: [term]
				});
			for (const [caller, visible] of [
				[admin, 'true'],
				[viewer, "a.region = 'r1'"]
			] as const)
				for (const term of ['alpha', 'Account 41']) {
					const whole = Schema.decodeUnknownSync(Deals)(
						yield* caller.wire_query({ deal: { search: term, limit: 1000 } })
					).deal.rows;
					expect(ids(whole).toSorted()).toEqual(ids(yield* matching(term, visible)));
					const pages = yield* paged((after) =>
						caller.wire_query({
							deal: { search: term, limit: 9, ...(after === undefined ? {} : { after }) }
						})
					);
					expect(ids(pages.rows)).toEqual(ids(whole));
				}

			// the label is kept as the account it follows changes, and a new deal is given it: no deal is written for it
			const [renamed] = stored;
			if (renamed === undefined) throw new Error('no deal');
			const Revision = Schema.Struct({ id: Schema.String, revision: Schema.Number });
			const revisions = t.db.rows(Revision, {
				text: 'SELECT id::text, revision FROM deal WHERE account = $1::uuid ORDER BY id',
				params: [renamed.account]
			});
			const before = yield* revisions;
			const [account] = yield* t.db.rows(Revision, {
				text: 'SELECT id::text, revision FROM account WHERE id = $1::uuid',
				params: [renamed.account]
			});
			if (account === undefined) throw new Error('no account');
			yield* admin.wire_act(
				untyped({ 'account.update': [{ target: { ...account }, set: { name: 'Zebra Quokka' } }] })
			);
			const quokka = () =>
				Effect.map(admin.wire_query({ deal: { search: 'quokka', limit: 100 } }), (answer) =>
					ids(Schema.decodeUnknownSync(Deals)(answer).deal.rows).toSorted()
				);
			expect(yield* quokka()).toEqual(before.map((row) => row.id));
			expect(yield* revisions).toEqual(before);
			yield* admin.wire_act(
				untyped({
					'deal.create': [
						{ account: renamed.account, title: 'Late', stage: 'open', amount: '1.00' }
					]
				})
			);
			expect(yield* quokka()).toHaveLength(before.length + 1);
			// the upkeep writes only the kept search text: one that changes anything else is refused
			const changed = yield* Effect.flip(
				t.db.write({
					text: `DO $$ BEGIN PERFORM set_config('store.write', '{"mode": "maintain"}', true); UPDATE deal SET title = 'Silently' WHERE account = '${renamed.account}'; END $$`,
					params: []
				})
			);
			expect(changed.message).toContain('writes only its kept search columns');
		})
	)
);
