import { describe, expect, it } from 'vitest';
import { impact_lines } from '../src/migration-impact.ts';

describe('what a person reads before a merge', () => {
	it('names every step that wrote rows, the downtime and what a rollback costs, and no bookkeeping', () => {
		expect(
			impact_lines({
				duration_ms: 1400,
				steps: [
					{ id: 'create:column:notes.level', hazard: 'additive', rows: 7, summary: '' },
					{ id: 'create:column:notes.size', hazard: 'additive', rows: 0, summary: '' },
					{ id: 'replace:history:current', hazard: 'additive', rows: 1, summary: '' },
					{ id: 'data:notes.level', hazard: 'data', rows: 3, summary: '' }
				]
			})
		).toEqual([
			'Writes 7 rows (create:column:notes.level)',
			'Writes 3 rows (data:notes.level)',
			'Expected downtime about 1 s (measured on the preview)',
			'Rolling back later would lose anything written after this merge'
		]);
	});

	it('localizes row/rows units through the translator', () => {
		const zh: Record<string, string> = {
			row: '行',
			rows: '行',
			'Drops column {object} — {rows} with a value': '删除列 {object}：{rows}存有数据',
			'Writes {rows} ({id})': '写入 {rows}（{id}）',
			'Expected downtime about {s} s (measured on the preview)':
				'预计停机约 {s} 秒（在预览中测得）',
			'Rolling back later would lose anything written after this merge':
				'之后回滚将丢失此次合并后写入的所有内容'
		};
		expect(
			impact_lines(
				{
					duration_ms: 2000,
					steps: [
						{ id: 'drop:column:contracts.bank', hazard: 'destructive', rows: 1, summary: '' },
						{ id: 'data:notes.level', hazard: 'data', rows: 5, summary: '' }
					]
				},
				(key) => zh[key] ?? key
			)
		).toEqual([
			'删除列 contracts.bank：1 行存有数据',
			'写入 5 行（data:notes.level）',
			'预计停机约 2 秒（在预览中测得）',
			'之后回滚将丢失此次合并后写入的所有内容'
		]);
	});
});
