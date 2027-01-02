// Skill folders for file runs: a CommonJS report with siblings and a vendored dayjs-like package, an ES
// module with top-level await and an ES-module-only package, and what an author gets wrong.
import { Effect } from 'effect';
import { tree_digest } from '@norbital-ai/host-api';
import type { Skill } from '../../src/engine/agent/tools.ts';
import { Port } from '@norbital-ai/host-api';

const lines = (...text: readonly string[]) => `${text.join('\n')}\n`;
export type Tree = { readonly [path: string]: string };

export const REPORT: Tree = {
	'SKILL.md': lines(
		'---',
		'description: Monthly sales report',
		'---',
		'## Run',
		'run_js { stored_script: "report/scripts/report.js", args: ["/in/sales.csv", "/out/summary.json"] }'
	),
	'scripts/report.js': lines(
		"const fs = require('fs');",
		"const path = require('path');",
		"const { summarize } = require('./lib/summarize');",
		"const dayjs = require('dayjs');",
		'const [input, out] = process.argv.slice(2);',
		"const rows = fs.readFileSync(input, 'utf8').trim().split('\\n').slice(1).map((line) => line.split(','));",
		'const summary = summarize(rows);',
		"summary.month = dayjs('2026-10-01').format('MMMM YYYY');",
		"summary.digest = Buffer.from(JSON.stringify(summary.totals)).toString('base64');",
		'fs.mkdirSync(path.dirname(out), { recursive: true });',
		'fs.writeFileSync(out, JSON.stringify(summary));',
		"console.log('wrote ' + path.basename(out) + ': ' + summary.count + ' rows');"
	),
	'scripts/lib/summarize.js': lines(
		"const { round } = require('../../shared');",
		'module.exports.summarize = (rows) => {',
		'  const totals = {};',
		'  for (const [region, amount] of rows) totals[region] = round((totals[region] ?? 0) + Number(amount));',
		'  return { count: rows.length, totals };',
		'};'
	),
	'shared/index.js': lines('exports.round = (x) => Math.round(x * 100) / 100;'),
	// a vendored package as npm lays it out: its own package.json naming its main file
	'node_modules/dayjs/package.json': lines(
		'{ "name": "dayjs", "version": "1.11.0", "main": "dayjs.min.js" }'
	),
	'node_modules/dayjs/dayjs.min.js': lines(
		"var MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];",
		'module.exports = function dayjs(iso) {',
		"  var parts = iso.split('-').map(Number);",
		"  return { format: function () { return MONTHS[parts[1] - 1] + ' ' + parts[0]; } };",
		'};'
	)
};
export const RENDER: Tree = {
	'SKILL.md': lines('---', 'description: Render notes as a page', '---'),
	'scripts/render.mjs': lines(
		"import { readFile, writeFile } from 'node:fs/promises';",
		"import { parse } from 'mdlite';",
		"import { title } from './lib/title.mjs';",
		"import helpers from './lib/helpers.cjs';",
		"const md = await readFile('notes.md', 'utf8');",
		"await writeFile('/out/page.html', helpers.wrap(parse(md)));",
		'console.log(title(md));'
	),
	'scripts/lib/title.mjs': lines('export const title = (md) => md.match(/^# (.+)$/m)[1];'),
	'scripts/lib/helpers.cjs': lines(
		"module.exports = { wrap: (html) => '<main>' + html + '</main>' };"
	),
	'notes.md': lines('# October review', '', 'Sales rose.'),
	// an ES-module-only package: `exports` by condition, no main
	'node_modules/mdlite/package.json': lines(
		'{ "name": "mdlite", "type": "module", "exports": { ".": { "import": "./index.mjs" } } }'
	),
	'node_modules/mdlite/index.mjs': lines(
		"export const parse = (md) => md.trim().split('\\n').filter(Boolean).map((l) => l.startsWith('# ') ? '<h1>' + l.slice(2) + '</h1>' : '<p>' + l + '</p>').join('');"
	)
};

