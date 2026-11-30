import { required } from './support/required.ts';
import { readFileSync } from 'node:fs';
import { expect, test } from '@effect/vitest';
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
	const table = required(source.match(/\nconst MESSAGES = \{\n([\s\S]*?)\n\};/))[1];
	const catalog = framework_text('zh');
	const placeholders = (value: string) => [...new Set(value.match(/\{\w+\}/g) ?? [])].sort();
	let count = 0;
	for (const match of required(table).matchAll(
		/^\t'([^']+)':\s*('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"),?$/gm
	)) {
		const key = `ui.${match[1]}`;
		expect(catalog[key], key).toBeTruthy();
		expect(placeholders(required(catalog[key])), key).toEqual(placeholders(required(match[2])));
		count++;
	}
	expect(count).toBe([...required(table).matchAll(/^\t'[^']+':/gm)].length);
	expect(framework_text('en')).toEqual({});
});
