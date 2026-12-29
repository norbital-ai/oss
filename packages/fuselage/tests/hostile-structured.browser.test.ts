/// <reference types="@vitest/browser-playwright" />
// The JSON-schema renderer and the dynamic inputs it picks, fuzzed: whatever the schema and the value, read or edited,
// at any width, the result is compact, flat (no card in a card), inside its frame and still (no layout shift).
import { beforeAll, expect, test } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import { page, userEvent } from 'vitest/browser';
import Harness from '../../ui/tests/hostile-structured-harness.svelte';
import type { JsonSchema, Kind, Value } from '@norbital-ai/ui';
import '../../ui/src/base.css';
import { FULL, HOSTILE, misrendered } from './support/hostile.ts';
import { reactive } from './support/reactive.svelte.ts';
import { required } from './support/required.ts';

type Case = { name: string; schema?: JsonSchema; kind?: Kind; value: Value; shots?: boolean };
type Node = Exclude<JsonSchema, boolean>;

/** Chromium's `layout-shift` entry (not in lib.dom). */
interface LayoutShift extends PerformanceEntry {
	readonly hadRecentInput: boolean;
	readonly value: number;
	readonly sources: readonly { readonly node: globalThis.Node | null }[];
}
const isShift = (entry: PerformanceEntry): entry is LayoutShift =>
	entry.entryType === 'layout-shift';
const WIDTHS = FULL ? [280, 480, 900] : [280, 900];
/** Opt-in: `VITE_HOSTILE_SHOTS=<directory>` writes a screenshot of each `shots` case (light and dark); a normal run writes none. */
const SHOTS: unknown = import.meta.env['VITE_HOSTILE_SHOTS'];

// ── generator: a seeded PRNG (mulberry32) and the shapes a workspace's JSON really takes ──
const prng = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
type Rand = () => number;
const pick = <A>(r: Rand, of: readonly A[]): A => required(of[Math.floor(r() * of.length)]);
const WORDS = HOSTILE.filter((text) => text.trim() !== '');
const LONG_NAME = 'a_property_name_that_never_ends_'.repeat(6);
const propertyName = (r: Rand, at: number) =>
	r() < 0.15
		? `${LONG_NAME}${at}`
		: r() < 0.15
			? `${pick(r, WORDS).slice(0, 80)} ${at}`
			: `field_${at}`;
