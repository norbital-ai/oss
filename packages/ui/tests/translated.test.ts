// A text kept in several languages: a list draws the reader's with a mark over the original, copying and editing keep
// what was written, and a form edits the original with the translation beside it.
import './dom.ts';
import assert from 'node:assert/strict';
import { expect, it, vi } from '@effect/vitest';
import { element } from './elements.ts';
import { browser, viewFixture } from './view-fixture.ts';
import type { ViewPart } from './view-harness.svelte';
import type { KindsHost } from '../src/kinds/context.ts';
import { in_language, translation } from '../src/i18n.ts';

const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./view-harness.svelte');
const { default: Table } = await import('../src/table/Table.svelte');
const { default: Board } = await import('../src/board/Board.svelte');
const { default: Form } = await import('../src/form/form.svelte');

const row = {
	id: '0190f1e2-3c4d-7e8f-9a0b-1c2d3e4f5a6b',
	revision: 1,
	title: '水泵阀门漏水',
	note: 'Second floor',
	status: 'todo',
	$i18n: { title: { of: 'zh', en: 'Water pump valve leaking' }, note: { of: 'en', zh: '二楼' } }
};
const catalog = {
	jobs: {
		label: ['note'],
		fields: {
			title: { kind: 'text' },
			note: { kind: 'text' },
			status: { kind: 'enum', values: ['todo'] }
		},
		update: { columns: ['title', 'note'] }
	}
} satisfies NonNullable<KindsHost['catalog']>;
const count = (root: ParentNode, selector: string) => root.querySelectorAll(selector).length;
const toolbar = { title: false, search: false, filter: false, export: false, new: false } as const;

/** Mounts one view of the row for a reader of English, and waits until it shows `text`. */
const shown = async (
	view: ViewPart,
	text: string,
	check: (target: HTMLElement) => Promise<void>
) => {
	const { fuselage } = await viewFixture({
		catalog,
		read: () => ({ rows: [row], next: null }),
		get: () => row,
		aggregate: () => ({ rows: [{ key: { status: 'todo' }, count: 1 }], next: null })
	});
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(Harness, { target, props: { fuselage, catalog, ...view } });
	try {
		await vi.waitFor(async () => {
			flushSync();
			await tick();
			assert.ok(target.textContent?.includes(text));
		});
		await check(target);
	} finally {
		await unmount(app);
		target.remove();
		localStorage.clear();
	}
};

it('a translation is read by the language of a locale, and never replaces a text being changed', () => {
	expect(translation(row.$i18n, 'title', 'en-SG')).toBe('Water pump valve leaking');
	expect(translation(row.$i18n, 'title', 'zh')).toBeUndefined();
	expect(in_language(row, 'en').title).toBe('Water pump valve leaking');
	expect(in_language(row, 'en', { title: '水泵' })).toBe(row);
	expect(in_language(row, 'ja')).toBe(row);
});

const lists: readonly ViewPart[] = [
	{
		part: 'table',
		view: Table,
		props: { of: 'jobs', columns: ['title', 'note'], inline_edit: true, toolbar }
	},
	{
		part: 'board',
		view: Board,
		props: { of: 'jobs', by: 'status', card: ['title', 'note'], toolbar }
	}
];
for (const list of lists)
	it.live(`a ${list.part} draws the reader's language and shows the original when asked`, () =>
		browser(() =>
			shown(list, 'Water pump valve leaking', async (target) => {
				// the note was written in the reader's language: it has no mark
				expect(count(target, '[data-translated]')).toBe(1);
				expect(target.textContent).not.toContain(row.title);
				if (list.part === 'table') {
					element(target, 'td[data-column-cell=title]').focus();
					flushSync();
					const clipboardData = new DataTransfer();
					element(target, 'td[data-column-cell=title]').dispatchEvent(
						new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true })
					);
					expect(clipboardData.getData('text/plain')).toBe(row.title);
				}
				element<HTMLButtonElement>(target, '[data-translated] button').click();
				await vi.waitFor(() => {
					flushSync();
					expect(element(document.body, '[data-original]').textContent).toBe(row.title);
				});
			})
		)
	);

it.live('a form edits the original with the translation beside it, until the text changes', () =>
	browser(() =>
		shown(
			{ part: 'form', view: Form, props: { of: 'jobs', id: row.id, fields: ['title', 'note'] } },
			'Water pump valve leaking',
			async (target) => {
				const beside = () => count(target, '[data-field-translation]');
				expect(beside()).toBe(1);
				const input = element<HTMLInputElement>(target, '[data-field=title] input');
				expect(input.value).toBe(row.title);
				input.value = '水泵';
				input.dispatchEvent(new Event('input', { bubbles: true }));
				await tick();
				flushSync();
				expect(beside()).toBe(0);
			}
		)
	)
);
