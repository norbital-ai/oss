import { required, textOf } from './view-fixture.ts';
import { element } from './elements.ts';
import {
	viewFixture,
	fixtureEffect,
	jsonRecord,
	type ReadOptions,
	type ViewScript,
	browser
} from './view-fixture.ts';
import { Effect, Schema } from 'effect';
import { reactive } from './kit-state.svelte.js';
// The view popover: typed rows that lower to a decodable `Where`, strict URL state, one combined
// filter-and-sort popover on Table and Board.
import './dom.ts';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import type { ViewFuselage, Json } from '../src/client/contract.ts';
import type { Row } from '../src/model/types.ts';
import type { Value } from '@norbital-ai/store/kind';
import type { KindsHost } from '../src/kinds/context.ts';
import { type Offer, type Resolved } from '../src/filter/catalog.ts';
import { type RawArg, type Node, type Op } from '../src/filter/node.ts';
import { type SortKey } from '../src/filter/order.ts';
import { nodeParts } from '../src/filter/text.ts';
import { operatorsFor, varError, variableOf, variablesFor } from '../src/filter/operators.ts';
import { resolve } from '../src/filter/catalog.ts';
import { taggedArg } from '../src/filter/node.ts';
import type { ViewHarnessProps } from './view-harness.svelte';
import { it, vi } from '@effect/vitest';
import { fromWhere, toWhere } from '../src/filter/where.ts';
import { matches, sortRows } from '../src/filter/local.ts';
import { nodeText, sortText } from '../src/filter/text.ts';
import { orderKeys, orderOf, orderText, parseOrder, sortable } from '../src/filter/order.ts';
import { likePattern } from '../src/kinds/kind.ts';
import { listRequest, MANY_SHOWN, unref } from '../src/relations/select.ts';
import { settle } from './settle.ts';
const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./view-harness.svelte');
const { default: Board } = await import('../src/board/Board.svelte');
const { default: Table } = await import('../src/table/Table.svelte');
// The filter panel loads with its popover (or its trigger's hover or focus); loaded here, an open renders it within `settle`.
await import('../src/filter/FilterPanel.svelte');
// the editors as after a first edit, so a condition's input is there as the panel fills in
await import('../src/kinds/editor.svelte');

const catalog = {
	jobs: {
		record_label: 'record.title',
		label: ['title'],
		fields: {
			title: { kind: 'text' },
			hours: { kind: 'number', optional: true },
			scheduled_on: { kind: 'date', optional: true },
			due_on: { kind: 'date', optional: true },
			status: {
				kind: 'state',
				initial: 'scheduled',
				states: { scheduled: { to: ['done'] }, done: {} }
			},
			tags: { kind: 'text', many: true },
			meta: { kind: 'json', optional: true },
			window: { kind: 'period', of: 'date', optional: true },
			salary: { kind: 'money' }
		},
		relations: {
			assignee: { targets: ['sys_user'], optional: true },
			account: { targets: ['accounts'] },
			subject: { targets: ['accounts', 'sys_user'] }
		},
		many: ['lines']
	},
	accounts: {
		record_label: 'record.name',
		label: ['name'],
		search: ['name'],
		semantic: true,
		fields: { name: { kind: 'text' }, spot: { kind: 'point', optional: true } },
		relations: { owner: { targets: ['sys_user'] } },
		many: ['invoices']
	},
	invoices: {
		label: [],
		fields: { status: { kind: 'enum', values: ['paid', 'unpaid'] } },
		relations: { account: { targets: ['accounts'], inverse: 'invoices' } }
	},
	sys_user: { record_label: 'record.name', label: ['name'], fields: { name: { kind: 'text' } } },
	job_lines: {
		label: [],
		fields: { qty: { kind: 'int' }, amount: { kind: 'money' } },
		relations: { job: { targets: ['jobs'], inverse: 'lines' } }
	}
} satisfies NonNullable<KindsHost['catalog']>;
const nodesOf = (...args: Parameters<typeof fromWhere>): Node[] => {
	const nodes = fromWhere(...args);
	assert.ok(nodes);
	return nodes;
};
type DescribedFilter = Effect.Success<ReturnType<NonNullable<ViewFuselage['describe']>>>;
const cond = (path: string, op: Op, arg: RawArg | null = null): Extract<Node, { t: 'cond' }> => ({
	t: 'cond',
	path,
	op,
	arg: arg === null ? null : taggedArg(arg)
});

it.effect(
	'a related record\'s own related records are a row: "jobs whose account has an unpaid invoice", and its count',
	() =>
		Effect.sync(() => {
			const some = { account: { is: { invoices: { some: { status: { eq: 'unpaid' } } } } } };
			const rows = nodesOf(catalog, 'jobs', some);
			assert.deepEqual(rows, [
				{
					t: 'many',
					rel: 'account.invoices',
					q: 'some',
					of: [cond('status', 'eq', { lit: 'unpaid' })]
				}
			]);
			assert.deepEqual(toWhere(catalog, 'jobs', required(rows[0])), some);
			const count = { account: { is: { invoices: { count: { gte: 1 } } } } };
			const n = nodesOf(catalog, 'jobs', count);
			assert.deepEqual(toWhere(catalog, 'jobs', required(n[0])), count);
			assert.match(
				nodeText(catalog, 'jobs', required(rows[0]), (x) => x),
				/^account › invoices/i
			);
			assert.equal(
				fromWhere(catalog, 'jobs', { account: { is: { owner: { is: { name: { eq: 'x' } } } } } })
					?.length,
				1,
				'two one-relation hops still read'
			);
		})
);

it.effect(
	'the search index and meaning are rows: through a relation, back to the same Where, refused where undeclared',
	() =>
		Effect.sync(() => {
			const filters: readonly Json[] = [
				{ account: { is: { $search: 'pine grove' } } },
				{ account: { is: { $similar: 'water leak' } } }
			];
			for (const w of filters) {
				const rows = nodesOf(catalog, 'jobs', w);
				assert.equal(rows.length, 1, JSON.stringify(w));
				assert.deepEqual(toWhere(catalog, 'jobs', required(rows[0])), w);
			}
			assert.deepEqual(fromWhere(catalog, 'jobs', { account: { is: { $search: 'pine' } } }), [
				cond('account.$search', 'search', { lit: 'pine' })
			]);
			assert.match(
				nodeText(
					catalog,
					'jobs',
					cond('account.$similar', 'similar', { lit: 'water leak' }),
					(x) => x,
					undefined,
					() => 'is about'
				),
				/^account › Topic is about water leak$/i
			);
			assert.equal(
				fromWhere(catalog, 'jobs', { $search: 'pine' }),
				null,
				'jobs declares no search'
			);
			assert.equal(
				fromWhere(catalog, 'jobs', { account: { is: { $search: '' } } }),
				null,
				'empty text'
			);
		})
);

it.effect(
	'contains is loose: the words in order with anything between, both ways; a described near and a nearest sort round-trip',
	() =>
		Effect.sync(() => {
			// "1f pine grove" matches "1F Pine Grove #17-30" and "1F-Pine  Grove": the engine's `%1f%pine%grove%`
			assert.equal(likePattern('1f pine  grove'), '%1f%pine%grove%');
			const w = { account: { is: { name: { like: '%1f%pine%grove%' } } } };
			const rows = nodesOf(catalog, 'jobs', w);
			assert.deepEqual(rows, [cond('account.name', 'like', { lit: '1f pine grove' })]);
			assert.deepEqual(toWhere(catalog, 'jobs', required(rows[0])), w);
			assert.equal(
				matches({ name: '1F-Pine  Grove #17-30' }, cond('name', 'like', { lit: '1f pine grove' })),
				true
			);
			assert.equal(
				matches({ name: 'Grove Pine 1F' }, cond('name', 'like', { lit: '1f pine grove' })),
				false
			);
			// within metres of a point: a row with its words, lowered back unchanged
			const near = { account: { is: { spot: { near: [{ lat: 1.3291, lng: 103.769 }, 1500] } } } };
			const n = nodesOf(catalog, 'jobs', near);
			const nearest = required(n[0]);
			assert.ok(nearest.t === 'cond');
			assert.equal(nearest.op, 'near');
			assert.deepEqual(toWhere(catalog, 'jobs', required(n[0])), near);
			assert.match(
				nodeText(catalog, 'jobs', required(n[0]), (x) => x),
				/within 1\.5 km of 1\.3291, 103\.7690/
			);
			assert.equal(
				fromWhere(catalog, 'jobs', { title: { near: [{ lat: 1, lng: 1 }, 5] } }),
				null,
				'near needs a point'
			);
			// nearest first: through the URL text and back to the OrderBy
			const order = { account: { spot: { near: { lat: 1.3291, lng: 103.769 } } } };
			const keys = orderKeys(order);
			assert.deepEqual(keys, [{ field: 'account.spot', near: { lat: 1.3291, lng: 103.769 } }]);
			assert.deepEqual(parseOrder(orderText(keys), sortable(catalog.jobs, true, catalog)), {
				keys,
				dropped: 0
			});
			assert.deepEqual(orderOf(keys), [order]);
			assert.match(
				sortText(catalog, 'jobs', required(keys[0]), (x) => x),
				/nearest to 1\.3291, 103\.7690/
			);
		})
);