/** What an author gets wrong: each entry fails at bundling, or at run time at its line. */
export const BROKEN: Tree = {
	'SKILL.md': lines('---', 'description: Mistakes', '---'),
	'scripts/broken.mjs': lines("import { parse } from './lib/bad.mjs';", "console.log(parse('x'));"),
	'scripts/lib/bad.mjs': lines(
		'export function parse(text) {',
		'  const words = text.split(" ");',
		'  return words.map((w) => w.length +);',
		'}'
	),
	'scripts/missing.mjs': lines(
		"import { title } from './lib/title.mjs';",
		"import { nothing } from './lib/nowhere.mjs';",
		'console.log(title, nothing);'
	),
	'scripts/lib/title.mjs': lines('export const title = (md) => md;'),
	'scripts/no-export.mjs': lines(
		"import { title, subtitle } from './lib/title.mjs';",
		'console.log(title, subtitle);'
	),
	'scripts/escape.mjs': lines(
		"import hosts from '../../../../../etc/hosts';",
		'console.log(hosts);'
	),
	'scripts/spawn.mjs': lines(
		"import { execSync } from 'node:child_process';",
		"console.log(execSync('id'));"
	),
	'scripts/throws.js': lines(
		"const { explode } = require('./lib/explode');",
		"explode({ code: 'E1' });"
	),
	'scripts/lib/explode.js': lines(
		'exports.explode = (ctx) => {',
		"  const label = 'stage ' + ctx.code;",
		'  if (label) {',
		"    throw new Error('failed at ' + label);",
		'  }',
		'};'
	),
	'scripts/os.js': lines("const os = require('os');", 'console.log(os.platform());'),
	'scripts/exit.js': lines("console.log('leaving');", 'process.exit(3);')
};

const encoder = new TextEncoder();
/** A tree as the bundler takes it: every file by its path. */
export const files_of = (tree: Tree): (readonly [string, Uint8Array])[] =>
	Object.entries(tree).map(([path, text]): readonly [string, Uint8Array] => [
		path,
		encoder.encode(text)
	]);
/** A tree as the agent holds a skill: its listing, digest and each file's bytes. */
export const skill_of = (tree: Tree): Skill => {
	const files = new Map(files_of(tree));
	return {
		text: tree['SKILL.md'] ?? '',
		digest: tree_digest(files),
		files: [...files.keys()].sort(),
		read: (path) => {
			const bytes = files.get(path);
			return bytes === undefined
				? Port.unavailable('skill', `no file ${path}`)
				: Effect.succeed(bytes);
		}
	};
};

// Synthetic private programs for the file-id route. No image or simulation operation is registered.
export const TRIM = `
import { decode, encode } from 'fast-png';
export function crop(bytes: Uint8Array) {
	const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const w = header.getUint32(16), h = header.getUint32(20);
	if (!w || !h || w > 4_000_000 / h) throw Error('pixel budget exceeded');
	const { data, channels, depth } = decode(bytes);
	if (channels !== 4 || depth !== 8) throw Error('expected RGBA8');
	let left = w, top = h, right = -1, bottom = -1;
	for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
		if (data[(y * w + x) * 4 + 3] === 0) continue;
		left = Math.min(left,x); top = Math.min(top,y);
		right = Math.max(right,x); bottom = Math.max(bottom,y);
	}
	if (right < left) return { width: w, height: h, data };
	const width = right - left + 1, height = bottom - top + 1;
	const pixels = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++) {
		const start = ((top + y) * w + left) * 4;
		pixels.set(data.subarray(start, start + width * 4), y * width * 4);
	}
	return { width, height, data: pixels };
}
export function png(image) {
	return { files: [{ name: 'output.png', base64: Buffer.from(encode({ ...image, channels: 4, depth: 8 })).toString('base64') }] };
}
export default input => png(crop(input.files[0].bytes));
`;

export const CONTACT = `
import { crop, png } from './trim';
export default ({ files }) => {
	const images = files.map(f => crop(f.bytes));
	const width = images.reduce((n, im) => n + im.width, 0), height = Math.max(...images.map(im => im.height));
	if (width > 4_000_000 / height) throw Error('sheet too large');
	const data = new Uint8Array(width * height * 4);
	let x = 0;
	for (const im of images) {
		for (let y = 0; y < im.height; y++) {
			const stride = im.width * 4;
			data.set(im.data.subarray(y * stride, (y+1) * stride), (y * width + x) * 4);
		}
		x += im.width;
	}
	return png({ width, height, data });
};
`;
