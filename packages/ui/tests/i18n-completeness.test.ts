import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, it } from '@effect/vitest';
import { Effect, Fiber } from 'effect';
import { UI_TEXT } from '../src/i18n.ts';
import { UI_ZH, VIEW_ZH } from '../src/i18n-zh.ts';
import { MESSAGES } from '../src/text/messages.ts';
import { confirm_action } from '../src/primitives/dialog/confirm.ts';
import { element } from './elements.ts';
import { browser, textOf } from './view-fixture.ts';

const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./i18n-completeness-harness.svelte');

const disposals: (() => Promise<void>)[] = [];
const settle = async () => {
	for (let i = 0; i < 4; i++) {
		flushSync();
		await tick();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	flushSync();
};

afterEach(async () => {
	for (const dispose of disposals.splice(0).reverse()) await dispose();
	document.body.replaceChildren();
});

const placeholders = (text: string): readonly string[] =>
	[...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? ''))].sort();

it('UI_TEXT and UI_ZH have 100% key parity, placeholder parity, and non-empty values', () => {
	const enEntries = new Map(Object.entries(UI_TEXT));
	const zhEntries = new Map(Object.entries(UI_ZH));
	assert.deepEqual([...zhEntries.keys()].sort(), [...enEntries.keys()].sort());

	for (const [key, en] of enEntries) {
		const zh = zhEntries.get(key) ?? '';
		assert.ok(en.trim().length > 0, `UI_TEXT.${key} must be non-empty`);
		assert.ok(zh.trim().length > 0, `UI_ZH.${key} must be non-empty`);
		assert.deepEqual(
			placeholders(zh),
			placeholders(en),
			`UI_ZH.${key} placeholder mismatch (en=${JSON.stringify(en)}, zh=${JSON.stringify(zh)})`
		);
	}
});

it('MESSAGES (ui.*) and VIEW_ZH have 100% key parity, placeholder parity, and non-empty values', () => {
	const enEntries = new Map(Object.entries(MESSAGES).map(([k, v]) => [`ui.${k}`, v] as const));
	const zhEntries = new Map(Object.entries(VIEW_ZH));
	assert.deepEqual([...zhEntries.keys()].sort(), [...enEntries.keys()].sort());

	for (const [zhKey, en] of enEntries) {
		const zh = zhEntries.get(zhKey) ?? '';
		assert.ok(en.trim().length > 0, `MESSAGES.${zhKey} must be non-empty`);
		assert.ok(zh.trim().length > 0, `VIEW_ZH.${zhKey} must be non-empty`);
		assert.deepEqual(
			placeholders(zh),
			placeholders(en),
			`VIEW_ZH.${zhKey} placeholder mismatch (en=${JSON.stringify(en)}, zh=${JSON.stringify(zh)})`
		);
	}
});

it('UI_ZH and VIEW_ZH follow the canonical Chinese glossary and typography rules', () => {
	assert.equal(VIEW_ZH['ui.record.actor.envoy'], '渠道助手');
	assert.equal(VIEW_ZH['ui.record.erased'], '已擦除');
	assert.equal(VIEW_ZH['ui.approval.status.Rejected'], '已驳回');
	assert.equal(VIEW_ZH['ui.approval.decision.reject'], '驳回');
	assert.equal(VIEW_ZH['ui.record.requestApproval'], '提交审批');
	assert.equal(VIEW_ZH['ui.outcome.pending'], '已提交审批');
	assert.equal(VIEW_ZH['ui.record.restoreSkip.no_grant'], '您无权修改此字段');
	assert.equal(UI_ZH.requestApproval, '提交审批');
	assert.equal(UI_ZH.envStaging, '预发布');
	assert.equal(UI_ZH.envLocal, '本地');
	assert.equal(UI_ZH.envPreview, '预览');
	assert.equal(UI_ZH.envProduction, '生产');

	const allZh: readonly [string, string][] = [
		...Object.entries(UI_ZH).map(([k, v]): [string, string] => [`UI_ZH.${k}`, v]),
		...Object.entries(VIEW_ZH).map(([k, v]): [string, string] => [`VIEW_ZH.${k}`, v])
	];
	for (const [key, value] of allZh) {
		assert.ok(!value.includes('你'), `${key} uses informal "你" instead of "您": ${value}`);
		assert.ok(!value.includes('已抹除'), `${key} uses "已抹除" instead of "已擦除": ${value}`);
		assert.ok(!value.includes('使者'), `${key} uses "使者" instead of "渠道助手": ${value}`);
		assert.ok(!value.includes('请求审批'), `${key} uses "请求审批" instead of "提交审批": ${value}`);
		assert.ok(!/[\u4e00-\u9fff]\.\s/.test(value), `${key} contains ASCII ". " after CJK: ${value}`);
	}

	for (const [key, value] of Object.entries(VIEW_ZH)) {
		if (key.startsWith('ui.child.') || key.includes('relation') || key.includes('link')) {
			assert.ok(!value.includes('链接'), `${key} uses "链接" instead of "关联" for relations: ${value}`);
		}
	}
});

it.live('set_ui_text updates reactively without remounting and propagates to confirm_action', () =>
	Effect.gen(function* () {
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(Harness, { target });
		let disposed = false;
		const cleanup = async () => {
			if (disposed) return;
			disposed = true;
			await unmount(app);
			target.remove();
		};
		disposals.push(cleanup);
		yield* browser(settle);

		assert.equal(textOf(element(target, '[data-ui-cancel]')), UI_TEXT.cancel);
		assert.equal(textOf(element(target, '[data-ui-close]')), UI_TEXT.close);
		assert.equal(textOf(element(target, '[data-ui-staging]')), UI_TEXT.envStaging);

		// Switch locale reactively without remounting
		element<HTMLButtonElement>(target, '[data-locale-zh]').click();
		yield* browser(settle);

		assert.equal(textOf(element(target, '[data-ui-cancel]')), UI_ZH.cancel);
		assert.equal(textOf(element(target, '[data-ui-close]')), UI_ZH.close);
		assert.equal(textOf(element(target, '[data-ui-staging]')), UI_ZH.envStaging);

		// confirm_action mounts on document.body and must inherit the active browser ui_text
		const zhFiber = yield* Effect.forkChild(
			confirm_action({
				title: '删除记录？',
				confirm_label: '删除',
				destructive: true
			})
		);
		yield* browser(settle);

		const cancelBtn = element<HTMLButtonElement>(document, '[data-confirm-cancel]');
		assert.equal(textOf(cancelBtn), UI_ZH.cancel);
		const closeSr = element<HTMLElement>(document, '[data-confirm-dialog] .sr-only');
		assert.equal(textOf(closeSr), UI_ZH.close);

		cancelBtn.click();
		const zhConfirmed = yield* Fiber.join(zhFiber);
		assert.equal(zhConfirmed, false);
		yield* browser(settle);

		// After the provider unmounts, confirm_action falls back cleanly to English
		yield* browser(cleanup);
		const enFiber = yield* Effect.forkChild(
			confirm_action({
				title: 'Delete record?',
				confirm_label: 'Delete',
				destructive: true
			})
		);
		yield* browser(settle);

		const enCancelBtn = element<HTMLButtonElement>(document, '[data-confirm-cancel]');
		assert.equal(textOf(enCancelBtn), UI_TEXT.cancel);
		enCancelBtn.click();
		const enConfirmed = yield* Fiber.join(enFiber);
		assert.equal(enConfirmed, false);
	})
);