it.effect(
	'every grammar element is a row that lowers to a Where and parses back to the same row',
	() =>
		Effect.sync(() => {
			const rows: Node[] = [
				cond('title', 'like', { lit: 'a_b%' }),
				cond('status', 'in', { list: ['scheduled', 'done'] }),
				cond('assignee', 'eq', { lit: 'u1' }),
				cond('assignee', 'eq', { var: 'actor.id' }),
				cond('assignee', 'is_null'),
				cond('account.owner.name', 'like', { lit: 'bo' }),
				cond('subject:accounts', 'in', { list: ['a1', 'a2'] }),
				cond('scheduled_on', 'during', {
					range: [{ var: 'start_of_week(today)' }, { var: 'start_of_week(today) + weeks(1)' }]
				}),
				cond('scheduled_on', 'during', {
					range: [{ var: 'today - days(7)' }, { var: 'today + days(1)' }]
				}),
				cond('scheduled_on', 'gte', { var: 'start_of_month(today) - months(1)' }),
				cond('scheduled_on', 'lt', { var: 'today - days(7)' }),
				cond('scheduled_on', 'lt', { field: 'due_on' }),
				cond('tags', 'has_all', { list: ['a', 'b'] }),
				cond('meta', 'contains', { lit: { a: 1 } }),
				cond('window', 'contains', { var: 'today' }),
				{ t: 'many', rel: 'lines', q: 'some', of: [cond('qty', 'gt', { lit: 2 })] },
				{ t: 'many', rel: 'lines', q: 'none', of: [] },
				{ t: 'many', rel: 'lines', q: 'count', op: 'gte', n: 3 },
				{ t: 'many', rel: 'lines', q: 'sum', op: 'gt', n: 100, field: 'amount' },
				{
					t: 'group',
					join: 'or',
					of: [cond('hours', 'gt', { lit: 3 }), cond('status', 'eq', { lit: 'done' })]
				},
				{ t: 'group', join: 'and', not: true, of: [cond('title', 'like', { lit: 'x' })] }
			];
			for (const n of rows) {
				const w = toWhere(catalog, 'jobs', n);
				assert.ok(w !== null, JSON.stringify(n));
				assert.deepEqual(
					fromWhere(
						catalog,
						'jobs',
						Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(JSON.stringify(w))
					),
					[n],
					JSON.stringify(w)
				);
			}
			// the shapes decode expects: escaped like, a record in the `is` form, a variable on the FK, calendar bounds, two hops
			assert.equal(likePattern('a_b%\\'), '%a\\_b\\%\\\\%');
			assert.deepEqual(toWhere(catalog, 'jobs', required(rows[2])), {
				assignee: { is: { id: { eq: 'u1' } } }
			});
			assert.deepEqual(toWhere(catalog, 'jobs', required(rows[3])), {
				assignee: { eq: { var: 'actor.id' } }
			});
			assert.deepEqual(toWhere(catalog, 'jobs', required(rows[6])), {
				subject: { accounts: { is: { id: { in: ['a1', 'a2'] } } } }
			});
			assert.deepEqual(toWhere(catalog, 'jobs', required(rows[7])), {
				scheduled_on: {
					gte: { var: 'start_of_week(today)' },
					lt: { var: 'start_of_week(today) + weeks(1)' }
				}
			});
			assert.deepEqual(toWhere(catalog, 'jobs', required(rows[5])), {
				account: { is: { owner: { is: { name: { like: '%bo%' } } } } }
			});
			// a variable's one spelling: the URL keeps it, a read sends its literal at the page's clock
			assert.deepEqual(toWhere(catalog, 'jobs', required(rows[10])), {
				scheduled_on: { lt: { var: 'today - days(7)' } }
			});
			const clock = { today: '2026-01-02', now: '2026-01-02T03:04:05.000Z', zone: 'UTC' };
			assert.deepEqual(toWhere(catalog, 'jobs', required(rows[10]), clock), {
				scheduled_on: { lt: '2025-12-26' }
			});
			assert.deepEqual(toWhere(catalog, 'jobs', required(rows[11])), {
				scheduled_on: { lt: { field: 'due_on' } }
			});
			assert.deepEqual(toWhere(catalog, 'jobs', required(rows[14])), {
				window: { contains: { var: 'today' } }
			});
			assert.equal(
				fromWhere(catalog, 'jobs', { scheduled_on: { lt: { var: 'actor.email' } } }),
				null
			);
			assert.deepEqual(toWhere(catalog, 'jobs', required(rows[18])), {
				lines: { sum: { of: 'amount', gt: 100 } }
			});
			// an incomplete row is shown but not sent; an unknown field and a wrong-kind literal never parse
			assert.equal(toWhere(catalog, 'jobs', cond('title', 'eq')), null);
			const invalid: readonly Json[] = [
				{ bogus: { eq: 1 } },
				{ hours: { eq: 'abc' } },
				{ status: { eq: 'nope' } },
				{ status: {} },
				{ not: {} },
				{ hours: { is_null: 'yes' } }
			];
			for (const bad of invalid)
				assert.equal(fromWhere(catalog, 'jobs', bad), null, JSON.stringify(bad));
		})
);

it.effect('sort: nulls last ascending and first descending', () =>
	Effect.sync(() => {
		const rows = [
			{ id: 'a', n: 2 },
			{ id: 'b', n: null },
			{ id: 'c', n: 1 }
		];
		assert.deepEqual(
			sortRows(rows, [{ field: 'n', dir: 'asc' }]).map((r) => r.id),
			['c', 'a', 'b']
		);
		assert.deepEqual(
			sortRows(rows, [{ field: 'n', dir: 'desc' }]).map((r) => r.id),
			['b', 'a', 'c']
		);
		// a period sorts by where it starts
		const stays = [
			{ id: 'later', stay: { from: '2026-10-02', to: '2026-10-03' } },
			{ id: 'none', stay: null },
			{ id: 'earlier', stay: { from: '2026-10-01', to: null } }
		];
		assert.deepEqual(
			sortRows(stays, [{ field: 'stay', dir: 'asc' }]).map((r) => r.id),
			['earlier', 'later', 'none']
		);
	})
);

it.effect(
	'sort: related keys — one hop through one-relations into read models; keys nest, and round-trip through the URL',
	() =>
		Effect.sync(() => {
			const unaudited = sortable({ ...catalog.jobs, audit: false }, true, catalog);
			assert.ok(
				!unaudited.includes('updated_at'),
				'a model with no audit columns has none to sort by'
			);
			const s = sortable(catalog.jobs, true, catalog);
			assert.ok(s.includes('account.name') && s.includes('assignee.name'), s.join());
			assert.ok(!s.includes('account.owner'), 'a target FK is no sort key'); // it would order by an id
			assert.ok(!s.some((f) => f.startsWith('subject')), 'an arc is no hop');
			assert.ok(
				!sortable(catalog.jobs, true).some((f) => f.includes('.')),
				'no catalog, no related keys'
			);
			const keys: SortKey[] = [
				{ field: 'account.name', dir: 'desc' },
				{ field: 'title', dir: 'asc' }
			];
			assert.deepEqual(orderOf(keys), [{ account: { name: 'desc' } }, { title: 'asc' }]);
			assert.deepEqual(orderKeys(orderOf(keys)), keys);
			assert.equal(orderText(keys), 'account.name:desc,title:asc');
			assert.deepEqual(parseOrder(orderText(keys), s), { keys, dropped: 0 });
			assert.deepEqual(parseOrder('account.secret:asc', s), { keys: [], dropped: 1 });
			const rows = [
				{ id: 'a', account: { name: 'b' } },
				{ id: 'b', account: { name: 'a' } },
				{ id: 'c', account: null }
			];
			assert.deepEqual(
				sortRows(rows, [{ field: 'account.name', dir: 'asc' }]).map((r) => r.id),
				['b', 'a', 'c']
			);
		})
);

it.effect(
	'a chip formats every value by its kind: a date range reads as dates, never [object Object]; parts keep their roles',
	() =>
		Effect.sync(() => {
			const range = cond('window', 'starts_within', {
				lit: { from: '2026-01-01', to: '2026-12-31' }
			});
			const text = nodeText(catalog, 'jobs', range, (x) => x);
			assert.doesNotMatch(text, /object Object/);
			assert.equal(text, 'window starts within Jan 1, 2026 – Dec 31, 2026');
			assert.deepEqual(
				nodeParts(catalog, 'jobs', range, (x) => x).map((p) => p.role),
				['field', 'op', 'value']
			);
			// nested under a many-relation, a date and a list of states format the same way
			const nested: Node = {
				t: 'many',
				rel: 'lines',
				q: 'some',
				of: [cond('qty', 'gt', { lit: 2 })]
			};
			assert.equal(
				nodeText(catalog, 'jobs', nested, (x) => x),
				'lines has any: qty more than 2'
			);
			assert.equal(
				nodeText(catalog, 'jobs', cond('scheduled_on', 'lt', { lit: '2026-10-29' }), (x) => x),
				'scheduled_on before Oct 29, 2026'
			);
			assert.equal(
				nodeText(catalog, 'jobs', cond('window', 'contains', { lit: '2026-10-29' }), (x) => x),
				'window in force on Oct 29, 2026'
			);
			// a caller's machine fallback (`eq`) reads as the operator's words
			assert.equal(
				nodeText(
					catalog,
					'jobs',
					cond('status', 'eq', { lit: 'done' }),
					(x) => x,
					undefined,
					(op) => op
				),
				'status is Done'
			);
		})
);