const describe = (r: Rand): Pick<Node, 'title' | 'description'> => ({
	...(r() < 0.2 ? { title: pick(r, WORDS) } : {}),
	...(r() < 0.3 ? { description: pick(r, WORDS) } : {})
});
const LEAVES: readonly Node[] = [
	{ type: 'string' },
	{ type: 'string', maxLength: 2000 },
	{ type: 'string', format: 'date' },
	{ type: 'string', format: 'date-time' },
	{ type: 'string', format: 'time' },
	{ type: 'string', format: 'email' },
	{ type: 'string', format: 'uri' },
	{ type: 'string', format: 'phone' },
	{ type: 'string', format: 'currency' },
	{ type: 'number' },
	{ type: 'integer', minimum: 0 },
	{ type: 'number', format: 'money' },
	{ type: 'boolean' },
	{ type: ['string', 'null'] },
	{ type: 'null' },
	{
		type: 'object',
		properties: {
			from: { type: 'string', format: 'date' },
			to: { type: ['string', 'null'], format: 'date' }
		},
		required: ['from', 'to']
	}
];
function schemaOf(r: Rand, depth: number): Node {
	const roll = depth >= 5 ? 0 : r();
	if (roll < 0.45) {
		if (r() < 0.2) {
			const count = pick(r, [2, 5, 40, 120]);
			return {
				...describe(r),
				enum: Array.from({ length: count }, (_, at) =>
					r() < 0.3 ? `${pick(r, WORDS)} ${at}` : `OPTION_${at}`
				)
			};
		}
		return { ...pick(r, LEAVES), ...describe(r) };
	}
	if (roll < 0.7) {
		const count = pick(r, [0, 1, 2, 3, 6]);
		const names = Array.from({ length: count }, (_, at) => propertyName(r, at));
		return {
			...describe(r),
			type: 'object',
			properties: Object.fromEntries(names.map((name) => [name, schemaOf(r, depth + 1)])),
			required: names.filter(() => r() < 0.5),
			...(r() < 0.5 ? { additionalProperties: false } : {})
		};
	}
	if (roll < 0.9) return { ...describe(r), type: 'array', items: schemaOf(r, depth + 1) };
	const arms = Array.from({ length: pick(r, [2, 3]) }, () => schemaOf(r, depth + 1));
	return r() < 0.5 ? { ...describe(r), oneOf: arms } : { ...describe(r), anyOf: arms };
}
/** A value of `schema`; one in ten is of another shape altogether (what a stored row holds after its schema moved on). */
function valueOf(r: Rand, schema: JsonSchema, depth = 0): Value {
	if (typeof schema === 'boolean') return pick(r, HOSTILE);
	if (depth > 0 && r() < 0.1)
		return pick<Value>(r, [
			pick(r, HOSTILE),
			42,
			null,
			{},
			[],
			{ stray: pick(r, HOSTILE) },
			[1, 'two']
		]);
	const arms = schema.oneOf ?? schema.anyOf;
	if (arms !== undefined) return valueOf(r, pick(r, arms), depth + 1);
	if (schema.enum !== undefined) return required(pick(r, schema.enum));
	const type = typeof schema.type === 'string' ? schema.type : pick(r, schema.type ?? ['string']);
	if (type === 'object')
		return Object.fromEntries(
			Object.entries(schema.properties ?? {})
				.filter(([name]) => schema.required?.includes(name) || r() < 0.8)
				.map(([name, child]) => [name, valueOf(r, child, depth + 1)])
		);
	if (type === 'array')
		return Array.from({ length: pick(r, [0, 1, 2, 4, 7]) }, () =>
			valueOf(r, schema.items ?? true, depth + 1)
		);
	if (type === 'boolean') return r() < 0.5;
	if (type === 'null') return null;
	if (type === 'number' || type === 'integer')
		return pick(r, [0, -1, 12345678901234567890, 0.000001, 18000]);
	if (schema.format === 'date') return pick(r, ['2026-12-03', '0001-01-01', pick(r, HOSTILE)]);
	if (schema.format === 'date-time') return pick(r, ['2026-12-03T04:05:06.000Z', pick(r, HOSTILE)]);
	if (schema.format === 'time') return pick(r, ['04:05:06', pick(r, HOSTILE)]);
	return pick(r, HOSTILE);
}

// ── the nastiest fixed cases ──
const nest = (levels: number, leaf: Value): Value =>
	levels === 0 ? leaf : { [`level_${levels}`]: nest(levels - 1, leaf) };
const nestSchema = (levels: number, leaf: Node): Node =>
	levels === 0
		? leaf
		: { type: 'object', properties: { [`level_${levels}`]: nestSchema(levels - 1, leaf) } };
const nestList = (levels: number, leaf: Value): Value =>
	levels === 0 ? leaf : [nestList(levels - 1, leaf), nestList(levels - 1, leaf)];
