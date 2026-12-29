// Hostile inputs through the page protocol (`/__fuselage/act`, `/__fuselage/q`): each is either stored and read back
// equal, or refused with a typed failure. Never a defect, a database error text, a silent change or a partial write.
// A case is one line of a table; the invariant is checked generically.
import { expect, layer } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { randomUUID } from 'node:crypto';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { split_model } from '../src/decl/model-data.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { manifest as base, NOW } from './write-fixture.ts';

const COLUMNS = [
	'title',
	'note',
	'short',
	'tags',
	'qty',
	'ratio',
	'price',
	'cur',
	'flag',
	'day',
	'at',
	'clock',
	'span',
	'slot',
	'level',
	'levels',
	'blob',
	'owner'
];
const things = split_model('things', {
	description: 'Things',
	record_label: 'record.title',
	fields: {
		title: { kind: 'text' },
		note: { kind: 'text', optional: true },
		short: { kind: 'text', max: 5, optional: true },
		tags: { kind: 'text', many: true, optional: true },
		qty: { kind: 'int', optional: true },
		ratio: { kind: 'decimal', scale: 2, optional: true },
		price: { kind: 'money', currency: 'USD', optional: true },
		cur: { kind: 'currency', optional: true },
		flag: { kind: 'bool', optional: true },
		day: { kind: 'date', optional: true },
		at: { kind: 'instant', optional: true },
		clock: { kind: 'time', optional: true },
		span: { kind: 'period', of: 'date', optional: true },
		slot: { kind: 'period', of: 'instant', optional: true },
		level: { kind: 'enum', values: ['low', 'high'], optional: true },
		levels: { kind: 'enum', values: ['low', 'high'], many: true, optional: true },
		blob: { kind: 'json', optional: true },
		owner: { kind: 'ref', to: 'owners', optional: true },
		shout: { kind: 'text', computed: "title + '!'" }
	},
	indexes: { find: { text: ['title', 'note'] } },
	queries: { default: { fields: 'all', parts: { fields: 'all' } } },
	create: { fields: COLUMNS, parts: { fields: ['label'] } },
	update: { fields: COLUMNS, parts: { fields: ['label'] } },
	delete: {}
});
const owners = split_model('owners', {
	description: 'Owners',
	record_label: 'record.name',
	fields: { name: { kind: 'text' } },
	queries: { default: { fields: 'all' } },
	create: { fields: ['name'] }
});
const parts = split_model('parts', {
	description: 'Parts',
	record_label: 'record.label',
	fields: {
		label: { kind: 'text' },
		thing: { kind: 'ref', to: 'things', owned: true, inverse: 'parts' }
	},
	queries: { default: { fields: 'all' } }
});
const split = { things, owners, parts };
const manifest: EngineManifest = {
	...base,
	models: { things: things.model, owners: owners.model, parts: parts.model },
	relationships: { ...things.relationships, ...owners.relationships, ...parts.relationships },
	exposures: Object.fromEntries(
		Object.entries(split).flatMap(([name, part]) =>
			part.exposure === undefined ? [] : [[name, part.exposure]]
		)
	),
	policies: {}
};

// ── the wire ──
const WireError = Schema.Struct({
	error: Schema.Struct({ code: Schema.String, message: Schema.String })
});
const Outcome = Schema.Struct({
	outcome: Schema.Struct({
		kind: Schema.String,
		code: Schema.optionalKey(Schema.String),
		message: Schema.optionalKey(Schema.String),
		records: Schema.optionalKey(
			Schema.Array(Schema.Struct({ model: Schema.String, id: Schema.String }))
		)
	})
});
const Rows = Schema.Struct({
	answers: Schema.Tuple([
		Schema.Struct({ rows: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) })
	])
});
/** Codes that say "the engine failed", not "your input is refused". */
const INTERNAL = new Set([
	'internal',
	'bug',
	'unknown',
	'corrupt',
	'bad_answer',
	'contract',
	'busy',
	'schema'
]);
/** Text only a leaked database error or a stack carries. */
const LEAK =
	/postgres|pglite|sqlstate|syntax error|invalid byte sequence|invalid input syntax|violates|relation "|column "|\bat \S+\.ts:\d+|out of range for type|unsupported unicode/i;
/**
 * A hostile request answers within this, on a loaded machine too: the widest value here (100k JSON keys, 1.5 MB) takes
 * 2 to 3 s of linear work, a third of it the kit's in-memory audit store.
 */
const SLOW_MS = 10_000;

const j = (value: unknown) => JSON.stringify(value);
/** Equal as JSON values: `-0` apart from `0`, an own `__proto__` key a key, keys in any order (jsonb reorders them). */
const same = (a: unknown, b: unknown): boolean => {
	if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null)
		return Object.is(a, b);
	const keys = Object.keys(a);
	return (
		Array.isArray(a) === Array.isArray(b) &&
		keys.length === Object.keys(b).length &&
		keys.every((key) => Object.hasOwn(b, key) && same(Reflect.get(a, key), Reflect.get(b, key)))
	);
};
const ID = '0199a000-0000-7000-8000-00000000aaaa';
const deep = (n: number) => '['.repeat(n) + ']'.repeat(n);