it.effect("a condition's operators are the catalogue's, else its kind's", () =>
	Effect.sync(() => {
		const ops = (path: string) =>
			operatorsFor([], [], path, required(resolve(catalog, 'jobs', path))).map((o) => o.op);
		assert.deepEqual(ops('assignee'), ['eq', 'ne', 'in', 'not_in', 'is_null', 'not_null']);
		assert.deepEqual(ops('window'), [
			'contains',
			'overlaps',
			'contained_by',
			'starts_within',
			'ends_within',
			'is_null',
			'not_null'
		]);
		assert.deepEqual(ops('tags'), ['has', 'has_any', 'has_all', 'is_empty', 'not_empty']);
		assert.equal(
			operatorsFor([], [], 'scheduled_on', required(resolve(catalog, 'jobs', 'scheduled_on')))[2]
				?.label,
			'after'
		);
		// the catalogue's own words win where it offers the path
		assert.deepEqual(
			operatorsFor(offers('jobs'), [], 'hours', required(resolve(catalog, 'jobs', 'hours'))),
			[
				{ op: 'eq', label: 'is' },
				{ op: 'gt', label: 'more than' }
			]
		);
	})
);

// ── mounted views over a scripted fuselage ──
/** The condition catalogue the scripted host serves (`filter.options`), for the fixture catalog above. */
const offers = (c: string): readonly Offer[] =>
	c !== 'jobs'
		? []
		: [
				{
					label: 'Title',
					path: [{ k: 'field', name: 'title' }],
					op: 'like',
					opLabel: 'contains',
					kind: 'text'
				},
				{
					label: 'Title',
					path: [{ k: 'field', name: 'title' }],
					op: 'eq',
					opLabel: 'is',
					kind: 'text'
				},
				{
					label: 'Hours',
					path: [{ k: 'field', name: 'hours' }],
					op: 'eq',
					opLabel: 'is',
					kind: 'number'
				},
				{
					label: 'Hours',
					path: [{ k: 'field', name: 'hours' }],
					op: 'gt',
					opLabel: 'more than',
					kind: 'number'
				},
				{
					label: 'Scheduled on',
					path: [{ k: 'field', name: 'scheduled_on' }],
					op: 'during',
					opLabel: 'is within',
					kind: 'date',
					values: [
						{
							label: 'this week',
							arg: {
								range: [{ var: 'start_of_week(today)' }, { var: 'start_of_week(today) + weeks(1)' }]
							}
						}
					]
				},
				{
					label: 'Status',
					path: [{ k: 'field', name: 'status' }],
					op: 'eq',
					opLabel: 'is',
					kind: 'state'
				},
				{
					label: 'Status',
					path: [{ k: 'field', name: 'status' }],
					op: 'in',
					opLabel: 'is any of',
					kind: 'state'
				},
				{
					label: 'Tags',
					path: [{ k: 'field', name: 'tags' }],
					op: 'has_all',
					opLabel: 'has all of',
					kind: 'text'
				},
				{
					label: 'Tags',
					path: [{ k: 'field', name: 'tags' }],
					op: 'is_empty',
					opLabel: 'is empty',
					kind: 'text'
				},
				{
					label: 'Assignee',
					path: [{ k: 'field', name: 'assignee' }],
					op: 'eq',
					opLabel: 'is',
					kind: 'record'
				},
				{
					label: 'Assignee › Name',
					path: [
						{ k: 'is', rel: 'assignee' },
						{ k: 'field', name: 'name' }
					],
					op: 'like',
					opLabel: 'contains',
					kind: 'text'
				},
				{
					label: 'Lines (any) › Qty',
					path: [
						{ k: 'some', rel: 'lines' },
						{ k: 'field', name: 'qty' }
					],
					op: 'eq',
					opLabel: 'is',
					kind: 'int'
				},
				{
					label: 'Lines (any) › Qty',
					path: [
						{ k: 'some', rel: 'lines' },
						{ k: 'field', name: 'qty' }
					],
					op: 'gt',
					opLabel: 'more than',
					kind: 'int'
				},
				{
					label: 'Lines (all) › Qty',
					path: [
						{ k: 'every', rel: 'lines' },
						{ k: 'field', name: 'qty' }
					],
					op: 'gt',
					opLabel: 'more than',
					kind: 'int'
				},
				{
					label: 'Lines (none) › Qty',
					path: [
						{ k: 'none', rel: 'lines' },
						{ k: 'field', name: 'qty' }
					],
					op: 'gt',
					opLabel: 'more than',
					kind: 'int'
				},
				{
					label: 'Lines › count',
					path: [{ k: 'count', rel: 'lines' }],
					op: 'eq',
					opLabel: 'is',
					kind: 'count'
				},
				{
					label: 'Lines › count',
					path: [{ k: 'count', rel: 'lines' }],
					op: 'gte',
					opLabel: 'at least',
					kind: 'count'
				},
				{
					label: 'Lines › total amount',
					path: [{ k: 'agg', rel: 'lines', fn: 'sum', of: 'amount' }],
					op: 'gt',
					opLabel: 'more than',
					kind: 'money'
				}
			];
/** A job as the host answers it: every field its query promises. */
const JOB = {
	revision: 1,
	title: '',
	hours: null,
	scheduled_on: null,
	due_on: null,
	status: 'scheduled',
	tags: [],
	meta: null,
	window: null,
	salary: '0',
	assignee: null,
	account: 'a1',
	subject: { model: 'accounts', id: 'a1' }
};
async function scripted(extra: Partial<ViewScript> = {}) {
	const reads: { c: string; o: ReadOptions }[] = [];
	const job = { ...JOB, title: 'One', hours: 2, status: 'done' };
	const rows = [{ id: 'j1', ...job }];
	const fixture = await viewFixture({
		catalog,
		read: (c, o) => {
			reads.push({ c, o });
			return { rows, next: null };
		},
		get: (_c, id) => ({ id, ...job }),
		aggregate: (_c, o): Value =>
			o.by
				? {
						rows: [
							{ key: { status: 'scheduled' }, count: 0 },
							{ key: { status: 'done' }, count: 1 }
						],
						next: null
					}
				: { count: 1 },
		history: () => [],
		options: (c) => Effect.succeed({ fields: offers(c) }),
		...extra
	});
	return {
		...fixture,
		reads,
		last: () => {
			const last = reads.filter((r) => r.c === 'jobs').at(-1);
			assert.ok(last);
			return last.o;
		}
	};
}
async function show(fixture: ViewHarnessProps, url = '/') {
	history.replaceState(null, '', url);
	const target = document.createElement('div');
	document.body.append(target);
	const app = mount(Harness, { target, props: fixture });
	await vi.waitFor(() => {
		flushSync();
		if (fixture.part === 'table') element(target, '[data-table-wide] tbody tr:not([aria-hidden])');
		if (fixture.part === 'board') {
			const lanes = [...target.querySelectorAll<HTMLElement>('[data-lane]')];
			assert.ok(lanes.length > 0, 'the board has loaded its lanes');
			for (const lane of lanes)
				assert.ok(
					lane.querySelector('[data-board-card], [data-lane-empty]'),
					`lane ${lane.dataset['lane']} has loaded its first page`
				);
		}
	});
	return {
		target,
		app,
		done: async () => {
			await unmount(app);
			target.remove();
			history.replaceState(null, '', '/');
		}
	};
}

it.live('filter metadata loads on opening, retries a failure on reopening, then is reused', () =>
	Effect.gen(function* () {
		let calls = 0;
		const s = yield* browser(() =>
			scripted({
				options: (model) =>
					fixtureEffect(() => {
						if (++calls === 1) throw new Error('Temporary metadata failure');
						return { fields: offers(model) };
					})
			})
		);
		const v = yield* browser(() =>
			show(
				{
					part: 'table',
					view: Table,
					props: { of: 'jobs', columns: ['title'] },
					fuselage: s.fuselage,
					catalog: catalog
				},
				'/'
			)
		);
		const toggle = () => {
			element<HTMLElement>(document, '[data-view-trigger]').click();
			return browser(() => settle());
		};
		assert.equal(calls, 0, 'nothing loads before the popover opens');
		yield* toggle();
		assert.equal(calls, 1);
		yield* toggle();
		yield* toggle();
		assert.equal(calls, 2, 'reopening retries the failed request');
		yield* toggle();
		yield* toggle();
		assert.equal(calls, 2, 'a loaded catalogue is reused');
		yield* browser(v.done);
	})
);