const hostileObject = Object.fromEntries(HOSTILE.map((text, at) => [`value_${at}`, text]));
const LEAF: Node = {
	type: 'object',
	properties: { note: { type: 'string' }, amount: { type: 'number' }, on: { type: 'boolean' } }
};
const LEAF_VALUE = { note: 'word '.repeat(120), amount: 12345678901234567890, on: true };
const FIXED: readonly Case[] = [
	{ name: 'every hostile string, inferred', value: hostileObject, shots: true },
	{
		name: 'every hostile string, by schema',
		schema: {
			type: 'object',
			properties: Object.fromEntries(HOSTILE.map((_, at) => [`value_${at}`, { type: 'string' }]))
		},
		value: hostileObject
	},
	{
		name: '20 levels of objects',
		schema: nestSchema(20, LEAF),
		value: nest(20, LEAF_VALUE),
		shots: true
	},
	{ name: '20 levels of objects, inferred', value: nest(20, LEAF_VALUE) },
	{
		name: 'arrays of arrays, five deep',
		value: nestList(5, ['a', 'b', 'A'.repeat(400)]),
		shots: true
	},
	{
		name: 'objects in arrays in objects',
		value: {
			orders: Array.from({ length: 4 }, (_, at) => ({
				id: `ORD-${at}`,
				note: required(HOSTILE[(at + 2) % HOSTILE.length]),
				lines: [{ sku: 'A'.repeat(60), qty: at, tags: ['x', 'word '.repeat(30)] }],
				address: { street: 'word '.repeat(40), geo: { lat: 1.3, lng: 103.8 } }
			}))
		},
		shots: true
	},
	{
		name: '1,000 numbers',
		schema: { type: 'array', items: { type: 'number' } },
		value: Array.from({ length: 1000 }, (_, at) => at * 1.5),
		shots: true
	},
	{
		name: '1,000 hostile strings',
		value: Array.from({ length: 1000 }, (_, at) => required(HOSTILE[at % HOSTILE.length]))
	},
	{
		name: '1,000 objects',
		value: Array.from({ length: 1000 }, (_, at) => ({
			id: at,
			name: required(HOSTILE[at % HOSTILE.length]),
			ok: at % 2 === 0
		})),
		shots: true
	},
	{
		name: '200 properties',
		schema: {
			type: 'object',
			properties: Object.fromEntries(
				Array.from({ length: 200 }, (_, at) => [
					`property_${at}`,
					at % 3 === 0 ? { type: 'number' } : { type: 'string', description: 'word '.repeat(60) }
				])
			)
		},
		value: Object.fromEntries(
			Array.from({ length: 200 }, (_, at) => [
				`property_${at}`,
				at % 3 === 0 ? at : required(HOSTILE[at % HOSTILE.length])
			])
		),
		shots: true
	},
	{
		name: 'enums: many options, long options',
		schema: {
			type: 'object',
			properties: {
				many: { enum: Array.from({ length: 300 }, (_, at) => `OPTION_${at}`) },
				long: { enum: WORDS },
				mixed: { enum: [1, 'two', null, { three: 3 }, 'A'.repeat(400)] },
				list: {
					type: 'array',
					items: { enum: ['ALPHA', 'BETA', 'A_VERY_LONG_ENUM_VALUE_'.repeat(8)] }
				}
			}
		},
		value: {
			many: 'OPTION_299',
			long: 'A'.repeat(400),
			mixed: 'A'.repeat(400),
			list: ['ALPHA', 'A_VERY_LONG_ENUM_VALUE_'.repeat(8), 'BETA']
		},
		shots: true
	},
	{
		name: 'long names, titles and descriptions',
		schema: {
			type: 'object',
			title: 'A'.repeat(400),
			properties: {
				[LONG_NAME]: {
					type: 'string',
					title: 'word '.repeat(120),
					description: 'word '.repeat(120)
				},
				['汉字'.repeat(60)]: { type: 'number', description: 'A'.repeat(400) },
				inner: {
					type: 'object',
					title: 'A'.repeat(400),
					properties: { [LONG_NAME]: { type: 'boolean', description: '汉字'.repeat(150) } }
				}
			},
			required: [LONG_NAME]
		},
		value: { [LONG_NAME]: 'x', ['汉字'.repeat(60)]: 1, inner: { [LONG_NAME]: true } },
		shots: true
	},
	{
		name: 'unions',
		schema: {
			type: 'object',
			properties: {
				shape: {
					oneOf: [
						{
							type: 'object',
							properties: { kind: { const: 'circle' }, radius: { type: 'number' } },
							required: ['kind']
						},
						{
							type: 'object',
							properties: {
								kind: { const: 'box' },
								size: { type: 'array', items: { type: 'number' } }
							},
							required: ['kind']
						}
					]
				},
				loose: {
					anyOf: [
						{ type: 'string' },
						{ type: 'number' },
						{ type: 'array', items: { type: 'string' } }
					]
				},
				ambiguous: {
					oneOf: [{ type: 'object' }, { type: 'object', properties: { a: { type: 'string' } } }]
				},
				nullable: { type: ['string', 'null'], default: 'fallback' },
				fixed: { const: 'FIXED' }
			}
		},
		value: {
			shape: { kind: 'box', size: [1, 2, 3] },
			loose: ['a', 'A'.repeat(400)],
			ambiguous: { a: 'word '.repeat(60) },
			nullable: null,
			fixed: 'OTHER'
		},
		shots: true
	},
	{ name: 'empty object', schema: { type: 'object' }, value: {} },
	{ name: 'empty array', schema: { type: 'array', items: { type: 'string' } }, value: [] },
	{ name: 'null', schema: { type: 'object', properties: { a: { type: 'string' } } }, value: null },
	{
		name: 'empties nested',
		value: { object: {}, list: [], nothing: null, text: '', inner: { object: {}, list: [[]] } }
	},
	{
		name: 'values that do not match their schema',
		schema: {
			type: 'object',
			properties: {
				object: { type: 'object', properties: { a: { type: 'string' } } },
				list: { type: 'array', items: { type: 'number' } },
				text: { type: 'string' },
				number: { type: 'number' },
				flag: { type: 'boolean' },
				date: { type: 'string', format: 'date' },
				choice: { enum: ['A', 'B'] },
				rows: { type: 'array', items: { type: 'object', properties: { a: { type: 'string' } } } }
			}
		},
		value: {
			object: 'A'.repeat(400),
			list: { not: 'a list', but: { an: 'object' } },
			text: { nested: ['word '.repeat(60)] },
			number: 'word '.repeat(120),
			flag: 'yes',
			date: 'not a date at all, '.repeat(20),
			choice: 'A'.repeat(400),
			rows: ['a', 1, null, ['b'], { a: { deeper: true } }]
		},
		shots: true
	},
	{
		name: 'the dynamic inputs, by schema format',
		schema: {
			type: 'object',
			properties: {
				day: { type: 'string', format: 'date' },
				at: { type: 'string', format: 'date-time' },
				clock: { type: 'string', format: 'time' },
				span: LEAVES[15] ?? true,
				price: { type: 'number', format: 'money' },
				cur: { type: 'string', format: 'currency' },
				zone: { type: 'string', format: 'zone' },
				mail: { type: 'string', format: 'email' },
				site: { type: 'string', format: 'uri' },
				phone: { type: 'string', format: 'phone' },
				long: { type: 'string', maxLength: 5000 },
				level: { enum: ['low', 'high', 'A'.repeat(400)] },
				flag: { type: 'boolean' },
				count: { type: 'integer' }
			}
		},
		value: {
			day: '2026-12-03',
			at: '2026-12-03T04:05:06.000Z',
			clock: '04:05:06',
			span: { from: '2026-01-01', to: '2026-12-31' },
			price: 1234567890123456,
			cur: 'CNY',
			zone: 'Asia/Kuala_Lumpur',
			mail: `${'a'.repeat(120)}@example.com`,
			site: required(HOSTILE[4]),
			phone: '+6591234567',
			long: 'word '.repeat(400),
			level: 'A'.repeat(400),
			flag: true,
			count: 12345678901234567890
		},
		shots: true
	},
	{
		name: 'the dynamic inputs, by kind',
		kind: {
			kind: 'object',
			fields: {
				files: { kind: 'file', many: true, accept: ['*/*'], max: '20MiB' },
				file: { kind: 'file', accept: ['*/*'], max: '20MiB' },
				owner: { kind: 'ref', to: 'party' },
				tags: { kind: 'text', many: true },
				levels: {
					kind: 'enum',
					many: true,
					values: ['low', 'high', 'A'.repeat(120), 'word '.repeat(30)]
				},
				slot: { kind: 'period', of: 'instant' },
				month: { kind: 'date', precision: 'month' },
				price: { kind: 'money', currency: 'CNY' },
				ratio: { kind: 'decimal', scale: 9 },
				formula: { kind: 'text', format: 'cel' },
				days: { kind: 'date', many: true },
				shape: {
					kind: 'union',
					by: 'type',
					arms: { circle: { radius: { kind: 'number' } }, box: { side: { kind: 'number' } } }
				},
				lines: {
					kind: 'object',
					many: true,
					fields: {
						sku: { kind: 'text' },
						qty: { kind: 'int' },
						price: { kind: 'money', currency: 'CNY' }
					}
				}
			}
		},
		value: {
			files: Array.from({ length: 12 }, (_, at) => ({
				id: `f${at}`,
				name: `${'A'.repeat(120)}-${at}.pdf`,
				mime: 'application/pdf',
				size: 123456789
			})),
			file: { id: 'f', name: 'word '.repeat(40) + '.png', mime: 'image/png', size: 1 },
			owner: 'A'.repeat(120),
			tags: [
				'a',
				'A'.repeat(400),
				'word '.repeat(60),
				...Array.from({ length: 40 }, (_, at) => `tag-${at}`)
			],
			levels: ['low', 'A'.repeat(120), 'word '.repeat(30)],
			slot: { start: '2026-12-03T04:05:06.000Z', end: null },
			month: '2026-12-01',
			price: '-1234567890123456789012345678901234567890.12',
			ratio: '-1234567890123456789012345678901234567890.123456789',
			formula: 'record.amount * 2 + '.repeat(40) + '1',
			days: ['2026-12-03', '2026-12-04', '2026-12-05'],
			shape: { type: 'circle', radius: 12345678901234567890 },
			lines: Array.from({ length: 3 }, (_, at) => ({
				sku: 'A'.repeat(80),
				qty: at,
				price: '18000.00'
			}))
		},
		shots: true
	}
];
const FUZZED: readonly Case[] = Array.from({ length: FULL ? 16 : 2 }, (_, seed) => {
	const r = prng(seed + 1);
	// a root that is always a structure: an object of six generated fields
	const schema: Node = {
		type: 'object',
		properties: Object.fromEntries(
			Array.from({ length: 6 }, (_, at) => [propertyName(r, at), schemaOf(r, 1)])
		)
	};
	return { name: `seed ${seed + 1}`, schema, value: valueOf(r, schema), shots: seed < 2 };
});

