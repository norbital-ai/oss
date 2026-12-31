import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { build, catalog_of, compile, read, type SchemaSpec } from '../src/index.ts';
import { label } from '../src/lang/label.ts';

const record_label =
	"(record.title.name != null ? record.title.name : record.working_title) + ' · ' + string(record.academic_year)";
const schema: SchemaSpec = {
	tz: 'UTC',
	currency: null,
	tables: {
		titles: { fields: { name: { kind: 'text' } } },
		plans: {
			fields: {
				title: { kind: 'ref', to: 'titles', optional: true },
				working_title: { kind: 'text' },
				academic_year: { kind: 'int' }
			},
			record_label
		}
	}
};

// An empty reference reads as null; a set one whose record is missing or unseen is no label.
describe('a record label across an optional reference', () => {
	it('evaluates its conditional in the browser', () => {
		const row = { id: 'plan', working_title: 'Draft', academic_year: 2027 };
		expect(label({ ...row, title: { name: 'Algebra' } }, record_label)).toBe('Algebra · 2027');
		expect(label({ ...row, title: null }, record_label)).toBe('Draft · 2027');
		// a key whose record was not read
		expect(label({ ...row, title: 'title' }, record_label)).toBe('plan');
		expect(label(row, record_label)).toBe('plan');
		// a value read through an empty reference is no more text than any other null
		expect(label({ ...row, title: null }, 'record.title.name')).toBe('plan');
		expect(label({ ...row, title: null }, "record.title.name + '!'")).toBe('plan');
	});
	it.effect('is guarded by the key as well as the record, stored and read', () =>
		Effect.gen(function* () {
			const stored = (yield* build(schema)).find((sql) =>
				sql.startsWith('create or replace function "fus_record_label_plans_')
			);
			expect(stored).toContain('$2 AS "title"');
			expect(stored).toContain('CASE WHEN ($2 IS NULL OR label_row.r0 IS NOT NULL) THEN');
			const cat = catalog_of(schema);
			const live = yield* compile(cat, yield* read(cat, 'plans', { all: true }));
			expect(live.sql.text).toMatch(
				/CASE WHEN \((a\d+)\."title" IS NULL OR (a\d+)\.r0 IS NOT NULL\) THEN/
			);
		})
	);
	it.effect('tests the reference itself by its key, in the browser and stored', () =>
		Effect.gen(function* () {
			const tested = 'record.title != null ? record.title.name : record.working_title';
			const row = { id: 'plan', working_title: 'Draft' };
			expect(label({ ...row, title: { name: 'Algebra' } }, tested)).toBe('Algebra');
			expect(label({ ...row, title: null }, tested)).toBe('Draft');
			const objects = yield* build({
				...schema,
				tables: {
					titles: { fields: { name: { kind: 'text' } } },
					plans: {
						fields: {
							title: { kind: 'ref', to: 'titles', optional: true },
							working_title: { kind: 'text' }
						},
						record_label: tested
					}
				}
			});
			const stored = objects.find((sql) =>
				sql.startsWith('create or replace function "fus_record_label_plans_')
			);
			// the record holds only what is read through the reference: its key is the row's own
			expect(stored).toContain(`jsonb_build_object('title', to_jsonb("title")`);
			expect(stored).toContain(`(label_row.j #> ARRAY['title'])`);
			expect(stored).toContain(`(label_row.r0 #> ARRAY['name'])`);
		})
	);
});