it.live(
	'the filter panel loads with its popover: the chips show without it, and it applies a filter they follow',
	() =>
		Effect.gen(function* () {
			const s = yield* browser(() => scripted());
			const v = yield* browser(() =>
				show(
					{
						part: 'table',
						view: Table,
						props: { of: 'jobs', columns: ['title'], initial_filter: { hours: { gt: 1 } } },
						fuselage: s.fuselage,
						catalog
					},
					'/'
				)
			);
			const chips = () =>
				[...document.querySelectorAll<HTMLElement>('[data-filter-chip]')].map(textOf);
			assert.match(chips().join('|'), /^hours more than 1/i);
			assert.equal(textOf(element<HTMLElement>(document, '[data-view-count]')), '1');
			assert.ok(
				document.querySelector('[data-filter-panel]') === null,
				'no panel before the popover opens'
			);
			element<HTMLElement>(document, '[data-view-trigger]').click();
			flushSync();
			assert.ok(
				element<HTMLElement>(document, '[data-view-panel]'),
				'the popover frame shows at once'
			);
			yield* browser(() =>
				vi.waitFor(() => {
					flushSync();
					element<HTMLElement>(document, '[data-view-panel] [data-filter-panel]');
				})
			);
			assert.ok(document.querySelector('[data-panel-loading]') === null, 'the frame is filled');
			element<HTMLDetailsElement>(document, '[data-view-details]').open = true;
			const input = yield* browser(() =>
				vi.waitFor(() => {
					flushSync();
					return element<HTMLInputElement>(document, '[data-cond=hours] input');
				})
			);
			input.value = '5';
			input.dispatchEvent(new Event('input', { bubbles: true }));
			yield* browser(settle);
			assert.deepEqual(s.last().where, { hours: { gt: 5 } });
			assert.match(chips().join('|'), /^hours more than 5/i);
			yield* browser(v.done);
		})
);

it.live('Table: initial_filter seeds clearable rows, and a cleared choice survives a reload', () =>
	Effect.gen(function* () {
		const s = yield* browser(() => scripted());
		const props: Omit<import('../src/table/Table.svelte').TableProps, 'ctx'> = {
			of: 'jobs',
			columns: ['title'],
			initial_filter: { status: { eq: 'scheduled' } }
		};
		let v = yield* browser(() =>
			show(
				{ part: 'table', view: Table, props: props, fuselage: s.fuselage, catalog: catalog },
				'/'
			)
		);
		assert.deepEqual(s.last().where, { status: { eq: 'scheduled' } });
		element<HTMLElement>(document, '[data-view-trigger]').click();
		yield* browser(() => settle());
		element<HTMLElement>(document, '[data-clear]').click();
		yield* browser(() =>
			vi.waitFor(() => {
				flushSync();
				assert.equal(s.last().where, undefined);
			})
		);
		const url = location.pathname + location.search;
		assert.match(url, /jobs\.where=%7B%7D/);
		yield* browser(v.done);
		v = yield* browser(() =>
			show(
				{ part: 'table', view: Table, props: props, fuselage: s.fuselage, catalog: catalog },
				url
			)
		);
		assert.equal(s.last().where, undefined);
		yield* browser(v.done);
	})
);

it.live(
	'Table: without a catalogue a relation still offers has any / has none / all match, a picked field its operators, and a group switches and/or',
	() =>
		Effect.gen(function* () {
			const s = yield* browser(() => scripted({ options: () => Effect.succeed({ fields: [] }) }));
			const v = yield* browser(() =>
				show(
					{
						part: 'table',
						view: Table,
						props: {
							of: 'jobs',
							columns: ['title'],
							initial_filter: {
								lines: { some: { qty: { gt: 2 } } },
								or: [{ hours: { gt: 1 } }, { title: { eq: 'x' } }]
							}
						},
						fuselage: s.fuselage,
						catalog
					},
					'/'
				)
			);
			assert.match(
				textOf(element<HTMLElement>(document, '[data-filter-chip]')),
				/lines has any: qty more than 2/i
			);
			element<HTMLElement>(document, '[data-view-trigger]').click();
			yield* browser(settle);
			element<HTMLDetailsElement>(document, '[data-view-details]').open = true;
			/** The values of the list `control` opens (an earlier list may still be leaving). */
			const options = (control: HTMLElement) => {
				const before = new Set(document.querySelectorAll('[role=option]'));
				control.click();
				flushSync();
				const values = [...document.querySelectorAll<HTMLElement>('[role=option]')]
					.filter((o) => !before.has(o))
					.map((o) => o.dataset['value']);
				control.click();
				flushSync();
				return values;
			};
			const many = element<HTMLElement>(document, '[data-many=lines]');
			assert.deepEqual(options(element<HTMLElement>(many, '[aria-label=Quantifier]')), [
				'some',
				'none',
				'every'
			]);
			assert.ok(element<HTMLElement>(many, '[data-many-heading]'));
			assert.equal(many.getAttribute('aria-label'), 'Related records');
			assert.match(
				textOf(element<HTMLElement>(many, '[data-cond=qty]')),
				/Field.*Operator.*Value/s
			);
			assert.equal(
				element<HTMLElement>(document, '[data-group]').getAttribute('aria-label'),
				'Condition group'
			);
			assert.deepEqual(
				options(element<HTMLElement>(many, '[data-cond=qty] [aria-label=Operator]')),
				['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in']
			);
			element<HTMLButtonElement>(many, '[data-add-filter]').click();
			yield* browser(settle);
			element<HTMLButtonElement>(document, '[data-add-nested-group]').click();
			yield* browser(settle);
			const innerGroup = element<HTMLElement>(many, '[data-group]');
			assert.equal(innerGroup.dataset['group'], 'or');
			element<HTMLButtonElement>(innerGroup, '[data-remove]').click();
			yield* browser(settle);
			// Changing the scope's match mode updates every child condition together.
			element<HTMLElement>(document, '[data-group] [aria-label=Match]').click();
			flushSync();
			element<HTMLElement>(document, '[role=option][data-value=and] button').click();
			yield* browser(settle);
			assert.equal(element<HTMLElement>(document, '[data-group]').dataset['group'], 'and');
			assert.match(JSON.stringify(s.last().where), /"hours":\{"gt":1\}/);
			assert.doesNotMatch(JSON.stringify(s.last().where), /"or"/);
			yield* browser(v.done);
		})
);

it.live(
	'Table: a link drops bad clauses and keys with one notice and applies the rest; a relative date sends literal bounds and follows the page day clock',
	() =>
		Effect.gen(function* () {
			const units: ('day' | 'hour' | 'minute' | undefined)[] = [];
			const day = reactive({ today: '2026-01-02', now: '2026-01-02T03:04:05.000Z' });
			const s = yield* browser(() => scripted());
			s.fuselage.clock = (unit) => {
				units.push(unit);
				return day;
			};
			const w = encodeURIComponent(
				JSON.stringify({
					and: [
						{ status: { eq: 'done' } },
						{ bogus: { eq: 1 } },
						{ hours: { eq: 'abc' } },
						{ scheduled_on: { gte: { var: 'today - days(6)' }, lt: { var: 'today + days(1)' } } }
					]
				})
			);
			const v = yield* browser(() =>
				show(
					{
						part: 'table',
						view: Table,
						props: { of: 'jobs', columns: ['title', 'hours'] },
						fuselage: s.fuselage,
						catalog
					},
					`/?jobs.where=${w}&jobs.order=hours:desc,meta:asc`
				)
			);
			assert.ok(units.includes('day'));
			const bounds = JSON.stringify(s.last().where);
			assert.match(bounds, /"status":\{"eq":"done"\}/);
			assert.doesNotMatch(bounds, /bogus|abc/);
			assert.deepEqual(s.last().order_by, [{ hours: 'desc' }]);

			assert.equal(document.querySelectorAll<HTMLElement>('[data-view-notice]').length, 1);
			assert.equal(document.querySelector('[data-read=error]'), null);
			assert.match(bounds, /2025-12-27/);
			assert.match(bounds, /2026-01-03/);
			assert.doesNotMatch(bounds, /"var"/);
			day.today = '2026-01-03';
			yield* browser(settle);
			const next = JSON.stringify(s.last().where);
			assert.match(next, /2025-12-28/);
			assert.match(next, /2026-01-04/);
			yield* browser(v.done);
		})
);

it.effect(
	'variables: a value position offers the requestor, today and now by its kind; the rows keep them',
	() =>
		Effect.sync(() => {
			const rel = required(resolve(catalog, 'jobs', 'assignee'));
			const day = required(resolve(catalog, 'jobs', 'scheduled_on'));
			const names = (r: Resolved, op: Op) => variablesFor(r, op).map((v) => v.name);
			assert.deepEqual(names(rel, 'eq'), ['requestor', 'actor.party']);
			assert.deepEqual(names(rel, 'in'), []);
			assert.deepEqual(names(day, 'lt'), [
				'today',
				'today - days(7)',
				'start_of_week(today)',
				'start_of_month(today)'
			]);
			assert.deepEqual(names(required(resolve(catalog, 'jobs', 'hours')), 'eq'), []);
			const email: Resolved = {
				leaf: 'field',
				kind: { kind: 'text', format: 'email' },
				nullable: false,
				label: 'Email'
			};
			assert.deepEqual(variablesFor(email, 'eq'), [
				{ name: 'actor.email', arg: { _tag: 'var', var: 'actor.email' } }
			]);
			assert.equal(variableOf(taggedArg({ var: 'today - days(7)' })), 'today - days(7)');
			assert.equal(variableOf(taggedArg({ var: 'actor.id' })), 'requestor');
			assert.equal(variableOf(taggedArg({ lit: 'x' })), undefined);
			// an expression is typed against its position: an email is no date
			assert.equal(varError(day, 'lt', 'today - days(1)'), undefined);
			assert.match(varError(day, 'lt', 'actor.email') ?? '', /not a date/);
			const rows = nodesOf(catalog, 'jobs', { assignee: { eq: { var: 'actor.id' } } });
			assert.deepEqual(rows, [cond('assignee', 'eq', { var: 'actor.id' })]);
		})
);