// ── checks ──
const box = (element: Element) => element.getBoundingClientRect();
const round = (n: number) => Math.round(n);
const label = (element: Element) =>
	`${element.tagName.toLowerCase()}${typeof element.className === 'string' && element.className !== '' ? `.${element.className.split(/\s+/).slice(0, 2).join('.')}` : ''} "${(element.textContent ?? '').trim().slice(0, 16)}"`;
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const frames = () =>
	new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
async function settle() {
	for (let i = 0; i < 3; i++) {
		flushSync();
		await tick();
	}
	await frames();
}

const alpha = (color: string) => {
	const slash = /\/\s*([\d.]+%?)\s*\)/.exec(color);
	if (slash?.[1] !== undefined)
		return slash[1].endsWith('%') ? Number.parseFloat(slash[1]) / 100 : Number(slash[1]);
	const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)/.exec(color);
	return rgba?.[1] === undefined ? (color === 'transparent' ? 0 : 1) : Number(rgba[1]);
};
/** A drawn box: a border on three sides or more, or a shadow that paints. */
function boxed(element: Element): boolean {
	const style = getComputedStyle(element);
	const sides = (['Top', 'Right', 'Bottom', 'Left'] as const).filter(
		(side) =>
			Number.parseFloat(style[`border${side}Width`]) > 0 &&
			style[`border${side}Style`] !== 'none' &&
			alpha(style[`border${side}Color`]) > 0
	).length;
	if (sides >= 3) return true;
	if (style.boxShadow === 'none') return false;
	return style.boxShadow.split(/,(?![^(]*\))/).some((shadow) => {
		const color =
			/(rgba?\([^)]*\)|oklab\([^)]*\)|oklch\([^)]*\)|color\([^)]*\)|transparent)/.exec(
				shadow
			)?.[0] ?? 'rgb(0,0,0)';
		const lengths = shadow.replace(color, '').match(/-?[\d.]+px/g) ?? [];
		return alpha(color) > 0 && lengths.some((length) => Number.parseFloat(length) !== 0);
	});
}
/** What a person operates, whose own box is its affordance: never a card. */
const CONTROL =
	'input, textarea, select, button, [role=combobox], [role=checkbox], [role=switch], [role=spinbutton], [contenteditable], [data-code-box], [data-date-input]';