// ── the cases: [what, field, the value as JSON text, what a read answers when the contract canonicalizes it] ──
type Case = readonly [what: string, field: string, json: string, reads?: string];
const text = (what: string, value: string): Case => [what, 'note', j(value)];
const STRINGS: readonly (readonly [string, string])[] = [
	['empty', ''],
	['whitespace only', ' \t\n '],
	['leading and trailing spaces', '  padded  '],
	['1 MB', 'x'.repeat(1 << 20)],
	['NUL', 'a\u0000b'],
	['lone high surrogate', 'a\uD800b'],
	['lone low surrogate', 'a\uDC00b'],
	['unpaired combining marks', '́̂̃'],
	['decomposed e-acute (no NFC)', 'é'],
	['RTL override', '‮evil‬'],
	['zero-width chars', 'a​‌‍﻿b'],
	['emoji ZWJ sequence', '👩‍👩‍👧‍👦🏳️‍🌈'],
	['newlines and tabs', 'a\r\nb\tc\rd\n'],
	['sql fragment', "'; drop table things; --"],
	['like wildcards', '100%_\\'],
	['html', '<script>alert(1)</script><img src=x onerror=alert(1)>'],
	['json-looking', '{"a":[1,null]}'],
	['long single word', 'w'.repeat(20_000)],
	['numeric text', '42'],
	['backslash escapes', '\\u0000 \\n \\'],
	['non-characters', '￾￿'],
	['line separators', '  ']
];
const WRITES: readonly Case[] = [
	...STRINGS.map(([what, value]) => text(`text: ${what}`, value)),
	['text: a number', 'note', '42'],
	['text: a boolean', 'note', 'true'],
	['text: an object', 'note', '{}'],
	['text: a list', 'note', '["a"]'],
	['text max: over the cap', 'short', j('123456')],
	['text max: astral characters at the cap', 'short', j('👍👍👍👍👍')],
	['text list: empty', 'tags', '[]'],
	['text list: duplicates', 'tags', j(['a', 'a'])],
	['text list: a NUL item', 'tags', j(['a\u0000'])],
	['text list: a lone surrogate item', 'tags', j(['\uD800'])],
	['text list: a number item', 'tags', '["a", 1]'],
	['text list: a null item', 'tags', '["a", null]'],
	['text list: a scalar', 'tags', j('a')],
	['text list: 10,000 items', 'tags', j(Array.from({ length: 10_000 }, (_, i) => `t${i}`))],

	['int: zero', 'qty', '0'],
	['int: negative zero', 'qty', '-0'],
	['int: overflowing literal (Infinity)', 'qty', '1e999'],
	['int: -Infinity', 'qty', '-1e999'],
	['int: 1e308', 'qty', '1e308'],
	['int: 5e-324', 'qty', '5e-324'],
	['int: 2**53 + 1', 'qty', '9007199254740993'],
	['int: 2**53 - 1', 'qty', '9007199254740991'],
	['int: -2**63', 'qty', '-9223372036854775808'],
	['int: 2**31', 'qty', '2147483648'],
	['int: a fraction', 'qty', '0.30000000000000004'],
	['int: 1.0', 'qty', '1.0', '1'],
	['int: numeric text', 'qty', j('7')],
	['int: empty text', 'qty', j('')],
	['int: a boolean', 'qty', 'true'],
	['int: a list', 'qty', '[1]'],

	['decimal: text', 'ratio', j('1.25')],
	['decimal: a number', 'ratio', '1.25', j('1.25')],
	['decimal: negative zero text', 'ratio', j('-0.00'), j('0.00')],
	['decimal: negative zero', 'ratio', '-0', j('0')],
	['decimal: 0.1 + 0.2', 'ratio', '0.30000000000000004'],
	['decimal: more places than the scale', 'ratio', j('1.005')],
	['decimal: fewer places than the scale', 'ratio', j('1.5')],
	['decimal: 40 digits', 'ratio', j('1234567890123456789012345678901234567890.12')],
	['decimal: 40 fraction digits', 'ratio', j('0.1234567890123456789012345678901234567890')],
	['decimal: exponent text', 'ratio', j('1e2')],
	['decimal: NaN text', 'ratio', j('NaN')],
	['decimal: Infinity text', 'ratio', j('Infinity')],
	['decimal: Infinity', 'ratio', '1e999'],
	['decimal: 1e308', 'ratio', '1e308', j('1' + '0'.repeat(308))],
	['decimal: 5e-324', 'ratio', '5e-324'],
	['decimal: 2**53 + 1', 'ratio', '9007199254740993', j('9007199254740992')],
	['decimal: hex text', 'ratio', j('0x10')],
	['decimal: padded text', 'ratio', j(' 1.25 ')],
	['decimal: plus sign', 'ratio', j('+1.25')],
	['decimal: leading zeros', 'ratio', j('001.25'), j('1.25')],
	['decimal: grouped text', 'ratio', j('1,000.00')],
	['decimal: empty text', 'ratio', j('')],
	['decimal: a boolean', 'ratio', 'true'],
	['decimal: full-width digits', 'ratio', j('１.２５')],

	['money: text', 'price', j('10.50')],
	['money: negative', 'price', j('-10.50')],
	['money: more places than the currency', 'price', j('10.505')],
	['money: fewer places than the currency', 'price', j('10.5')],
	['money: huge', 'price', j('9'.repeat(40) + '.99')],
	['money: a number', 'price', '10.5', j('10.5')],
	['money: an object with a currency', 'price', j({ amount: '10.50', currency: 'USD' })],
	['money: with a symbol', 'price', j('$10.50')],
	['currency: a code', 'cur', j('SGD')],
	['currency: unknown code', 'cur', j('ZZZ')],
	['currency: lower case', 'cur', j('usd')],
	['currency: empty', 'cur', j('')],
	['currency: too long', 'cur', j('DOLLARS')],

	['bool: true', 'flag', 'true'],
	['bool: text', 'flag', j('true')],
	['bool: a number', 'flag', '1'],
	['bool: a list', 'flag', '[]'],

	['date: ordinary', 'day', j('2026-02-28')],
	['date: year zero', 'day', j('0000-01-01')],
	['date: year 9999', 'day', j('9999-12-31')],
	['date: February 30', 'day', j('2026-02-30')],
	['date: month 13', 'day', j('2026-13-01')],
	['date: February 29, not a leap year', 'day', j('2026-02-29')],
	['date: with a time', 'day', j('2026-02-28T10:00:00Z')],
	['date: slashes', 'day', j('2026/02/28')],
	['date: unpadded', 'day', j('2026-2-8')],
	['date: five-digit year', 'day', j('10000-01-01')],
	['date: negative year', 'day', j('-0001-01-01')],
	['date: an epoch number', 'day', '1767225600'],
	['date: empty', 'day', j('')],
	['date: padded', 'day', j(' 2026-02-28 ')],

	['instant: UTC millis', 'at', j('2026-02-28T10:00:00.000Z')],
	['instant: UTC seconds', 'at', j('2026-02-28T10:00:00Z'), j('2026-02-28T10:00:00.000Z')],
	['instant: an offset', 'at', j('2026-02-28T10:00:00+08:00'), j('2026-02-28T02:00:00.000Z')],
	['instant: microseconds', 'at', j('2026-02-28T10:00:00.123456Z'), j('2026-02-28T10:00:00.123Z')],
	[
		'instant: nanoseconds',
		'at',
		j('2026-02-28T10:00:00.123456789Z'),
		j('2026-02-28T10:00:00.123Z')
	],
	['instant: a leap second', 'at', j('2016-12-31T23:59:60Z')],
	['instant: no zone', 'at', j('2026-02-28T10:00:00'), j('2026-02-28T10:00:00.000Z')],
	['instant: a space separator', 'at', j('2026-02-28 10:00'), j('2026-02-28T10:00:00.000Z')],
	['instant: a date only', 'at', j('2026-02-28'), j('2026-02-28T00:00:00.000Z')],
	['instant: an RFC 2822 date', 'at', j('Sat, 28 Feb 2026 10:00:00 GMT')],
	['instant: February 30', 'at', j('2026-02-30T10:00:00Z')],
	['instant: prose', 'at', j('Feb 28 2026')],
	['instant: a bare number text', 'at', j('0')],
	['instant: an epoch number', 'at', '1767225600000'],
	['instant: year zero', 'at', j('0000-01-01T00:00:00Z')],
	['instant: year 9999', 'at', j('9999-12-31T23:59:59.999Z')],
	['instant: beyond the Date range', 'at', j('+275760-09-13T00:00:00.001Z')],
	['instant: empty', 'at', j('')],
	['instant: hour 24', 'at', j('2026-02-28T24:00:00Z'), j('2026-03-01T00:00:00.000Z')],
	['instant: hour 25', 'at', j('2026-02-28T25:00:00Z')],

	['time: minutes', 'clock', j('09:30'), j('09:30:00')],
	['time: seconds', 'clock', j('09:30:15')],
	['time: a fraction', 'clock', j('09:30:15.5')],
	['time: hour 24', 'clock', j('24:00')],
	['time: hour 25', 'clock', j('25:00')],
	['time: minute 60', 'clock', j('09:60')],
	['time: a leap second', 'clock', j('23:59:60')],
	['time: an offset', 'clock', j('09:30+08:00')],
	['time: unpadded', 'clock', j('9:30')],
	['time: prose', 'clock', j('half past nine')],
	['time: a number', 'clock', '930'],
	['time: empty', 'clock', j('')],

	['date period: closed', 'span', j({ from: '2026-01-01', to: '2026-01-31' })],
	['date period: open', 'span', j({ from: '2026-01-01', to: null })],
	['date period: from year zero', 'span', j({ from: '0000-01-01', to: '2026-01-31' })],
	['date period: to February 30', 'span', j({ from: '2026-01-01', to: '2026-02-30' })],
	['date period: inverted', 'span', j({ from: '2026-02-01', to: '2026-01-01' })],
	['date period: a string', 'span', j('[2026-01-01,2026-02-01)')],
	['date period: an extra key', 'span', j({ from: '2026-01-01', to: null, lower: '(' })],
	[
		'instant period: closed',
		'slot',
		j({ start: '2026-01-01T09:00:00.000Z', end: '2026-01-01T10:00:00.000Z' })
	],
	['instant period: a prose start', 'slot', j({ start: 'Jan 1 2026', end: null })],
	[
		'instant period: a start on February 30',
		'slot',
		j({ start: '2026-02-30T09:00:00Z', end: null })
	],
	['instant period: a start in year zero', 'slot', j({ start: '0000-01-01T00:00:00Z', end: null })],
	[
		'instant period: empty',
		'slot',
		j({ start: '2026-01-01T09:00:00Z', end: '2026-01-01T09:00:00Z' })
	],

	['enum: a member', 'level', j('low')],
	['enum: unknown member', 'level', j('medium')],
	['enum: wrong case', 'level', j('LOW')],
	['enum: padded', 'level', j(' low ')],
	['enum: empty', 'level', j('')],
	['enum: a list', 'level', j(['low'])],
	['enum: __proto__', 'level', j('__proto__')],
	['enum list: members', 'levels', j(['low', 'high'])],
	['enum list: empty', 'levels', '[]'],
	['enum list: duplicates', 'levels', j(['low', 'low'])],
	['enum list: unknown member', 'levels', j(['low', 'nope'])],
	['enum list: a scalar', 'levels', j('low')],
	['enum list: 10,000 items', 'levels', j(Array.from({ length: 10_000 }, () => 'low'))],
	['enum list: a null item', 'levels', '["low", null]'],

	['ref: unknown id', 'owner', j(randomUUID())],
	['ref: an id of another model', 'owner', j(ID)],
	['ref: malformed', 'owner', j('not-an-id')],
	['ref: empty', 'owner', j('')],
	['ref: 10 kB', 'owner', j('a'.repeat(10_240))],
	['ref: NUL', 'owner', j('\u0000')],
	['ref: sql', 'owner', j("' or 1=1 --")],
	['ref: upper-case uuid', 'owner', j(ID.toUpperCase())],
	['ref: braced uuid', 'owner', j(`{${ID}}`)],
	['ref: a number', 'owner', '1'],
	['ref: an object', 'owner', j({ id: ID })],

	['json: an object', 'blob', j({ a: [1, 'two', null, true], b: { c: 1.5 } })],
	['json: a string', 'blob', j('scalar')],
	['json: a number', 'blob', '1.5'],
	['json: false', 'blob', 'false'],
	['json: an empty list', 'blob', '[]'],
	['json: an empty object', 'blob', '{}'],
	['json: 1,000 deep', 'blob', deep(1_000)],
	[
		'json: 100k keys',
		'blob',
		j(Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`k${i}`, i])))
	],
	[
		'json: __proto__ key',
		'blob',
		'{"__proto__": {"polluted": true}, "constructor": {"prototype": {"polluted": true}}}'
	],
	['json: a NUL in a string', 'blob', j({ a: 'x\u0000y' })],
	['json: a NUL in a key', 'blob', j({ 'k\u0000': 1 })],
	['json: a lone surrogate', 'blob', j({ a: '\uD800' })],
	['json: negative zero', 'blob', '{"n": -0}'],
	['json: Infinity', 'blob', '{"n": 1e999}'],
	['json: 2**53 + 1', 'blob', '{"n": 9007199254740993}', '{"n": 9007199254740992}'],
	['json: 0.1 + 0.2', 'blob', '{"n": 0.30000000000000004}'],
	['json: 5e-324', 'blob', '{"n": 5e-324}'],
	['json: 1e308', 'blob', '{"n": 1e308}'],
	['json: duplicate keys', 'blob', '{"a": 1, "a": 2}', '{"a": 2}'],
	['json: key order', 'blob', '{"b": 1, "a": 2, "10": 3, "9": 4}'],
	['json: an empty key', 'blob', '{"": 1}'],
	['json: self-reference lookalike', 'blob', j({ $ref: '#', self: { $ref: '#/self' } })],
	['json: 1 MB string', 'blob', j({ s: 'y'.repeat(1 << 20) })],

	['shape: unknown field', 'nope', '1'],
	['shape: __proto__ field', '__proto__', '{"polluted": true}'],
	['shape: constructor field', 'constructor', '1'],
	['shape: a computed field', 'shout', j('x')],
	['shape: a system field', 'revision', '7'],
	['shape: created_at', 'created_at', j('2020-01-01T00:00:00Z')],
	['shape: a field name with a NUL', 'no\u0000te', j('x')],
	['shape: a dotted field', 'owner.name', j('x')],
	['shape: children as an object', 'parts', '{"label": "x"}'],
	['shape: a child of the wrong shape', 'parts', '[1]'],
	['shape: a child with a NUL label', 'parts', j([{ label: 'ok' }, { label: 'a\u0000' }])],
	['shape: a child with an unknown field', 'parts', j([{ label: 'ok', nope: 1 }])],
	['shape: a child missing its label', 'parts', '[{}]']
];