// ── lists: relation labels in the same read, the default and a custom cell, lanes that load as they scroll ──
const relCatalog: NonNullable<KindsHost['catalog']> = {
	jobs: {
		record_label: 'record.title',
		label: ['title'],
		fields: { title: { kind: 'text' }, done: { kind: 'bool' } },
		relations: { account: { targets: ['accounts'] } },
		many: ['lines'],
		layers: ['account', 'lines']
	},
	accounts: { record_label: 'record.name', label: ['name'], fields: { name: { kind: 'text' } } },
	job_lines: {
		record_label: 'record.name',
		label: ['name'],
		fields: { name: { kind: 'text' } },
		relations: { job: { targets: ['jobs'], inverse: 'lines' } }
	}
};
const relRows = [
	{
		id: 'j1',
		title: 'One',
		done: true,
		account: { id: 'a1', name: 'Acme' },
		lines: [
			{ id: 'l1', name: 'Pipe' },
			{ id: 'l2', name: 'Valve' },
			{ id: 'l3', name: 'Seal' }
		]
	}
];

it.effect(
	'listRequest/unref: a one- and a many-relation read their labels in the one statement; the row keeps ids and $refs',
	() =>
		Effect.sync(() => {
			assert.deepEqual(listRequest(relCatalog, 'jobs', {}, ['title', 'account', 'lines']), {
				jobs: { fields: ['title', 'done', 'account'] },
				'jobs.account': { fields: ['name'] },
				'jobs.lines': { fields: ['name'], limit: MANY_SHOWN + 1 }
			});
			const r = required(unref(relCatalog, 'jobs', ['account', 'lines'], relRows)[0]);
			const refs = jsonRecord(r.$refs),
				lines = jsonRecord(refs.lines);
			assert.equal(r.account, 'a1');
			assert.deepEqual(r.lines, ['l1', 'l2', 'l3']);
			assert.deepEqual(refs.account, { of: 'accounts', text: 'Acme' });
			assert.deepEqual(
				Schema.decodeUnknownSync(Schema.Array(Schema.Json))(lines.items).map(
					(i) => jsonRecord(i).text
				),
				['Pipe', 'Valve', 'Seal']
			);
			assert.equal(lines.of, 'job_lines');
			const many = required(
				unref(
					relCatalog,
					'jobs',
					['lines'],
					[
						{
							id: 'j2',
							lines: Array.from({ length: MANY_SHOWN + 1 }, (_, i) => ({
								id: `l${i}`,
								name: `L${i}`
							}))
						}
					]
				)[0]
			);
			const manyRefs = jsonRecord(jsonRecord(many.$refs).lines);
			assert.equal(
				Schema.decodeUnknownSync(Schema.Array(Schema.Json))(manyRefs.items).length,
				MANY_SHOWN
			);
			assert.equal(manyRefs.more, true);
		})
);

it.live(
	'Board: each lane reads its first page by its condition; nearing the lane end reads the next by its cursor',
	() =>
		Effect.gen(function* () {
			const previousObserver = globalThis.IntersectionObserver;
			const seen: FixtureObserver[] = [];
			class FixtureObserver implements IntersectionObserver {
				readonly root = null;
				readonly rootMargin = '0px';
				readonly scrollMargin = '0px';
				readonly thresholds = [0];
				readonly delay = 0;
				readonly trackVisibility = false;
				el: Element | null = null;
				readonly callback: IntersectionObserverCallback;
				constructor(callback: IntersectionObserverCallback) {
					this.callback = callback;
					seen.push(this);
				}
				observe(el: Element) {
					this.el = el;
				}
				unobserve(el: Element) {
					if (this.el === el) this.el = null;
				}
				disconnect() {
					this.el = null;
				}
				takeRecords(): IntersectionObserverEntry[] {
					return [];
				}
				trigger() {
					const target = required(this.el),
						rectangle = target.getBoundingClientRect();
					this.callback(
						[
							{
								isIntersecting: true,
								intersectionRatio: 1,
								target,
								time: 0,
								rootBounds: null,
								boundingClientRect: rectangle,
								intersectionRect: rectangle
							}
						],
						this
					);
				}
			}
			globalThis.IntersectionObserver = FixtureObserver;
			// page 1 answers a cursor; page 2 is read live as every row up to it (the lane's growing head), and is the lane's last
			const s = yield* browser(() =>
				scripted({
					read: (c, o) => {
						s.reads.push({ c, o });
						const rows = Array.from({ length: o.limit ?? 1 }, (_, i) => ({
							...JOB,
							id: `${JSON.stringify(o.where)}-${i}`,
							title: 'x'
						}));
						return { rows, next: (o.limit ?? 1) >= 2 ? null : 'c1' };
					}
				})
			);
			const v = yield* browser(() =>
				show(
					{
						part: 'board',
						view: Board,
						props: { of: 'jobs', by: 'status', card: ['title'], page_size: 1 },
						fuselage: s.fuselage,
						catalog: catalog
					},
					'/'
				)
			);
			const lane = element<HTMLElement>(document, '[data-lane=\'"done"\']');
			assert.ok(
				s.reads.some(
					(r) =>
						JSON.stringify(r.o.where) === JSON.stringify({ status: { eq: 'done' } }) &&
						r.o.limit === 1
				),
				'a lane reads by its lane condition, one page'
			);
			const io = yield* browser(() =>
				vi.waitFor(() => {
					flushSync();
					element(lane, '[data-lane-more]');
					return required(seen.find((x) => x.el !== null && lane.contains(x.el)));
				})
			);
			io.trigger();
			yield* browser(() =>
				vi.waitFor(() => {
					flushSync();
					assert.ok(
						s.reads.some(
							(r) =>
								JSON.stringify(r.o.where) === JSON.stringify({ status: { eq: 'done' } }) &&
								r.o.limit === 2
						),
						'the next page, kept live'
					);
					assert.equal(lane.querySelectorAll<HTMLElement>('[role=listitem]').length, 2);
					assert.equal(lane.querySelector('[data-lane-more]'), null, 'the lane ends');
				})
			);
			if (previousObserver === undefined)
				Reflect.deleteProperty(globalThis, 'IntersectionObserver');
			else globalThis.IntersectionObserver = previousObserver;
			yield* browser(v.done);
		})
);

it.live(
	'Table: `/` lists search indexes; semantic text and typed index inputs use the query search argument',
	() =>
		Effect.gen(function* () {
			const s = yield* browser(() => scripted());
			const cat: NonNullable<KindsHost['catalog']> = {
				...catalog,
				jobs: {
					...catalog.jobs,
					search: ['title'],
					semantic: true,
					indexes: {
						near: { description: 'Jobs near these hours', input: { hours: { kind: 'number' } } },
						pdq: { description: 'Raw', input: { vector: { kind: 'number', many: true } } }
					}
				}
			};
			const v = yield* browser(() =>
				show(
					{
						part: 'table',
						view: Table,
						props: { of: 'jobs', columns: ['title', 'hours'] },
						fuselage: s.fuselage,
						catalog: cat
					},
					'/'
				)
			);
			// the search is an icon: its popover opens focused on the box, naming the fields searched and the `/` commands
			assert.equal(
				document.querySelector('[data-search]'),
				null,
				'no box until the icon is clicked'
			);
			element<HTMLElement>(document, '[data-search-toggle]').click();
			flushSync();
			yield* browser(() => tick());
			assert.equal(
				document.activeElement,
				element<HTMLInputElement>(document, '[data-search]'),
				'the box is focused'
			);
			assert.match(element<HTMLInputElement>(document, '[data-search]').placeholder, /Title/);
			assert.deepEqual(
				[...document.querySelectorAll<HTMLElement>('[data-search-command]')].map(
					(b) => b.dataset.searchCommand
				),
				['semantic', 'near', 'pdq']
			);
			const type = (text: string) => {
				const i = element<HTMLInputElement>(document, '[data-search]');
				i.value = text;
				i.dispatchEvent(new Event('input', { bubbles: true }));
				flushSync();
			};
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			type('/');
			assert.deepEqual(
				[...document.querySelectorAll<HTMLButtonElement>('[data-search-option]')].map((b) => [
					b.dataset.searchOption,
					b.disabled
				]),
				[
					['semantic', false],
					['near', false],
					['pdq', true]
				]
			);
			type('/zz');
			assert.ok(
				element<HTMLElement>(document, '[data-search-none]'),
				'a `/` matching no index says so'
			);
			yield* browser(() => vi.advanceTimersByTimeAsync(350));
			vi.useRealTimers();
			yield* browser(() => settle());
			assert.equal(s.last().search, undefined, 'a `/…` picking an index is never a search term');
			type('/semantic ');
			assert.ok(element<HTMLElement>(document, '[data-search-index=semantic]'));
			type('lamp');
			element<HTMLInputElement>(document, '[data-search]').dispatchEvent(
				new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
			);
			yield* browser(() => settle());
			assert.deepEqual(s.last().search, { semantic: 'lamp' });
			assert.equal(
				document.querySelector('[data-search]'),
				null,
				'Enter applies the search and closes its popover'
			);
			element<HTMLElement>(document, '[data-search-toggle]').click();
			flushSync();
			yield* browser(() => tick());
			type('');
			element<HTMLInputElement>(document, '[data-search]').dispatchEvent(
				new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true })
			);
			flushSync();
			assert.equal(
				document.querySelector('[data-search-index]'),
				null,
				'Backspace on an empty box is back to plain search'
			);
			type('/');
			element<HTMLElement>(document, '[data-search-option=near]').click();
			yield* browser(() => settle());
			assert.equal(
				document.querySelector('[data-search]'),
				null,
				'the text box gives way to the index input'
			);
			const hours = element<HTMLInputElement>(
				document,
				'[data-similar-input=near] [data-similar-field=hours] input'
			);
			hours.value = '3';
			hours.dispatchEvent(new Event('input', { bubbles: true }));
			flushSync();
			element<HTMLElement>(document, '[data-similar-input]').dispatchEvent(
				new Event('submit', { bubbles: true, cancelable: true })
			);
			yield* browser(() => settle());
			assert.deepEqual(s.last().search, { near: { hours: 3 } });
			yield* browser(v.done);
		})
);

