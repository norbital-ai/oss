// Unit tests for @norbital-ai/ui/logs helpers and local filter enum/instant support.
import { describe, expect, it } from 'vitest';
import {
	densityBuckets,
	entriesToCsv,
	entriesToJsonl,
	formatLogTime,
	type LogViewerEntry
} from '../src/logs/logs.js';
import { localFilterFields, matches } from '../src/filter/local.js';
import type { Node } from '../src/filter/node.js';

const sample: readonly LogViewerEntry[] = [
	{
		id: '1',
		at: '2026-11-28T10:00:00.123Z',
		level: 'info',
		source: 'worker',
		event: 'run.started',
		message: 'Started "nightly", batch 1'
	},
	{
		id: '2',
		at: '2026-11-28T10:02:00.000Z',
		level: 'warn',
		source: 'crm',
		event: 'sync.retry',
		message: 'Retrying after 429'
	},
	{
		id: '3',
		at: '2026-11-28T10:05:00.500Z',
		level: 'error',
		source: 'crm',
		event: 'sync.failed',
		message: 'Upstream 500'
	}
];

describe('@norbital-ai/ui/logs utilities', () => {
	it('serializes JSONL and RFC-4180 escaped CSV', () => {
		const jsonl = entriesToJsonl(sample).split('\n');
		expect(jsonl).toHaveLength(3);
		expect(JSON.parse(jsonl[0] ?? '{}')).toMatchObject({
			id: '1',
			level: 'info',
			event: 'run.started'
		});

		const csv = entriesToCsv(sample, [
			{ key: 'source', label: 'Source' },
			{ key: 'event', label: 'Event' }
		]).split('\n');
		expect(csv[0]).toBe('time,level,source,event,message');
		expect(csv[1]).toContain('"Started ""nightly"", batch 1"');
	});

	it('computes client-side density buckets with warn and error counts', () => {
		const buckets = densityBuckets(sample, 5);
		expect(buckets).toHaveLength(5);
		expect(buckets.reduce((sum, b) => sum + b.total, 0)).toBe(3);
		expect(buckets.reduce((sum, b) => sum + b.warn, 0)).toBe(1);
		expect(buckets.reduce((sum, b) => sum + b.error, 0)).toBe(1);
		expect(densityBuckets([], 10)).toEqual([]);
	});

	it('formats compact, relative, and UTC timestamps', () => {
		const ts = Date.UTC(2026, 10, 28, 10, 0, 0, 123);
		expect(formatLogTime(ts, 'utc', 'en', ts + 5_000).iso).toBe('2026-11-28T10:00:00.123Z');
		expect(formatLogTime(ts, 'relative', 'en', ts + 5_000).time).toBe('5s ago');
		expect(formatLogTime(ts, 'compact', 'en', ts + 5_000).time).toContain('12');
	});
});

describe('localFilterFields and matches enum/instant support', () => {
	it('exposes enum and instant columns from localFilterFields and evaluates them in matches()', () => {
		const fields = localFilterFields('$logs', {
			label: ['message'],
			fields: {
				level: { kind: 'enum', values: ['info', 'warn', 'error'], label: 'Level' },
				at: { kind: 'instant', label: 'When' }
			}
		});
		expect(fields).toEqual([
			{
				name: 'level',
				label: 'Level',
				kind: 'enum',
				values: ['info', 'warn', 'error'],
				optional: false
			},
			{ name: 'at', label: 'When', kind: 'instant', optional: false }
		]);

		const rows = [
			{ level: 'info', at: '2026-11-28T10:00:00.000Z' },
			{ level: 'warn', at: '2026-11-28T11:00:00.000Z' },
			{ level: 'error', at: '2026-11-28T12:00:00.000Z' }
		];
		const filter = (node: Node) => rows.filter((row) => matches(row, node)).map((r) => r.level);

		expect(
			filter({ t: 'cond', path: 'level', op: 'in', arg: { _tag: 'list', list: ['warn', 'error'] } })
		).toEqual(['warn', 'error']);
		expect(
			filter({ t: 'cond', path: 'level', op: 'ne', arg: { _tag: 'lit', lit: 'info' } })
		).toEqual(['warn', 'error']);
		expect(
			filter({
				t: 'cond',
				path: 'at',
				op: 'during',
				arg: { _tag: 'range', range: ['2026-11-28T10:30:00.000Z', '2026-11-28T12:00:00.001Z'] }
			})
		).toEqual(['warn', 'error']);
		expect(
			filter({
				t: 'cond',
				path: 'at',
				op: 'lt',
				arg: { _tag: 'lit', lit: '2026-11-28T10:30:00.000Z' }
			})
		).toEqual(['info']);
	});
});