/**
 * No card in a card: a drawn box inside the renderer that sits in another drawn box. The renderer's own frame is the
 * one container allowed; a control (and what is inside one) is never a card; a mark a line high (a badge, a chip) is
 * one only when the box around it is padded, which is what makes two frames read as nested.
 */
function nestedCards(root: HTMLElement): string[] {
	const faults: string[] = [];
	const frame = root.querySelector('[data-structured-data]');
	for (const element of root.querySelectorAll<HTMLElement>('*')) {
		if (element === frame || element.closest(CONTROL) !== null || !boxed(element)) continue;
		const { width, height } = box(element);
		if (width === 0 || height === 0 || getComputedStyle(element).visibility === 'hidden') continue;
		for (let up = element.parentElement; up !== null && up !== root; up = up.parentElement) {
			if (up.matches(CONTROL) || !boxed(up)) continue;
			const style = getComputedStyle(up);
			const padded = Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingTop) > 0;
			if (up === frame ? height > 44 : padded || height > 44) {
				faults.push(
					`card in card: ${label(element)} ${round(width)}x${round(height)} inside ${label(up)}`
				);
				break;
			}
		}
	}
	return faults;
}

/**
 * Compactness. The bounds, and why:
 * - a scalar leaf row is at most 112px: its label line (16) and gap (8), one control (32) or three lines of read text
 *   (60), its padding (16), and a line of slack for an error or a wrapped label;
 * - a leaf whose editor is a block by nature (a textarea, a code or Markdown editor, a file list, a group of
 *   checkboxes) is at most 320px, past which it must scroll inside itself;
 * - a mark (badge, chip) is one line: 28px;
 * - a read list of plain values is at most eight chips, each one line and at most 12rem: 232px were every chip to
 *   take its own line (8 x 24 and the label);
 * - no level renders more than 100 rows at once (fields of one object, rows of one list, chips of one list);
 * - content keeps max(60% of the frame, 160px) of width at any depth.
 */