it.live(
	'Table: the `/` index menu moves by arrows, skips a disabled index and runs the active one on Enter',
	() =>
		Effect.gen(function* () {
			const s = yield* browser(() => scripted());
			const cat: NonNullable<KindsHost['catalog']> = {
				...catalog,
				jobs: {
					...catalog.jobs,
					search: ['title'],
					semantic: true,
					indexes: {
						near: { description: 'Jobs near these hours', input: { hours: { kind: 'number' } } },
						pdq: { description: 'Raw', input: { vector: { kind: 'number', many: true } } }
					}
				}
			};
			const v = yield* browser(() =>
				show(
					{
						part: 'table',
						view: Table,
						props: { of: 'jobs', columns: ['title', 'hours'] },
						fuselage: s.fuselage,
						catalog: cat
					},
					'/'
				)
			);
			element<HTMLElement>(document, '[data-search-toggle]').click();
			flushSync();
			yield* browser(() => tick());
			const search = element<HTMLInputElement>(document, '[data-search]');
			search.value = '/';
			search.dispatchEvent(new Event('input', { bubbles: true }));
			flushSync();
			const active = () =>
				document.querySelector<HTMLElement>('[data-search-option][data-active=true]')?.dataset[
					'searchOption'
				];
			assert.equal(active(), 'semantic');
			const press = (key: string) => {
				search.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
				flushSync();
			};
			press('ArrowDown');
			assert.equal(active(), 'near');
			press('ArrowDown');
			assert.equal(active(), 'semantic', 'the disabled raw index is stepped over');
			press('ArrowUp');
			assert.equal(active(), 'near');
			press('Enter');
			yield* browser(() => settle());
			assert.ok(
				element<HTMLElement>(document, '[data-search-index=near]'),
				'Enter runs the active index'
			);
			yield* browser(v.done);
		})
);

it.live(
	'view popover: the field list and the @ variable menu move by arrows and pick on Enter',
	() =>
		Effect.gen(function* () {
			const s = yield* browser(() => scripted());
			const v = yield* browser(() =>
				show(
					{
						part: 'table',
						view: Table,
						props: { of: 'jobs', columns: ['title'] },
						fuselage: s.fuselage,
						catalog
					},
					'/'
				)
			);
			element<HTMLElement>(document, '[data-view-trigger]').click();
			yield* browser(settle);
			element<HTMLDetailsElement>(document, '[data-view-details]').open = true;
			element<HTMLElement>(document, '[data-filter-rows] > [data-add-filter]').click();
			yield* browser(settle);
			element<HTMLElement>(document, '[data-add-condition]').click();
			yield* browser(settle);
			const pickers = [...document.querySelectorAll<HTMLElement>('[data-field-picker]')];
			required(pickers[pickers.length - 1]).click();
			flushSync();
			const list = element<HTMLElement>(document, '[data-field-list]');
			const search = element<HTMLInputElement>(list, 'input[type=search]');
			const activePath = () =>
				element<HTMLButtonElement>(list, '[role=option][data-active=true] button').dataset['path'];
			const press = (key: string) => {
				search.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
				flushSync();
			};
			assert.equal(activePath(), 'title');
			press('ArrowDown');
			assert.equal(activePath(), 'hours');
			press('ArrowUp');
			assert.equal(activePath(), 'title');
			const paths = [...list.querySelectorAll<HTMLElement>('[data-path]')].map(
				(button) => button.dataset['path']
			);
			const at = paths.indexOf('assignee');
			assert.ok(at > 0, paths.join());
			for (let i = 0; i < at; i++) press('ArrowDown');
			assert.equal(activePath(), 'assignee');
			press('Enter');
			yield* browser(settle);
			assert.equal(document.querySelector('[data-field-list]'), null);
			const row = element<HTMLElement>(document, '[data-cond=assignee]');
			element<HTMLElement>(row, '[data-compare-with]').click();
			yield* browser(settle);
			element<HTMLButtonElement>(document, '[role=combobox][aria-label="Compare with"]').click();
			yield* browser(settle);
			element<HTMLButtonElement>(document, '[role=option][data-value=var] button').click();
			yield* browser(settle);
			const menu = element<HTMLInputElement>(document, '[data-variable-input]');
			const variables = [...document.querySelectorAll<HTMLElement>('[data-variable-option]')];
			assert.deepEqual(
				variables.map((option) => option.dataset['variableOption']),
				['requestor', 'actor.party']
			);
			const activeVariable = () =>
				document.querySelector<HTMLElement>('[data-variable-option][data-active=true]')?.dataset[
					'variableOption'
				];
			menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
			flushSync();
			assert.equal(activeVariable(), 'actor.party');
			menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
			flushSync();
			assert.equal(activeVariable(), 'requestor');
			menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
			flushSync();
			assert.equal(document.querySelector('[data-variable-input]'), null);
			assert.equal(
				element<HTMLElement>(document, '[data-variable]').dataset['variable'],
				'requestor'
			);
			yield* browser(v.done);
		})
);

it.live(
	'Table: a pending description deadline clears busy and keeps the prior filter; a described relation filter and sort are editable rows ANDed under the author where',
	() =>
		Effect.gen(function* () {
			let reject: (error: Error) => void = () => {
				throw new Error('description gate not started');
			};
			let attempts = 0;
			const s = yield* browser(() =>
				scripted({
					describe: () =>
						++attempts === 1
							? browser(
									() =>
										new Promise<DescribedFilter>((_resolve, no) => {
											reject = no;
										})
								)
							: Effect.succeed<DescribedFilter>({
									where: {
										and: [
											{ lines: { some: { qty: { gt: 2 } } } },
											{ account: { is: { name: { like: '%acme%' } } } }
										]
									},
									order_by: { hours: 'desc' }
								})
				})
			);
			const v = yield* browser(() =>
				show(
					{
						part: 'table',
						view: Table,
						props: { of: 'jobs', columns: ['title', 'hours'], where: { status: { eq: 'done' } } },
						fuselage: s.fuselage,
						catalog: catalog
					},
					'/'
				)
			);
			element<HTMLElement>(document, '[data-view-trigger]').click();
			flushSync();
			const input = element<HTMLInputElement>(document, '[data-describe] input');
			input.value = 'acme jobs with more than 2 of a line, most hours first';
			input.dispatchEvent(new Event('input', { bubbles: true }));
			flushSync();
			const form = element<HTMLElement>(document, '[data-describe]');
			const apply = element<HTMLButtonElement>(form, 'button[type="button"]');
			apply.click();
			yield* browser(() => settle());
			assert.ok(element<HTMLElement>(document, '[data-view-loading]'));
			assert.equal(apply.disabled, true);
			apply.click();
			yield* browser(() => settle());
			assert.equal(attempts, 1, 'the pending request owns the submission');
			reject(
				Object.assign(new Error('Describing this filter took too long. Try again.'), {
					name: 'TimeoutError',
					code: 'timeout'
				})
			);
			yield* browser(() => settle());
			assert.equal(document.querySelector('[data-view-loading]'), null);
			assert.deepEqual(s.last().where, { status: { eq: 'done' } });
			assert.ok(element<HTMLElement>(document, '[data-view-error]'));
			assert.equal(apply.disabled, false);
			apply.click();
			yield* browser(() => settle());
			assert.equal(document.querySelector('[data-view-error]'), null);
			assert.deepEqual(s.last().where, {
				and: [
					{ status: { eq: 'done' } },
					{
						and: [
							{ lines: { some: { qty: { gt: 2 } } } },
							{ account: { is: { name: { like: '%acme%' } } } }
						]
					}
				]
			});
			assert.deepEqual(s.last().order_by, [{ hours: 'desc' }]);
			const prefilter = element<HTMLElement>(document, '[data-author-where]');
			assert.match(textOf(prefilter), /Prefilter · read only/);
			assert.equal(prefilter.querySelector('button, input, select, textarea'), null);
			assert.ok(
				element<HTMLElement>(document, '[data-filter-rows] [data-many=lines]'),
				'the relation group is a row the viewer edits'
			);
			element<HTMLElement>(document, '[data-clear]').click();
			yield* browser(settle);
			assert.equal(document.querySelector('[data-filter-rows] [data-many]'), null);
			assert.equal(document.querySelector('[data-clear]'), null);
			assert.match(textOf(element<HTMLElement>(document, '[data-author-where]')), /done/i);
			const clearedUrl = location.pathname + location.search;
			yield* browser(v.done);
			// A fresh client proves the cleared URL still reads under the author's scope without reusing a cached answer.
			const fresh = yield* browser(() => scripted());
			const reopened = yield* browser(() =>
				show(
					{
						part: 'table',
						view: Table,
						props: { of: 'jobs', columns: ['title', 'hours'], where: { status: { eq: 'done' } } },
						fuselage: fresh.fuselage,
						catalog
					},
					clearedUrl
				)
			);
			assert.deepEqual(fresh.last().where, { status: { eq: 'done' } });
			yield* browser(reopened.done);
		})
);

