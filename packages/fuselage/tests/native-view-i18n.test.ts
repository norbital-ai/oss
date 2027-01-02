import { required } from './support/required.ts';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@effect/vitest';
import { ANSWERED, FIXED } from '../src/engine/agent/replies.ts';
import { framework_text, use_framework_zh, workspace_text } from '../src/shell/i18n.ts';
import * as shellZh from '../src/shell/i18n-zh.ts';
import * as uiZh from '@norbital-ai/ui/i18n-zh';

use_framework_zh(shellZh, uiZh);

test('the workspace catalog selects the viewer locale over the base', () => {
	expect(workspace_text({ a: 'A', b: 'B' }, { zh: { b: '乙' } }, 'zh')).toEqual({
		a: 'A',
		b: '乙'
	});
	expect(workspace_text({ a: 'A' }, { zh: { a: '甲' } }, 'zh-SG')).toEqual({ a: '甲' });
	expect(workspace_text({ a: 'A' }, { zh: { a: '甲' } }, 'en')).toEqual({ a: 'A' });
});

test('Chinese framework catalog covers native view messages and retains their placeholders', () => {
	// `msg(fuselage, key)` reads its English fallback from the ui's one MESSAGES table
	const source = readFileSync(new URL('../../ui/src/text/messages.ts', import.meta.url), 'utf8');
	const table = required(
		source.match(/\n(?:export )?const MESSAGES = \{\n([\s\S]*?)\n\}(?: as const)?;/)
	)[1];
	const catalog = framework_text('zh');
	const placeholders = (value: string) => [...new Set(value.match(/\{\w+\}/g) ?? [])].sort();
	let count = 0;
	for (const match of required(table).matchAll(
		/^\t'([^']+)':\s*(?:\n\t\t)?('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"),?$/gm
	)) {
		const key = `ui.${match[1]}`;
		expect(catalog[key], key).toBeTruthy();
		expect(placeholders(required(catalog[key])), key).toEqual(placeholders(required(match[2])));
		count++;
	}
	expect(count).toBe([...required(table).matchAll(/^\t'[^']+':/gm)].length);
	expect(framework_text('en')).toEqual({});
});

const walkFiles = (dir: string, predicate: (path: string) => boolean): string[] => {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) out.push(...walkFiles(path, predicate));
		else if (predicate(path)) out.push(path);
	}
	return out;
};

test('SHELL_ZH has placeholder parity, no duplicate keys, and obeys canonical glossary rules', () => {
	const placeholders = (value: string) =>
		[...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
	const forbidden = [
		'使者',
		'子代理',
		'主代理',
		'词元',
		'分诊',
		'聚类',
		'「',
		'」',
		'……',
		'你',
		'指挥中心',
		'Foundry',
		'徽标',
		'寄出',
		'派单',
		'收录时间',
		'更新插入',
		'回合',
		'线程'
	];

	for (const [key, value] of Object.entries(shellZh.SHELL_ZH)) {
		expect(value.trim(), `empty translation for ${key}`).not.toBe('');
		expect(placeholders(value), `placeholder mismatch for ${key}`).toEqual(placeholders(key));
		for (const term of forbidden) {
			expect(value, `forbidden term "${term}" in translation of "${key}"`).not.toContain(term);
		}
	}
});

test('SHELL_ZH holds each fixed reply of Norbius', () => {
	for (const reply of [...Object.values(FIXED), ANSWERED])
		expect(shellZh.SHELL_ZH[reply] ?? '', reply).toMatch(/\p{Script=Han}/u);
});

test('SHELL_ZH covers all static and ternary t() keys across shell, page, WorkspaceOperations, and system descriptions', () => {
	const srcRoot = fileURLToPath(new URL('../src', import.meta.url));
	const workspaceOps = fileURLToPath(
		new URL('../../ui/src/workspaces/WorkspaceOperations.svelte', import.meta.url)
	);
	const files = [
		...walkFiles(join(srcRoot, 'shell'), (p) => p.endsWith('.ts') || p.endsWith('.svelte')),
		...walkFiles(join(srcRoot, 'page'), (p) => p.endsWith('.ts') || p.endsWith('.svelte')),
		workspaceOps
	];

	const staticCall = /\b(?:t|tr)\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
	const ternaryCall =
		/\bt\([^()]*\?\s*(["'])((?:\\.|(?!\1)[^\\])*)\1\s*:\s*(["'])((?:\\.|(?!\3)[^\\])*)\3/g;
	const catalog = shellZh.SHELL_ZH;
	const isScoped = (key: string) =>
		key.startsWith('ui.') || key.startsWith('models.') || key.startsWith('automations.');

	const missing: string[] = [];
	for (const file of files) {
		const source = readFileSync(file, 'utf8');
		for (const match of source.matchAll(staticCall)) {
			const rawKey = match[2];
			if (rawKey === undefined || rawKey.includes('${')) continue;
			const key = rawKey.replace(/\\(.)/g, '$1');
			if (!Object.hasOwn(catalog, key) && !isScoped(key)) missing.push(`${key} (${file})`);
		}
		for (const match of source.matchAll(ternaryCall)) {
			for (const rawKey of [match[2], match[4]]) {
				if (rawKey === undefined) continue;
				const key = rawKey.replace(/\\(.)/g, '$1');
				if (!Object.hasOwn(catalog, key) && !isScoped(key)) missing.push(`${key} (${file})`);
			}
		}
	}

	for (const file of walkFiles(
		join(srcRoot, 'system'),
		(p) => p.endsWith('+model.ts') || p.endsWith('+integration.ts')
	)) {
		const match = readFileSync(file, 'utf8').match(
			/\bdescription:\s*(["'])((?:\\.|(?!\1)[^\\])*)\1/
		);
		if (match?.[2] !== undefined) {
			const desc = match[2].replace(/\\(.)/g, '$1');
			if (!Object.hasOwn(catalog, desc)) missing.push(`${desc} (${file})`);
		}
	}

	expect(missing).toEqual([]);
});