const LEAF_ROW = 112,
	BLOCK = 320,
	LIST = 232,
	MARK = 28,
	ROWS = 100;
function sprawl(root: HTMLElement, width: number): string[] {
	const faults: string[] = [];
	for (const row of root.querySelectorAll<HTMLElement>('.structured-field')) {
		if (row.querySelector('.structured-field, table') !== null) continue;
		const block =
			row.querySelector(
				'textarea, [data-code-box], [contenteditable], [role=group]:not([data-readonly]), [data-file-input], [data-file-list], [data-tags]'
			) !== null;
		const limit = block
			? BLOCK
			: row.querySelector('[data-structured-chips]') !== null
				? LIST
				: LEAF_ROW;
		// rows of one grid line share its height: a row is as tall as what it holds, measured there
		const height = [...row.children].reduce((sum, child) => sum + box(child).height, 16);
		if (height > limit)
			faults.push(
				`tall row: ${row.dataset['schemaField']?.slice(-24)} is ${round(height)}px (limit ${limit})`
			);
	}
	for (const mark of root.querySelectorAll<HTMLElement>(
		'[data-enum-value], [data-structured-chips] > *, [data-slot=badge]'
	)) {
		if (box(mark).height > MARK)
			faults.push(`tall mark: ${label(mark)} is ${round(box(mark).height)}px`);
	}
	for (const cell of root.querySelectorAll<HTMLElement>('tbody td'))
		if (
			cell.closest('[data-structured-editor]') === null &&
			box(cell).height > (cell.parentElement?.querySelector('[data-code-box]') == null ? 48 : BLOCK)
		)
			faults.push(`tall cell: ${label(cell)} is ${round(box(cell).height)}px`);
	for (const level of root.querySelectorAll<HTMLElement>(
		'.structured-fields, tbody, [data-structured-chips]'
	))
		if (level.children.length > ROWS)
			faults.push(`unbounded: ${label(level)} renders ${level.children.length} rows at once`);
	// the deepest content still has room: indentation stops growing
	const floor = Math.min(width, Math.max(width * 0.6, 160));
	for (const body of root.querySelectorAll<HTMLElement>('.structured-section-body')) {
		const { width: wide } = box(body);
		if (wide > 0 && wide < floor - 1) {
			faults.push(
				`squeezed: a nested body is ${round(wide)}px of ${width} (floor ${round(floor)})`
			);
			break;
		}
	}
	return faults;
}