// Native reads cross the Effect scheduler's event-loop boundary before Svelte receives them.
const flushBoard = async () => {
	for (let i = 0; i < 8; i++) {
		flushSync();
		await tick();
		// The scripted EventSource sends hello on the next timer turn, including under fake time.
		if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
		await setImmediate();
	}
	flushSync();
};
type CountRow = Row & { title: string; hours: number; status: string };
type CountAnswer = { rows: readonly { key: { status: string }; count: number }[]; next: null };
type AggregateScript<A extends Value> = (options: ReadOptions, answer: A) => A | Promise<A>;
const matchesScope = (row: Row, where: ReadOptions['where']): boolean => {
	if (where === undefined) return true;
	const nodes = fromWhere(catalog, 'jobs', where);
	assert.ok(nodes);
	return nodes.every((node) => matches(row, node));
};
async function changingBoard(
	aggregate?: AggregateScript<CountAnswer>,
	initialRows?: CountRow[],
	paginated = false
) {
	let rows = initialRows ?? [
		...[1, 2, 3].map((i) => ({
			...JOB,
			id: `scheduled-${i}`,
			title: `Scheduled ${i}`,
			hours: 1,
			status: 'scheduled'
		})),
		{ ...JOB, id: 'done-1', title: 'Done 1', hours: 1, status: 'done' }
	];
	const readers = new Set<() => void>(),
		aggregates: ReadOptions[] = [],
		readCalls: ReadOptions[] = [];
	const page = (options: ReadOptions) => {
		const matching = rows.filter((row) => matchesScope(row, options.where));
		return {
			rows: matching.slice(0, options.limit),
			next: paginated && matching.length > (options.limit ?? 0) ? `c${options.limit}` : null
		};
	};
	const s = await scripted({
		read: (_model, options) => {
			readCalls.push(options);
			return page(options);
		},
		changes: (read, emit) => {
			if (read.m !== 'view') return () => {};
			readers.add(emit);
			return () => {
				readers.delete(emit);
			};
		},
		aggregate: (_model, options) => {
			aggregates.push(options);
			const answer: CountAnswer = {
				rows: ['scheduled', 'done'].map((status) => ({
					key: { status },
					count: rows.filter((row) => row.status === status && matchesScope(row, options.where))
						.length
				})),
				next: null
			};
			return aggregate?.(options, answer) ?? answer;
		}
	});
	return {
		...s,
		aggregates,
		readCalls,
		move(id = 'scheduled-1') {
			rows = rows.map((row) => (row.id === id ? { ...row, status: 'done' } : row));
			for (const reader of readers) reader();
		},
		readers
	};
}
function mountCountingBoard(s: Awaited<ReturnType<typeof changingBoard>>) {
	history.replaceState(null, '', '/');
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(Harness, {
		target,
		props: {
			fuselage: s.fuselage,
			catalog,
			part: 'board',
			view: Board,
			props: {
				of: 'jobs',
				by: 'status',
				card: ['title'],
				lanes: ['scheduled', 'done'],
				page_size: 1,
				where: { hours: { gt: 0 } }
			}
		}
	});
	return {
		target,
		app,
		count: (status: string) =>
			target.querySelector(`[data-lane='"${status}"'] [data-lane-count]`)?.textContent
	};
}
it.live(
	'Board counts: live moves invalidate full counts, coalesce the final update, and remain quiet while stable',
	() =>
		Effect.gen(function* () {
			vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
			vi.setSystemTime(1000);
			const s = yield* browser(() => changingBoard()),
				v = mountCountingBoard(s);
			try {
				yield* browser(() => flushBoard());
				assert.equal(v.count('scheduled'), '3');
				assert.equal(v.count('done'), '1');
				assert.equal(
					v.target.querySelectorAll<HTMLElement>('[role=listitem]').length,
					2,
					'counts include records beyond the visible first pages'
				);
				assert.equal(
					s.aggregates.length,
					1,
					'initial page hydration does not duplicate the aggregate'
				);
				s.move();
				yield* browser(() => flushBoard());
				assert.equal(
					v.count('scheduled'),
					'',
					'old counts are hidden as soon as the live cards move'
				);
				s.move();
				yield* browser(() => flushBoard());
				yield* browser(() => vi.advanceTimersByTimeAsync(29999));
				yield* browser(() => flushBoard());
				assert.equal(s.aggregates.length, 1);
				const readsBeforeCount = s.readCalls.length;
				yield* browser(() => vi.advanceTimersByTimeAsync(1));
				yield* browser(() => flushBoard());
				assert.equal(
					s.readCalls.length,
					readsBeforeCount,
					'updating count metadata does not reopen unchanged page queries'
				);
				assert.equal(v.count('scheduled'), '2');
				assert.equal(v.count('done'), '2');
				assert.equal(s.aggregates.length, 2, 'one trailing aggregate covers the last update');
				yield* browser(() => vi.advanceTimersByTimeAsync(90000));
				yield* browser(() => flushBoard());
				assert.equal(s.aggregates.length, 2, 'stable boards do not poll');
			} finally {
				yield* browser(() => unmount(v.app));
				v.target.remove();
				vi.useRealTimers();
			}
		})
);

it.live(
	'Table: a chip reads as the builder does, an incomplete row neither applies nor counts, and the picker offers only fields a member reads',
	() =>
		Effect.gen(function* () {
			const jobs = {
				...catalog.jobs,
				search: ['title'],
				semantic: true,
				fields: {
					...catalog.jobs.fields,
					face: { kind: 'vector', dim: 3, metric: 'cosine', optional: true },
					facts: { kind: 'json', shape: { kind: 'record', of: { kind: 'json' } }, optional: true }
				}
			} satisfies NonNullable<KindsHost['catalog']>[string];
			const cat = { ...catalog, jobs };
			const field = (name: string, op: string, kind: string): Offer => ({
				label: name,
				path: [{ k: 'field', name }],
				op,
				opLabel: op === 'contains' && kind === 'period' ? 'in force on' : 'is',
				kind
			});
			const s = yield* browser(() =>
				scripted({
					catalog: cat,
					options: () =>
						Effect.succeed({
							fields: [
								...offers('jobs'),
								field('window', 'contains', 'period'),
								field('meta', 'is_null', 'json'),
								field('facts', 'is_null', 'json'),
								field('face', 'is_null', 'vector'),
								field('$search', 'search', 'text'),
								field('$similar', 'similar', 'text')
							]
						})
				})
			);
			const v = yield* browser(() =>
				show(
					{
						part: 'table',
						view: Table,
						props: {
							of: 'jobs',
							columns: ['title'],
							initial_filter: { window: { contains: '2026-10-29' } }
						},
						fuselage: s.fuselage,
						catalog: cat
					},
					'/'
				)
			);
			const chip = () => textOf(element<HTMLElement>(document, '[data-filter-chip]'));
			const before = chip();
			assert.match(before, /window in force on/i);
			element<HTMLElement>(document, '[data-view-trigger]').click();
			yield* browser(settle);
			assert.equal(chip(), before, 'one wording before and after the catalogue loads');
			element<HTMLDetailsElement>(document, '[data-view-details]').open = true;
			const where = s.last().where;
			assert.equal(document.querySelector('[role=combobox][aria-label="Compare with"]'), null);
			element<HTMLElement>(document, '[data-compare-with]').click();
			yield* browser(settle);
			assert.ok(element<HTMLElement>(document, '[role=combobox][aria-label="Compare with"]'));
			element<HTMLElement>(document, '[data-compare-with]').click();
			yield* browser(settle);
			element<HTMLElement>(document, '[data-filter-rows] > [data-add-filter]').click();
			yield* browser(settle);
			element<HTMLElement>(document, '[data-add-condition]').click();
			yield* browser(settle);
			const pickers = document.querySelectorAll<HTMLElement>('[data-field-picker]');
			required(pickers[pickers.length - 1]).click();
			flushSync();
			const list = element<HTMLElement>(document, '[data-field-list]');
			const paths = [...list.querySelectorAll<HTMLElement>('[data-path]')].map(
				(b) => b.dataset['path']
			);
			assert.ok(paths.includes('title') && paths.includes('window'), paths.join());
			for (const hidden of ['meta', 'facts', 'face', '$search', '$similar'])
				assert.ok(!paths.includes(hidden), `${hidden} is not offered: ${paths.join()}`);
			assert.match(
				textOf(element<HTMLElement>(list, '[data-path=lines]')).trim(),
				/^lines related records$/i
			);
			element<HTMLElement>(list, '[data-path=title]').click();
			yield* browser(settle);
			assert.equal(
				document.querySelectorAll('[data-filter-chip]').length,
				1,
				'no chip for a row without a value'
			);
			assert.equal(textOf(element<HTMLElement>(document, '[data-view-count]')), '1');
			assert.deepEqual(s.last().where, where, 'the incomplete row is not sent');
			yield* browser(v.done);
		})
);

