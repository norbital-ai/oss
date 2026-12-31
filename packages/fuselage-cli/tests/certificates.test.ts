// What the build's certificates refuse, where the verdict is a function of what PostgreSQL answered: a plan, and what a
// migration file left of the rows held before it.
import { describe, expect, it } from 'vitest';
import type { Json } from '@norbital-ai/store';
import { refusals, type Found } from '../src/compiler/migration-rows.ts';
import { ASSUMED_ROWS, unintended } from '../src/compiler/plans.ts';

describe('the plan certificate', () => {
	const scan = (type: string, table: string, rows: number): { readonly [key: string]: Json } => ({
		'Node Type': type,
		'Relation Name': table,
		'Plan Rows': rows
	});
	const plan = (...plans: Json[]): Json => [
		{ Plan: { 'Node Type': 'Result', 'Plan Rows': 1, Plans: plans } }
	];

	it('refuses a table reached by key that is read whole', () => {
		const keyed = new Set(['lines']);
		expect(unintended(plan(scan('Seq Scan', 'lines', 12)), keyed)).toEqual([
			"reads most of 'lines', which the statement reaches by key"
		]);
		// an index walked for most of the table reads it whole all the same
		expect(unintended(plan(scan('Index Scan', 'lines', ASSUMED_ROWS / 2)), keyed)).toHaveLength(1);
		expect(unintended(plan(scan('Index Scan', 'lines', 5_000)), keyed)).toEqual([]);
	});

	it('holds no table the statement reads by condition to that', () => {
		expect(unintended(plan(scan('Seq Scan', 'orders', ASSUMED_ROWS)), new Set(['lines']))).toEqual(
			[]
		);
	});

	it('refuses a set read again for every row it tests', () => {
		const tested = (filter: string) =>
			plan({
				...scan('Index Scan', 'orders', 500),
				Filter: filter,
				Plans: [
					{
						'Node Type': 'CTE Scan',
						'Parent Relationship': 'SubPlan',
						'Subplan Name': 'SubPlan any_1',
						'CTE Name': '$h1',
						'Plan Rows': 10
					}
				]
			});
		expect(unintended(tested('(ANY (owner = (hashed SubPlan any_1).col1))'), new Set())).toEqual(
			[]
		);
		expect(unintended(tested('(ANY (owner = (SubPlan any_1).col1))'), new Set())).toEqual([
			'reads the set $h1 again for every row it tests'
		]);
	});
});

describe('the migration certificate', () => {
	const file = (sql: string) => ({ name: '0002_schema.sql', sql });
	const gone: Found = { kind: 'rows', table: 'lines', n: 2 };
	const changed = (was: string, now = was): Found => ({
		kind: 'column',
		table: 'orders',
		was,
		now,
		n: 2,
		one: '"a" became "b"'
	});

	it('refuses rows removed from a table no accepted step names', () => {
		const sql = '-- step data:tidy (data)\ndelete from "lines";';
		expect(refusals(file(sql), [gone], [])).toHaveLength(1);
		// a step that names the table and is not accepted accepts nothing
		expect(
			refusals(file('-- step data:lines.kept (data)\ndelete from "lines";'), [gone], [])
		).toHaveLength(1);
	});

	it('lets rows go where an accepted data step names their table, or one their rows go with', () => {
		const accepted = (id: string, kind = 'data') =>
			file(`-- step ${id} (${kind})\n-- accept: ${id}\ndelete from "orders";`);
		expect(refusals(accepted('data:lines'), [gone], [])).toEqual([]);
		const cascade = [{ child: 'lines', parent: 'orders' }];
		expect(refusals(accepted('data:orders.prune'), [gone], cascade)).toEqual([]);
		expect(refusals(accepted('data:orders.prune'), [gone], [])).toHaveLength(1);
		// a name that only begins alike is another table's, and an accepted column drop says nothing of rows
		expect(refusals(accepted('data:lines_archive'), [gone], [])).toHaveLength(1);
		expect(refusals(accepted('drop:column:lines.note', 'destructive'), [gone], [])).toHaveLength(1);
	});

	it('refuses a changed column only where no step but a rename names its table and it', () => {
		const fill =
			'-- step create:backfill:orders.total (backfill)\nupdate "orders" set "total" = 0;';
		expect(refusals(file(fill), [changed('total')], [])).toEqual([]);
		expect(refusals(file(fill), [changed('note')], [])).toHaveLength(1);
		// a hand-written step need not quote its names
		const plain = '-- step data:orders.total (data)\nupdate orders set total = total * 100;';
		expect(refusals(file(plain), [changed('total')], [])).toEqual([]);
		// another table's column of the same name, or a comment, names nothing
		const other = '-- step data:lines.total (data)\nupdate "lines" set "total" = 0;';
		expect(refusals(file(other), [changed('total')], [])).toHaveLength(1);
		const comment = '-- step data:orders.x (data)\n-- "orders" "note"\nselect 1;';
		expect(refusals(file(comment), [changed('note')], [])).toHaveLength(1);
		const rename =
			'-- step rename:column:orders.note (rename)\nalter table "orders" rename column "note" to "remark";';
		expect(refusals(file(rename), [changed('note', 'remark')], [])).toHaveLength(1);
		// the engine's own stamps move with any update
		expect(refusals(file(fill), [changed('revision'), changed('updated_at')], [])).toEqual([]);
	});
});