/** Every visible element's box, relative to the frame (so a scroll into view moves nothing). */
function boxes(root: HTMLElement): Map<Element, DOMRect> {
	const origin = box(root);
	const held = new Map<Element, DOMRect>();
	for (const element of root.querySelectorAll('*')) {
		const at = box(element);
		if (at.width === 0 && at.height === 0) continue;
		held.set(element, new DOMRect(at.x - origin.x, at.y - origin.y, at.width, at.height));
	}
	return held;
}
function moved(
	before: Map<Element, DOMRect>,
	root: HTMLElement,
	except: Element | null,
	when: string
): string[] {
	const after = boxes(root);
	const faults: string[] = [];
	for (const [element, was] of before) {
		if (except !== null && (except === element || except.contains(element))) continue;
		// CodeMirror lays its lines out over several frames inside its own box; the box itself is held to its place
		if (element.parentElement?.closest('[data-code-box]') != null) continue;
		const now = after.get(element);
		if (now === undefined) {
			if (element.isConnected) faults.push(`shift (${when}): ${label(element)} vanished`);
			continue;
		}
		if (
			[now.x - was.x, now.y - was.y, now.width - was.width, now.height - was.height].some(
				(d) => Math.abs(d) > 1
			)
		)
			faults.push(
				`shift (${when}): ${label(element)} ${round(was.x)},${round(was.y)} ${round(was.width)}x${round(was.height)} -> ${round(now.x)},${round(now.y)} ${round(now.width)}x${round(now.height)}`
			);
		if (faults.length >= 5) break;
	}
	return faults;
}
/** Up to `count` of `all`, spread evenly: hovering a thousand rows proves what hovering sixteen does. */
const sample = <A>(all: readonly A[], count: number): A[] =>
	all.length <= count
		? [...all]
		: Array.from({ length: count }, (_, at) =>
				required(all[Math.floor((at * all.length) / count)])
			);

beforeAll(async () => {
	await page.viewport(1100, 900);
	// the page's fonts load once, before any case draws: a font that arrives after the first paint swaps every line it
	// sets, and that swap is the page's, not the renderer's (a cold browser draws the fallback first)
	const faces: FontFace[] = [];
	document.fonts.forEach((face) => faces.push(face));
	await Promise.all(faces.map((face) => face.load()));
	expect(faces.map((face) => face.status).filter((status) => status !== 'loaded')).toEqual([]);
	expect(faces.length).toBeGreaterThan(0);
});

type Mounted = {
	root: HTMLElement;
	props: { errors: ReadonlyMap<string, string> | undefined };
	shifts(): string[];
	done(): Promise<void>;
};
async function show(item: Case, width: number, editing: boolean): Promise<Mounted> {
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	localStorage.clear();
	const props = reactive<{
		schema: JsonSchema | undefined;
		kind: Kind | undefined;
		value: Value;
		editing: boolean;
		width: number;
		errors: ReadonlyMap<string, string> | undefined;
	}>({
		schema: item.schema,
		kind: item.kind,
		value: item.value,
		editing,
		width,
		errors: undefined
	});
	const view = mount(Harness, { target, props });
	flushSync();
	// Chromium reports a shift of anything already drawn; what the mount itself draws is no shift
	let shifted = 0;
	const movers: string[] = [];
	const observer = PerformanceObserver.supportedEntryTypes.includes('layout-shift')
		? new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) {
					if (!isShift(entry)) continue;
					const shift = entry;
					// CodeMirror lays its lines out over frames inside its own fixed box: that is not the renderer moving
					const own = shift.sources.some(
						(source) => source.node?.parentElement?.closest('[data-code-box]') == null
					);
					if (shift.hadRecentInput !== true && own) {
						shifted += shift.value;
						movers.push(
							...shift.sources.map((source) =>
								source.node instanceof Element ? label(source.node) : String(source.node?.nodeName)
							)
						);
					}
				}
			})
		: undefined;
	observer?.observe({ type: 'layout-shift' });
	await document.fonts.ready;
	await settle();
	return {
		root: required(target.querySelector<HTMLElement>('[data-root]')),
		props,
		shifts: () =>
			shifted === 0 ? [] : [`layout-shift ${shifted}: ${movers.slice(0, 4).join('; ')}`],
		done: async () => {
			observer?.disconnect();
			await unmount(view);
			target.remove();
			document.body.replaceChildren();
			document.documentElement.classList.remove('dark');
			localStorage.clear();
		}
	};
}