it.effect(
	'filter describe shows live progression in place and toggles the step timeline from the applied label',
	() =>
		Effect.gen(function* () {
			let pushStep:
				| ((step: {
						id: string;
						label: string;
						detail?: string;
						status: 'running' | 'done' | 'error';
				  }) => void)
				| undefined;
			let finish!: (value: {
				where?: Json;
				steps?: readonly {
					id: string;
					label: string;
					detail?: string;
					status: 'running' | 'done' | 'error';
				}[];
			}) => void;
			const s = yield* browser(() =>
				scripted({
					describe: (_model, _text, _fields, onStep) => {
						pushStep = onStep;
						return Effect.callback((resume) => {
							finish = (value) => resume(Effect.succeed(value));
						});
					}
				})
			);
			const v = yield* browser(() =>
				show(
					{
						part: 'table',
						view: Table,
						props: { of: 'jobs', columns: ['title', 'hours'] },
						fuselage: s.fuselage,
						catalog
					},
					'/'
				)
			);
			element<HTMLElement>(document, '[data-view-trigger]').click();
			flushSync();
			const input = element<HTMLInputElement>(document, '[data-describe] input');
			input.value = 'done by chloe';
			input.dispatchEvent(new Event('input', { bubbles: true }));
			flushSync();
			element<HTMLButtonElement>(document, '[data-describe] button[type="button"]').click();
			yield* browser(settle);
			assert.match(textOf(element<HTMLElement>(document, '[data-view-loading]')), /applying/i);

			pushStep?.({
				id: 'l1',
				label: 'Looking up Members matching “chloe”…',
				status: 'running'
			});
			flushSync();
			assert.match(
				textOf(element<HTMLElement>(document, '[data-view-progress]')),
				/Looking up Members matching “chloe”…/
			);

			pushStep?.({
				id: 'l1',
				label: 'Found 1 Members match for “chloe”',
				status: 'done'
			});
			pushStep?.({
				id: 'e1',
				label: 'Building filter rules…',
				status: 'running'
			});
			flushSync();
			assert.match(
				textOf(element<HTMLElement>(document, '[data-view-progress]')),
				/Building filter rules…/
			);

			finish({
				where: { status: { eq: 'done' } },
				steps: [
					{ id: 'l1', label: 'Found 1 Members match for “chloe”', status: 'done' },
					{ id: 'e1', label: 'Built filter rules', status: 'done' },
					{ id: 's1', label: 'Verified filter', status: 'done' }
				]
			});
			yield* browser(settle);

			const applied = element<HTMLButtonElement>(document, '[data-view-applied]');
			assert.match(textOf(applied), /Filter and sort applied/);
			assert.equal(document.querySelector('[data-view-timeline]'), null);

			applied.click();
			flushSync();
			const items = [...document.querySelectorAll<HTMLElement>('[data-view-timeline] li')].map(
				(li) => textOf(li).trim()
			);
			assert.deepEqual(items, [
				'Found 1 Members match for “chloe”',
				'Built filter rules',
				'Verified filter'
			]);

			applied.click();
			flushSync();
			assert.equal(document.querySelector('[data-view-timeline]'), null);
			yield* browser(v.done);
		})
);

it.live('ViewPopover: Group by selector persists ?<key>.group= in URL and restores on reload', () =>
	Effect.gen(function* () {
		const s = yield* browser(() => scripted());
		let v = yield* browser(() =>
			show(
				{
					part: 'table',
					view: Table,
					props: { of: 'jobs', columns: ['title', 'status'] },
					fuselage: s.fuselage,
					catalog
				},
				'/'
			)
		);
		assert.equal(v.target.querySelector('[data-group-header]'), null);
		element<HTMLElement>(document, '[data-view-trigger]').click();
		yield* browser(settle);
		const groupTrigger = element<HTMLButtonElement>(document, '[data-group-by] [role="combobox"]');
		groupTrigger.click();
		yield* browser(settle);
		element<HTMLButtonElement>(document, '[role="option"][data-value="status"] button').click();
		yield* browser(settle);
		assert.equal(new URLSearchParams(location.search).get('jobs.group'), 'status');
		assert.ok(v.target.querySelector('[data-group-header="done"]'));
		const url = location.pathname + location.search;
		yield* browser(v.done);

		// Reload with ?jobs.group=status preserves grouping
		v = yield* browser(() =>
			show(
				{
					part: 'table',
					view: Table,
					props: { of: 'jobs', columns: ['title', 'status'] },
					fuselage: s.fuselage,
					catalog
				},
				url
			)
		);
		assert.ok(v.target.querySelector('[data-group-header="done"]'));

		// Clearing via Clear all deletes ?jobs.group= and ungroups
		element<HTMLElement>(document, '[data-view-trigger]').click();
		yield* browser(settle);
		element<HTMLElement>(document, '[data-clear]').click();
		yield* browser(settle);
		assert.equal(new URLSearchParams(location.search).get('jobs.group'), null);
		assert.equal(v.target.querySelector('[data-group-header]'), null);
		yield* browser(v.done);
	})
);

it.live(
	'Table column header filter (▼) filters a column directly without triggering sort, shows active state, and clears cleanly',
	() =>
		Effect.gen(function* () {
			yield* browser(() => import('../src/filter/ColumnFilterPanel.svelte'));
			const s = yield* browser(() => scripted());
			const v = yield* browser(() =>
				show(
					{
						part: 'table',
						view: Table,
						props: { of: 'jobs', columns: ['title', 'hours', 'status'] },
						fuselage: s.fuselage,
						catalog
					},
					'/'
				)
			);
			const trigger = element<HTMLButtonElement>(v.target, '[data-column-filter="title"]');
			assert.equal(trigger.getAttribute('data-active'), null);
			trigger.click();
			yield* browser(settle);
			// Clicking the header filter button does not sort the column
			assert.equal(
				element<HTMLElement>(v.target, 'th[data-column="title"]').getAttribute('data-sort-dir'),
				null
			);
			const panel = element<HTMLElement>(document, '[data-column-filter-panel="title"]');
			const input = element<HTMLInputElement>(panel, '[data-value] input');
			input.value = 'pipe';
			input.dispatchEvent(new Event('input', { bubbles: true }));
			yield* browser(settle);
			assert.equal(trigger.getAttribute('data-active'), 'true');
			assert.deepEqual(s.last().where, { title: { like: '%pipe%' } });

			element<HTMLButtonElement>(panel, '[data-column-filter-clear]').click();
			yield* browser(settle);
			assert.equal(trigger.getAttribute('data-active'), null);
			assert.equal(new URLSearchParams(location.search).get('jobs.where'), '{}');
			yield* browser(v.done);
		})
);

it.live(
	'FilterPanel: entering a bare field name opens a condition row for that field without failing describe',
	() =>
		Effect.gen(function* () {
			let describeCalls = 0;
			const s = yield* browser(() =>
				scripted({
					describe: () => {
						describeCalls++;
						return Effect.fail(new Error('should not be called for bare field name'));
					}
				})
			);
			const v = yield* browser(() =>
				show(
					{
						part: 'table',
						view: Table,
						props: { of: 'jobs', columns: ['title', 'hours', 'assignee'] },
						fuselage: s.fuselage,
						catalog
					},
					'/'
				)
			);
			element<HTMLElement>(document, '[data-view-trigger]').click();
			yield* browser(settle);
			const input = element<HTMLInputElement>(document, '[data-describe] input');
			input.value = 'Assignee';
			input.dispatchEvent(new Event('input', { bubbles: true }));
			flushSync();
			element<HTMLButtonElement>(document, '[data-describe] button[type="button"]').click();
			yield* browser(settle);
			assert.equal(describeCalls, 0);
			assert.equal(document.querySelector('[data-view-error]'), null);
			assert.equal(element<HTMLDetailsElement>(document, '[data-view-details]').open, true);
			assert.ok(document.querySelector('[data-cond="assignee"]'));
			assert.equal(input.value, '');
			yield* browser(v.done);
		})
);
