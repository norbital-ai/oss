// engine/files/parse.ts, pure: a file sync's built-in parsers and which parser an upload is read with.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from '@effect/vitest';
import { csv_of } from '../src/engine/files/csv.ts';
import type { Fields } from '@norbital-ai/store/kind';
import {
	acceptOf,
	parseBuiltin,
	parserFor,
	parsersOf,
	type Parser
} from '../src/engine/files/parse.ts';
import { xlsxOf } from '../src/engine/files/xlsx.ts';

const columns: Fields = {
	person: { kind: 'text' },
	day: { kind: 'date' },
	start: { kind: 'time', optional: true },
	at: { kind: 'instant', optional: true },
	hours: { kind: 'int', optional: true },
	paid: { kind: 'bool', optional: true }
};
const captions = { person: 'Employee', day: 'Date' };
const text = (s: string) => new TextEncoder().encode(s);
const parse = (parser: 'xlsx' | 'csv' | 'tsv' | 'json' | 'ics', bytes: Uint8Array, tz = 'UTC') =>
	parseBuiltin(parser, bytes, columns, { required: ['person', 'day'], captions, tz });

describe('built-in parsers', () => {
	it('xlsx: headers by name or catalogue caption, any case; Excel serials as dates, times and instants; $at is the sheet row', () => {
		const book = xlsxOf([
			['EMPLOYEE', 'date', 'Start', 'at', 'hours', 'Paid', 'ignored'],
			['ann', 46023, 0.375, 46023.5, '8', 'yes', 'x'],
			[null, null],
			['bob', '2026-01-03', null, null, 7, false]
		]);
		expect(parse('xlsx', book, 'Asia/Singapore')).toEqual({
			records: [
				{
					person: 'ann',
					day: '2026-01-01',
					start: '09:00',
					at: '2026-01-01T04:00:00.000Z',
					hours: 8,
					paid: true,
					$at: 2
				},
				{ person: 'bob', day: '2026-01-03', hours: 7, paid: false, $at: 4 }
			],
			findings: []
		});
	});

	it('xlsx: a cell formatted as a date, a time or both reaches a text column as a person writes it; a plain number stays', () => {
		// a workbook as a spreadsheet program saves it: each dated cell is a serial whose style names its number format
		const book = new Uint8Array(
			readFileSync(new URL('./fixtures/files/clock.xlsx', import.meta.url))
		);
		const fields: Fields = {
			at: { kind: 'text' },
			start: { kind: 'text' },
			day: { kind: 'text' },
			typed: { kind: 'text' },
			written: { kind: 'text' },
			elapsed: { kind: 'text' },
			amount: { kind: 'text' },
			when: { kind: 'instant', optional: true },
			on: { kind: 'date', optional: true }
		};
		expect(parseBuiltin('xlsx', book, fields, { required: [], tz: 'Asia/Singapore' })).toEqual({
			records: [
				{
					at: '2026-03-26 22:00', // yyyy-mm-dd hh:mm
					start: '08:00', // h:mm
					day: '2026-03-26', // mm-dd-yy
					typed: '8',
					written: '08:00',
					elapsed: '08:00', // [h]:mm:ss
					amount: '1234.5', // #,##0.00 "days";[Red]-#,##0.00
					// a typed column reads the same cell as before
					when: '2026-03-26T14:00:00.000Z',
					on: '2026-03-26',
					$at: 2
				},
				{
					at: '2026-03-27 06:30', // m/d/yy h:mm
					start: '17:45', // h:mm:ss AM/PM of 17:45:20, to the minute as a `time` column reads it
					day: '2026-03-27', // yyyy"年"m"月"d"日"
					typed: '0.5', // 0.00
					written: '2026-03-27 06:30',
					amount: '46107', // 0
					$at: 3
				}
			],
			findings: []
		});
	});

	it('a sheet without a required column is refused at the header row, by its name', () => {
		expect(parse('xlsx', xlsxOf([['Employee', 'hours']]))).toEqual({
			records: [],
			findings: [
				{ at: 1, field: 'day', message: 'The file has no such column.', severity: 'refuse' }
			]
		});
	});

	it('csv: the delimiter and the encoding are detected', () => {
		const semicolons = csv_of(
			[
				['Employee', 'Date', 'hours'],
				['Zoë', '2026-01-02', '6']
			],
			';'
		);
		const latin1 = new Uint8Array([...text('Employee,Date\nJos'), 0xe9, ...text(',2026-01-05\n')]);
		const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...text('Employee,Date\r\nann,2026-01-01\r\n')]);
		expect(parse('csv', text(semicolons)).records).toEqual([
			{ person: 'Zoë', day: '2026-01-02', hours: 6, $at: 2 }
		]);
		expect(parse('csv', latin1).records).toEqual([{ person: 'José', day: '2026-01-05', $at: 2 }]);
		expect(parse('csv', bom).records).toEqual([{ person: 'ann', day: '2026-01-01', $at: 2 }]);
	});

	it('tsv: tabs, a comma kept in its cell', () => {
		expect(parse('tsv', text('Employee\tDate\nann, jr\t2026-01-01\n')).records).toEqual([
			{ person: 'ann, jr', day: '2026-01-01', $at: 2 }
		]);
	});

	it('json: an array of records or { records }, keys by name or caption; a non-record is refused at its place', () => {
		expect(
			parse('json', text(JSON.stringify([{ Employee: 'ann', day: '2026-01-01', x: 1 }])))
		).toEqual({
			records: [{ person: 'ann', day: '2026-01-01', $at: 1 }],
			findings: []
		});
		expect(parse('json', text(JSON.stringify({ records: [{ person: 'bob' }, 3] })))).toEqual({
			records: [{ person: 'bob', $at: 1 }],
			findings: [{ at: 2, message: 'This is not a record.', severity: 'refuse' }]
		});
		expect(parse('json', text('{"rows": []}')).findings).toEqual([
			{ at: 0, message: expect.stringContaining('list of records'), severity: 'refuse' }
		]);
	});

	it('ics: each VEVENT is a record at its BEGIN line; folded lines, all-day dates, UTC, TZID and floating times; alarms skipped', () => {
		const ics = [
			'BEGIN:VCALENDAR',
			'BEGIN:VEVENT',
			'UID:1',
			'SUMMARY:Stand-up\\, daily',
			' and long',
			'DTSTART;VALUE=DATE:20260105',
			'BEGIN:VALARM',
			'SUMMARY:alarm',
			'END:VALARM',
			'END:VEVENT',
			'BEGIN:VEVENT',
			'UID:2',
			'DTSTART;TZID=Asia/Singapore:20260106T090000',
			'DTEND:20260106T020000Z',
			'END:VEVENT',
			'BEGIN:VEVENT',
			'UID:3',
			'DTSTART:20260107T090000',
			'END:VEVENT',
			'END:VCALENDAR'
		].join('\r\n');
		const cal: Fields = {
			uid: { kind: 'text' },
			summary: { kind: 'text', optional: true },
			dtstart: { kind: 'text' },
			dtend: { kind: 'instant', optional: true }
		};
		expect(parseBuiltin('ics', text(ics), cal, { required: [], tz: 'Europe/London' })).toEqual({
			records: [
				{ uid: '1', summary: 'Stand-up, dailyand long', dtstart: '2026-01-05', $at: 2 },
				{
					uid: '2',
					dtstart: '2026-01-06T01:00:00.000Z',
					dtend: '2026-01-06T02:00:00.000Z',
					$at: 11
				},
				{ uid: '3', dtstart: '2026-01-07T09:00:00.000Z', $at: 16 }
			],
			findings: []
		});
	});

	it('raw field names win caption collisions and remain the fallback without a catalogue caption', () => {
		const fields: Fields = {
			employee: { kind: 'text' },
			person: { kind: 'text' },
			work_day: { kind: 'date' }
		};
		expect(
			parseBuiltin('csv', text('employee,work_day\nann,2026-01-02\n'), fields, {
				required: ['employee', 'work_day'],
				tz: 'UTC',
				captions: { employee: 'Personne', person: 'employee' }
			})
		).toEqual({
			records: [{ employee: 'ann', work_day: '2026-01-02', $at: 2 }],
			findings: []
		});
		expect(
			parseBuiltin('csv', text('Personne,person,work_day\nann,bob,2026-01-02\n'), fields, {
				required: ['employee', 'person', 'work_day'],
				tz: 'UTC',
				captions: { employee: 'Personne', person: 'employee' }
			})
		).toEqual({
			records: [{ employee: 'ann', person: 'bob', work_day: '2026-01-02', $at: 2 }],
			findings: []
		});
	});

	it('a file that is no such format is one refusal at 0, the file as a whole', () => {
		expect(parse('xlsx', text('not a zip'))).toEqual({
			records: [],
			findings: [
				{ at: 0, message: expect.stringContaining('not a readable xlsx file'), severity: 'refuse' }
			]
		});
		expect(parse('json', text('{')).findings).toEqual([
			{ at: 0, message: 'The file is not JSON.', severity: 'refuse' }
		]);
	});
});

describe('which parser an upload is read with', () => {
	const parsers: readonly Parser[] = [
		'xlsx',
		'csv',
		{ type: 'application/vnd.ms-excel', extensions: ['.ofx'] }
	];
	it('by extension first (a browser may send a wrong type), then by media type; nothing else', () => {
		expect(parserFor(parsers, 'Roster.CSV', 'application/vnd.ms-excel')).toBe('csv');
		expect(parserFor(parsers, 'bank.ofx', '')).toEqual(parsers[2]);
		expect(parserFor(parsers, 'upload', 'text/csv; charset=utf-8')).toBe('csv');
		expect(parserFor(parsers, 'events.ics', 'text/calendar')).toBeUndefined();
	});
	it("a sync's accept list is its parsers' extensions and types; no parser list is xlsx and csv", () => {
		expect(acceptOf(parsers)).toBe(
			'.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.csv,text/csv,.ofx,application/vnd.ms-excel'
		);
		expect(parsersOf({})).toEqual(['xlsx', 'csv']);
	});
});