for (const item of [...FIXED, ...FUZZED])
	for (const editing of [false, true])
		for (const width of WIDTHS)
			test(`${item.name}: ${editing ? 'edited' : 'read'} at ${width}px`, async () => {
				const view = await show(item, width, editing);
				try {
					const { root } = view;
					expect(root.querySelector('[data-structured-data]')).not.toBeNull();
					const drawn = [...misrendered(root), ...nestedCards(root), ...sprawl(root, width)].slice(
						0,
						12
					);
					if (
						typeof SHOTS === 'string' &&
						SHOTS !== '' &&
						(item.shots === true || drawn.length > 0) &&
						width !== 480
					) {
						const file = `${SHOTS}/${item.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-${editing ? 'edit' : 'read'}-${width}`;
						const shot = required(root.parentElement);
						await page.screenshot({ element: shot, path: `${file}-light.png` });
						document.documentElement.classList.add('dark');
						await frames();
						await page.screenshot({ element: shot, path: `${file}-dark.png` });
						document.documentElement.classList.remove('dark');
						await frames();
					}
					expect(drawn).toEqual([]);

					// nothing moves once drawn: not when data settles, not under a pointer, not on focus
					const first = boxes(root);
					for (let i = 0; i < (FULL ? 4 : 1); i++) await frames();
					const faults = moved(first, root, null, 'settling');
					const controls = [
						...root.querySelectorAll<HTMLElement>(
							'input, textarea, button, [role=combobox], [role=checkbox], summary, a[href]'
						)
					].filter(
						(control) =>
							box(control).width > 0 &&
							!control.matches(':disabled') &&
							control.checkVisibility({ contentVisibilityAuto: true })
					);
					for (const control of sample(controls, FULL ? 12 : 4)) {
						if (faults.length > 0) break;
						const before = boxes(root);
						// a pointer reaches only what is drawn and on top: a control clipped away or under another is not hovered
						window.scrollBy(0, box(control).top - window.innerHeight / 2);
						const at = box(control);
						const hit = document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2);
						// one a scroller holds partly out of view is left where it is: scrolling to it is the pointer's doing
						let inView = true;
						for (let up = control.parentElement; up !== null && up !== root; up = up.parentElement)
							if (
								getComputedStyle(up).overflowX !== 'visible' &&
								(at.left < box(up).left || at.right > box(up).right)
							)
								inView = false;
						if (inView && hit !== null && (control.contains(hit) || hit.contains(control)))
							await userEvent
								.hover(control)
								.catch(() => faults.push(`unhoverable: ${label(control)}`));
						await frame();
						faults.push(...moved(before, root, control, `hover ${label(control)}`));
						control.focus({ preventScroll: true });
						await frame();
						faults.push(...moved(before, root, control, `focus ${label(control)}`));
						control.blur();
					}
					await userEvent.unhover(root);
					expect(faults).toEqual([]);
					expect(view.shifts()).toEqual([]);
				} finally {
					await view.done();
				}
			});

test('validation text and a sibling value move nothing', async () => {
	const item: Case = {
		name: 'validation',
		schema: {
			type: 'object',
			properties: {
				count: { type: 'integer' },
				name: { type: 'string' },
				day: { type: 'string', format: 'date' },
				inner: {
					type: 'object',
					properties: { amount: { type: 'number' }, note: { type: 'string' } }
				}
			},
			required: ['count']
		},
		value: { count: 1, name: 'a', day: '2026-12-03', inner: { amount: 2, note: 'b' } }
	};
	for (const width of WIDTHS) {
		const view = await show(item, width, true);
		try {
			const { root } = view;
			const before = boxes(root);
			// a refusal names three fields
			view.props.errors = new Map([
				['hostile.count', 'word '.repeat(40)],
				['hostile.inner.amount', 'A'.repeat(200)],
				['hostile.day', 'Required']
			]);
			await settle();
			expect(
				moved(before, root, null, `errors at ${width}`).filter(
					(line) => !line.includes('svg') && !line.includes('button')
				)
			).toEqual([]);
			// a number box holding what does not parse, and a sibling typed long
			const [count, name] = [...root.querySelectorAll<HTMLInputElement>('input')];
			const typed = boxes(root);
			await userEvent.fill(required(count), 'not a number');
			await userEvent.fill(required(name), 'word '.repeat(80));
			await settle();
			expect(moved(typed, root, null, `typing at ${width}`)).toEqual([]);
			expect(view.shifts()).toEqual([]);
		} finally {
			await view.done();
		}
	}
});