/**
 * Faults found and left: fixing them changes the stored format or lies outside the engine package. Each case stays in its
 * table and runs as `it.fails`, so it turns red the day it is fixed.
 */
const KNOWN: ReadonlyMap<string, string> = new Map([
	['int: negative zero', 'PostgreSQL integer has no -0: it is stored and read as 0'],
	[
		'json: negative zero',
		'PostgreSQL jsonb numbers are numeric, which has no -0: it is stored and read as 0'
	]
]);

/** A read request (or a whole `/q` body) that must answer rows or a typed refusal. */
type Read = readonly [what: string, request: string];
const q = (read: string): string =>
	`{"reads":[{"m":"query","a":["things",${read.startsWith('{') ? `{"name":"default"${read === '{}' ? '' : ','}${read.slice(1)}` : read}]}]}`;
/** The same of the wire's other read, which the record views send: a map of layers. */
const view = (layer: string): string => `{"reads":[{"m":"view","a":[{"things":${layer}}]}]}`;
const READS: readonly Read[] = [
	...STRINGS.flatMap(([what, value]): Read[] => [
		[`search: ${what}`, q(j({ search: value }))],
		[`filter eq: ${what}`, q(j({ where: { note: { eq: value } } }))]
	]),
	['search: tsquery operators', q(j({ search: "a & | ! ( ) : * <-> 'x" }))],
	['search: a number', q('{"search": 1}')],
	['search: 2,000 bytes of words', q(j({ search: 'word '.repeat(400) }))],
	['search: a 2,000-byte word', q(j({ search: 'w'.repeat(2_000) }))],
	['search: 700 CJK characters', q(j({ search: '汉'.repeat(700) }))],
	['search: a NUL in an index input', q(j({ search: { find: 'a\u0000' } }))],
	['search: an unknown index', q(j({ search: { nope: {} } }))],
	['filter: unknown field', q(j({ where: { nope: { eq: 1 } } }))],
	['filter: unknown operator', q(j({ where: { note: { explode: '%' } } }))],
	['filter: a like pattern of wildcards', q(j({ where: { note: { like: '%_%' } } }))],
	['filter: a like pattern ending in its escape', q(j({ where: { note: { like: '%\\' } } }))],
	['filter: __proto__ field', q('{"where": {"__proto__": {"eq": 1}}}')],
	['filter: text against a number', q(j({ where: { note: { eq: 1 } } }))],
	['filter: int against text', q(j({ where: { qty: { eq: 'x' } } }))],
	['filter: int against Infinity', q('{"where": {"qty": {"eq": 1e999}}}')],
	['filter: int beyond int8', q('{"where": {"qty": {"gt": 1e30}}}')],
	['filter: int against a fraction', q('{"where": {"qty": {"eq": 1.5}}}')],
	['filter: decimal against prose', q(j({ where: { ratio: { gt: 'abc' } } }))],
	['filter: decimal with 40 digits', q(j({ where: { ratio: { lt: '9'.repeat(40) } } }))],
	['filter: date against February 30', q(j({ where: { day: { eq: '2026-02-30' } } }))],
	['filter: date against prose', q(j({ where: { day: { gte: 'yesterday' } } }))],
	['filter: instant against prose', q(j({ where: { at: { gte: 'soon' } } }))],
	['filter: instant against a date', q(j({ where: { at: { gte: '2026-01-01' } } }))],
	['filter: instant against February 30', q(j({ where: { at: { gte: '2026-02-30T00:00:00Z' } } }))],
	['filter: instant against year zero', q(j({ where: { at: { gte: '0000-01-01T00:00:00Z' } } }))],
	['filter: date against year zero', q(j({ where: { day: { gte: '0000-01-01' } } }))],
	['filter: time against hour 25', q(j({ where: { clock: { eq: '25:00' } } }))],
	['filter: bool against text', q(j({ where: { flag: { eq: 'yes' } } }))],
	['filter: bool ordered', q(j({ where: { flag: { gt: false } } }))],
	['filter: enum against an unknown member', q(j({ where: { level: { eq: 'medium' } } }))],
	['filter: enum list against a scalar', q(j({ where: { levels: { eq: 'low' } } }))],
	['filter: ref against a malformed id', q(j({ where: { owner: { eq: 'not-an-id' } } }))],
	['filter: ref in malformed ids', q(j({ where: { owner: { in: ['x', ''] } } }))],
	['filter: id against a malformed id', q(j({ where: { id: { eq: "' or 1=1 --" } } }))],
	['filter: id against a NUL', q(j({ where: { id: { eq: '\u0000' } } }))],
	['filter: json equals an object', q(j({ where: { blob: { eq: { a: 1 } } } }))],
	['filter: an empty in', q(j({ where: { note: { in: [] } } }))],
	[
		'filter: in with 10,000 items',
		q(j({ where: { note: { in: Array.from({ length: 10_000 }, (_, i) => `n${i}`) } } }))
	],
	['filter: in with a null', q('{"where": {"note": {"in": [null]}}}')],
	['filter: eq null', q('{"where": {"note": {"eq": null}}}')],
	['filter: a bare value', q(j({ where: { note: 'x' } }))],
	['filter: a list', q('{"where": []}')],
	['filter: nested 1,000 deep', q(`{"where": ${'{"not":'.repeat(1_000)}{}${'}'.repeat(1_000)}}`)],
	['filter: a computed field', q(j({ where: { shout: { eq: 't!' } } }))],
	['filter: through an unknown relation', q(j({ where: { nope: { is: { name: { eq: 'x' } } } } }))],
	['filter: a field operand of another kind', q(j({ where: { qty: { eq: { field: 'note' } } } }))],
	['filter: an unknown variable', q(j({ where: { note: { eq: { var: 'actor.password' } } } }))],
	['limit: 0', q('{"limit": 0}')],
	['limit: -1', q('{"limit": -1}')],
	['limit: 1e9', q('{"limit": 1e9}')],
	['limit: a fraction', q('{"limit": 1.5}')],
	['limit: text', q('{"limit": "10"}')],
	['limit: Infinity', q('{"limit": 1e999}')],
	['limit: null', q('{"limit": null}')],
	['after: garbage', q(j({ after: 'garbage' }))],
	['after: empty', q(j({ after: '' }))],
	['after: a NUL', q(j({ after: '\u0000' }))],
	['after: 1 MB', q(j({ after: 'A'.repeat(1 << 20) }))],
	[
		'after: base64 of junk json',
		q(j({ after: Buffer.from('{"k":[{}],"x":1e999}').toString('base64url') }))
	],
	['sort: unknown field', q(j({ order_by: 'nope' }))],
	['sort: a computed field', q(j({ order_by: 'shout' }))],
	['sort: a json field', q(j({ order_by: 'blob' }))],
	['sort: a list field', q(j({ order_by: 'tags' }))],
	['sort: sql', q(j({ order_by: 'note; drop table things' }))],
	['sort: a number', q('{"order_by": 1}')],
	['sort: a bad direction', q(j({ order_by: { note: 'sideways' } }))],
	['sort: 100 keys', q(j({ order_by: Array.from({ length: 100 }, () => 'note') }))],
	['sort: an empty list', q('{"order_by": []}')],
	['fields: unknown', view(j({ fields: ['nope'] }))],
	['fields: empty', view('{"fields": []}')],
	['fields: duplicates', view(j({ fields: ['note', 'note'] }))],
	['fields: sql', view(j({ fields: ['note" from things; --'] }))],
	['fields: 10,000 names', view(j({ fields: Array.from({ length: 10_000 }, () => 'note') }))],
	['query: unknown', view(j({ query: 'nope' }))],
	['query: __proto__', view(j({ query: '__proto__' }))],
	['name: unknown', '{"reads":[{"m":"query","a":["things",{"name":"nope"}]}]}'],
	['name: missing', '{"reads":[{"m":"query","a":["things",{}]}]}'],
	['name: __proto__', '{"reads":[{"m":"query","a":["things",{"name":"__proto__"}]}]}'],
	['name: a number', '{"reads":[{"m":"query","a":["things",{"name":1}]}]}'],
	['read: unknown option', q('{"nope": 1}')],
	['read: a list', q('[]')],
	['read: null', q('null')],
	['omit: unknown', q(j({ omit: ['nope'] }))],
	['omit: __proto__', q(j({ omit: ['__proto__'] }))],
	['omit: a scalar', q(j({ omit: 'note' }))],
	['omit: sql', q(j({ omit: ['note" from things; --'] }))],
	['omit: 10,000 names', q(j({ omit: Array.from({ length: 10_000 }, () => 'note') }))],
	['as_of: prose', q(j({ as_of: 'yesterday' }))],
	['as_of: year zero', q(j({ as_of: '0000-01-01T00:00:00Z' }))],
	['aggregate: sum of text', q(j({ aggregate: { sum: ['note'] } }))],
	['aggregate: by an unknown field', q(j({ aggregate: { count: true, by: 'nope' } }))],
	['aggregate: by a json field', q(j({ aggregate: { count: true, by: 'blob' } }))],
	['layer: unknown option', view('{"nope": 1}')],
	['layer: an unknown relation', view('{"ghosts": {}}')],
	['layer: a list', view('[]')],
	['layer: null', view('null')],
	...['ghosts', '__proto__', 'constructor', 'fus_seq'].flatMap((model): Read[] => [
		[`model: ${model}`, `{"reads":[{"m":"query","a":["${model}",{"name":"default"}]}]}`],
		[`root: ${model}`, `{"reads":[{"m":"view","a":[{"${model}":{}}]}]}`]
	]),
	['request: no roots', '{"reads":[{"m":"view","a":[{}]}]}'],
	['request: a layer map', '{"reads":[{"m":"query","a":[{"things":{}}]}]}'],
	['request: no arguments', '{"reads":[{"m":"query","a":[]}]}'],
	['request: a scalar argument', '{"reads":[{"m":"query","a":[1]}]}'],
	['request: unknown method', '{"reads":[{"m":"drop","a":[]}]}'],
	[
		'request: history of an id with a NUL',
		'{"reads":[{"m":"history","a":["things","\\u0000",{}]}]}'
	],
	[
		'request: history of a malformed id',
		'{"reads":[{"m":"history","a":["things","not-an-id",{}]}]}'
	],
	[
		'request: history of an unknown model',
		`{"reads":[{"m":"history","a":["ghosts",${j(ID)},{}]}]}`
	],
	[
		'request: history with junk options',
		`{"reads":[{"m":"history","a":["things",${j(ID)},{"at":"soon","limit":-1}]}]}`
	],
	['request: aggregate with junk', '{"reads":[{"m":"aggregate","a":["things",{"sum":1}]}]}'],
	['request: runs with junk', '{"reads":[{"m":"runs","a":[{"limit":"x","id":1}]}]}'],
	['request: reads is an object', '{"reads":{}}'],
	[
		'request: 1,000 reads of nothing',
		`{"reads":[${Array.from({ length: 1_000 }, () => `{"m":"query","a":["things",{"name":"default","where":{"id":{"eq":${j(ID)}}}}]}`).join(',')}]}`
	],
	['body: empty', ''],
	['body: not json', 'reads=1'],
	['body: a NaN token', '{"reads":[{"m":"query","a":[NaN]}]}'],
	['body: truncated', '{"reads":[{"m":"query","a":["things",{"name":'],
	['body: null', 'null'],
	['body: a list', '[]'],
	['body: an extra key', '{"reads":[],"extra":1}'],
	['body: 1,000 deep', `{"reads":[{"m":"query","a":["things",${deep(1_000)}]}]}`],
	['body: a view 1,000 deep', `{"reads":[{"m":"view","a":[${deep(1_000)}]}]}`],
	['body: 100,000 deep', `{"reads":${deep(100_000)}}`],
	['body: __proto__', '{"__proto__":{"reads":[]}}']
];

/** A whole `/act` body that must be refused (or commit) cleanly. `$NOW` is the workspace clock. */
const ACTS: readonly Read[] = [
	['body: empty', ''],
	['body: not json', 'acts=1'],
	['body: null', 'null'],
	['body: a list', '[]'],
	['body: truncated', '{"acts":{"things.create":[{"title":'],
	['body: no issued_at', '{"acts":{}}'],
	['body: issued_at is prose', '{"acts":{"things.create":[{"title":"t"}]},"issued_at":"now"}'],
	['body: issued_at is a number', '{"acts":{"things.create":[{"title":"t"}]},"issued_at":0}'],
	[
		'body: issued_at is year zero',
		'{"acts":{"things.create":[{"title":"t"}]},"issued_at":"0000-01-01T00:00:00Z"}'
	],
	['body: an extra key', '{"acts":{},"issued_at":"$NOW","extra":1}'],
	['body: 100,000 deep', `{"acts":${deep(100_000)},"issued_at":"$NOW"}`],
	['acts: empty', '{"acts":{},"issued_at":"$NOW"}'],
	['acts: a list', '{"acts":[],"issued_at":"$NOW"}'],
	['acts: unknown callable', '{"acts":{"ghosts.create":[{}]},"issued_at":"$NOW"}'],
	['acts: unknown verb', '{"acts":{"things.explode":[{}]},"issued_at":"$NOW"}'],
	['acts: __proto__ callable', '{"acts":{"__proto__":[{}]},"issued_at":"$NOW"}'],
	['acts: constructor.create', '{"acts":{"constructor.create":[{}]},"issued_at":"$NOW"}'],
	['acts: a lone row', '{"acts":{"things.create":{"title":"t"}},"issued_at":"$NOW"}'],
	['acts: rows of scalars', '{"acts":{"things.create":[1,null,"x",[]]},"issued_at":"$NOW"}'],
	['acts: null', '{"acts":{"things.create":null},"issued_at":"$NOW"}'],
	['create: missing the required field', '{"acts":{"things.create":[{}]},"issued_at":"$NOW"}'],
	[
		'create: the required field is null',
		'{"acts":{"things.create":[{"title":null}]},"issued_at":"$NOW"}'
	],
	[
		'create: a malformed id',
		'{"acts":{"things.create":[{"id":"not-an-id","title":"t"}]},"issued_at":"$NOW"}'
	],
	['create: an empty id', '{"acts":{"things.create":[{"id":"","title":"t"}]},"issued_at":"$NOW"}'],
	['create: a numeric id', '{"acts":{"things.create":[{"id":1,"title":"t"}]},"issued_at":"$NOW"}'],
	[
		'create: a 10 kB id',
		`{"acts":{"things.create":[{"id":${j('a'.repeat(10_240))},"title":"t"}]},"issued_at":"$NOW"}`
	],
	[
		'create: the same id twice',
		`{"acts":{"things.create":[{"id":${j(ID)},"title":"a"},{"id":${j(ID)},"title":"b"}]},"issued_at":"$NOW"}`
	],
	[
		'create: a second row is bad',
		'{"acts":{"things.create":[{"title":"partial"},{"title":"partial","qty":"x"}]},"issued_at":"$NOW"}'
	],
	[
		'create: a second act is bad',
		'{"acts":{"things.create":[{"title":"partial"}],"owners.create":[{"name":1}]},"issued_at":"$NOW"}'
	],
	[
		'create: a second row fails in the database',
		'{"acts":{"things.create":[{"title":"partial"},{"title":"partial","owner":"0199a000-0000-7000-8000-00000000dead"}]},"issued_at":"$NOW"}'
	],
	['update: no target', '{"acts":{"things.update":[{"set":{"note":"x"}}]},"issued_at":"$NOW"}'],
	[
		'update: an unknown target',
		`{"acts":{"things.update":[{"target":{"id":${j(ID)},"revision":1},"set":{"note":"x"}}]},"issued_at":"$NOW"}`
	],
	[
		'update: a malformed target id',
		'{"acts":{"things.update":[{"target":{"id":"not-an-id","revision":1},"set":{"note":"x"}}]},"issued_at":"$NOW"}'
	],
	[
		'update: a target id with a NUL',
		'{"acts":{"things.update":[{"target":{"id":"\\u0000","revision":1},"set":{"note":"x"}}]},"issued_at":"$NOW"}'
	],
	[
		'update: a negative revision',
		`{"acts":{"things.update":[{"target":{"id":${j(ID)},"revision":-1},"set":{}}]},"issued_at":"$NOW"}`
	],
	[
		'update: a fractional revision',
		`{"acts":{"things.update":[{"target":{"id":${j(ID)},"revision":1.5},"set":{}}]},"issued_at":"$NOW"}`
	],
	[
		'update: an infinite revision',
		`{"acts":{"things.update":[{"target":{"id":${j(ID)},"revision":1e999},"set":{}}]},"issued_at":"$NOW"}`
	],
	[
		'update: a huge revision',
		`{"acts":{"things.update":[{"target":{"id":${j(ID)},"revision":1e30},"set":{}}]},"issued_at":"$NOW"}`
	],
	[
		'update: set is a list',
		`{"acts":{"things.update":[{"target":{"id":${j(ID)},"revision":1},"set":[]}]},"issued_at":"$NOW"}`
	],
	[
		'update: an extra key',
		`{"acts":{"things.update":[{"target":{"id":${j(ID)},"revision":1},"set":{},"nope":1}]},"issued_at":"$NOW"}`
	],
	[
		'delete: a malformed target id',
		'{"acts":{"things.delete":[{"target":{"id":"not-an-id","revision":1}}]},"issued_at":"$NOW"}'
	],
	['delete: a scalar target', '{"acts":{"things.delete":[{"target":1}]},"issued_at":"$NOW"}'],
	[
		'delete: an unknown target',
		`{"acts":{"things.delete":[{"target":{"id":${j(ID)},"revision":1}}]},"issued_at":"$NOW"}`
	],
	[
		'import: junk',
		'{"acts":{"things.import":{"rows":[1,{"title":"partial","qty":"x"}],"on_conflict":"explode"}},"issued_at":"$NOW"}'
	],
	['command: unknown', '{"callable":"nope","input":null,"issued_at":"$NOW"}'],
	['command: __proto__', '{"callable":"__proto__","input":{},"issued_at":"$NOW"}'],
	[
		'command: approvals.decide with junk',
		'{"callable":"approvals.decide","input":{"request_id":"\\u0000","decision":"explode"},"issued_at":"$NOW"}'
	],
	[
		'command: run an unknown automation',
		'{"callable":"run","input":{"automation":"__proto__","input":{}},"issued_at":"$NOW"}'
	]
];

layer(TestWorkspace.layer({ manifest, now: NOW }), { excludeTestServices: true })(
	'hostile inputs',
	(it) => {
		const kit = Effect.gen(function* () {
			const t = yield* TestWorkspace;
			const cookie = yield* t.session(t.member([], { admin: true }).id);
			const post = (path: string, body: string) =>
				Effect.gen(function* () {
					const started = performance.now();
					const response = yield* t.handle(
						new Request(`http://cell${path}`, {
							method: 'POST',
							headers: {
								cookie,
								'content-type': 'application/json',
								'Idempotency-Key': randomUUID()
							},
							body
						})
					);
					const text = yield* Effect.promise(() => response.text());
					const elapsed = performance.now() - started;
					return { status: response.status, text, elapsed };
				});
			/** The request was refused as the caller's fault, in the engine's own words. */
			const refusal = (
				what: string,
				status: number,
				code: string | undefined,
				message: string | undefined
			) => {
				expect(
					status,
					`${what}: a refusal is a 4xx or a refused outcome, got ${status} ${code} ${message}`
				).toBeLessThan(500);
				expect(code, `${what}: a typed code`).toBeDefined();
				expect(
					INTERNAL.has(code ?? ''),
					`${what}: '${code}' is an engine failure: ${message}`
				).toBe(false);
				expect(message ?? '', `${what}: leaks an internal error`).not.toMatch(LEAK);
				expect((message ?? '').length, `${what}: a message`).toBeGreaterThan(0);
				expect((message ?? '').length, `${what}: the message echoes the input`).toBeLessThan(2_000);
			};
			/** An `/act` answer: the created or changed ids, or `null` after a clean refusal. */
			const act = (what: string, body: string) =>
				Effect.gen(function* () {
					const { status, text, elapsed } = yield* post('/__fuselage/act', body);
					expect(elapsed, `${what}: answered in ${Math.round(elapsed)} ms`).toBeLessThan(SLOW_MS);
					const error = Schema.decodeUnknownOption(Schema.fromJsonString(WireError))(text);
					if (error._tag === 'Some') {
						refusal(what, status, error.value.error.code, error.value.error.message);
						expect(
							status,
							`${what}: an error answer is not a success status`
						).toBeGreaterThanOrEqual(400);
						return null;
					}
					const reply = Schema.decodeUnknownOption(Schema.fromJsonString(Outcome))(text);
					if (reply._tag === 'None') throw new Error(`${what}: ${status} ${text.slice(0, 300)}`);
					const { outcome } = reply.value;
					if (outcome.kind === 'committed')
						return (outcome.records ?? []).map((record) => record.id);
					expect(outcome.kind, `${what}: ${text.slice(0, 300)}`).toBe('refused');
					refusal(what, status, outcome.code, outcome.message);
					return null;
				});
			const rows = (what: string, body: string) =>
				Effect.gen(function* () {
					const { status, text, elapsed } = yield* post('/__fuselage/q', body);
					expect(elapsed, `${what}: answered in ${Math.round(elapsed)} ms`).toBeLessThan(SLOW_MS);
					const error = Schema.decodeUnknownOption(Schema.fromJsonString(WireError))(text);
					if (error._tag === 'Some') {
						refusal(what, status, error.value.error.code, error.value.error.message);
						return null;
					}
					expect(status, `${what}: ${text.slice(0, 300)}`).toBe(200);
					return text;
				});
			const all = Effect.map(rows('all rows', q('{"order_by":"id"}')), (text) => text ?? '');
			const one = (id: string) =>
				Effect.gen(function* () {
					const text = yield* rows('read back', q(j({ where: { id: { eq: id } } })));
					const [row] = Schema.decodeUnknownSync(Schema.fromJsonString(Rows))(text ?? '').answers[0]
						.rows;
					if (row === undefined) throw new Error(`the row ${id} is not read back`);
					return row;
				});
			const now = t.clock.now();
			return { act, rows, all, one, now };
		});
		const create = (now: string, row: string) =>
			`{"acts":{"things.create":[${row}]},"issued_at":${j(now)}}`;

		it.effect('accepts a plain row (the baseline every case departs from)', () =>
			Effect.gen(function* () {
				const { act, one, now } = yield* kit;
				const ids = yield* act('baseline', create(now, '{"title":"plain","note":"n"}'));
				expect(ids).toHaveLength(1);
				expect(yield* one(ids?.[0] ?? '')).toMatchObject({
					title: 'plain',
					note: 'n',
					shout: 'plain!'
				});
			})
		);

		for (const [what, field, json, reads] of WRITES) {
			const expected: unknown = JSON.parse(reads ?? json);
			const run = KNOWN.has(what) ? it.effect.fails : it.effect;
			run(`create ${what}`, () =>
				Effect.gen(function* () {
					const { act, all, one, now } = yield* kit;
					const before = yield* all;
					const ids = yield* act(what, create(now, `{"title":"t",${j(field)}:${json}}`));
					if (ids === null)
						return expect(yield* all, `${what}: a refusal leaves nothing behind`).toBe(before);
					const row = yield* one(ids[0] ?? '');
					if (field === 'parts') return;
					expect(Object.hasOwn(row, field), `${what}: '${field}' was accepted, so it is read`).toBe(
						true
					);
					expect(
						same(row[field], expected),
						`${what}: read ${j(row[field])?.slice(0, 200)}, wrote ${(reads ?? json).slice(0, 200)}`
					).toBe(true);
				})
			);
			run(`update ${what}`, () =>
				Effect.gen(function* () {
					const { act, all, one, now } = yield* kit;
					const made = yield* act('a row to update', create(now, '{"title":"u"}'));
					const id = made?.[0] ?? '';
					const before = yield* all;
					const set = field === 'parts' ? `{"create":${json}}` : json;
					const ids = yield* act(
						what,
						`{"acts":{"things.update":[{"target":{"id":${j(id)},"revision":1},"set":{${j(field)}:${set}}}]},"issued_at":${j(now)}}`
					);
					if (ids === null)
						return expect(yield* all, `${what}: a refusal leaves nothing behind`).toBe(before);
					const row = yield* one(id);
					if (field === 'parts') return;
					expect(
						same(row[field], expected),
						`${what}: read ${j(row[field])?.slice(0, 200)}, wrote ${(reads ?? json).slice(0, 200)}`
					).toBe(true);
				})
			);
		}

		for (const [what, body] of ACTS)
			it.effect(`act ${what}`, () =>
				Effect.gen(function* () {
					const { act, rows, now } = yield* kit;
					yield* act(what, body.replace('$NOW', now));
					const partial = yield* rows(
						'partial rows',
						q(j({ where: { title: { eq: 'partial' } } }))
					);
					expect(partial, `${what}: no row of a refused batch is stored`).toContain('"rows":[]');
				})
			);

		for (const [what, body] of READS)
			(KNOWN.has(what) ? it.effect.fails : it.effect)(`read ${what}`, () =>
				Effect.gen(function* () {
					const { rows } = yield* kit;
					const text = yield* rows(what, body);
					if (text !== null)
						Schema.decodeUnknownSync(
							Schema.fromJsonString(Schema.Struct({ answers: Schema.Array(Schema.Json) }))
						)(text);
				})
			);

		// one body carries at most `Q_MAX_READS` reads: 1,000 copies of a 1 MiB read built a 1 GiB answer and died in JSON.stringify
		it.effect('read request: 1,000 reads of a 1 MiB row', () =>
			Effect.gen(function* () {
				const { act, rows, now } = yield* kit;
				yield* act('a wide row', create(now, `{"title":"wide","note":${j('x'.repeat(1 << 20))}}`));
				const read = `{"m":"query","a":["things",{"name":"default","where":{"title":{"eq":"wide"}}}]}`;
				yield* rows(
					'1,000 reads of a 1 MiB row',
					`{"reads":[${Array.from({ length: 1_000 }, () => read).join(',')}]}`
				);
			})
		);

		it.effect('every stored row still reads, by every field', () =>
			Effect.gen(function* () {
				const { rows } = yield* kit;
				const Page = Schema.fromJsonString(
					Schema.Struct({
						answers: Schema.Tuple([Schema.Struct({ next: Schema.NullOr(Schema.String) })])
					})
				);
				let after: string | null = null;
				do {
					const text: string | null = yield* rows(
						'all rows',
						q(j(after === null ? { limit: 10_000 } : { limit: 10_000, after }))
					);
					expect(text).not.toBeNull();
					after = Schema.decodeUnknownSync(Page)(text ?? '').answers[0].next;
				} while (after !== null);
				expect(
					yield* rows('all rows, searched', q(j({ search: 't', limit: 10_000 })))
				).not.toBeNull();
				for (const field of [...COLUMNS, 'shout'])
					yield* rows(`sorted by ${field}`, q(j({ order_by: field, limit: 5 })));
			})
		);
	}
);
