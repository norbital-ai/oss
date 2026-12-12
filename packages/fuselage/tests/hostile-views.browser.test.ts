/// <reference types="@vitest/browser-playwright" />
import { expect, test } from 'vitest';
import { Effect, Layer, ManagedRuntime, Schema } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { cdp, page, userEvent } from 'vitest/browser';
import { mount, unmount } from 'svelte';
import type { KindsHost } from '../../ui/src/kinds/context.ts';
import type { RecordCapabilities } from '../../ui/src/record/types.ts';
import Record from '../../ui/tests/hostile-record-harness.svelte';
import Views from '../../ui/tests/hostile-views-harness.svelte';
import { scriptedFuselage } from '../../ui/tests/scripted-fuselage.ts';
import { toast, toasts } from '../../ui/src/toast/toast.svelte.ts';
import { HOSTILE, misrendered } from './support/hostile.ts';
import { required } from './support/required.ts';
import './support/filter-editor.css';

/** Opt-in: `VITE_HOSTILE_SHOTS=<directory under oss>` writes a screenshot of a few cases; a normal run writes none. */
const SHOTS: unknown = import.meta.env['VITE_HOSTILE_SHOTS'];
const shoot = async (target: HTMLElement, name: string, value: string) => {
	if (typeof SHOTS === 'string' && [0, 2, 3, 5].includes(HOSTILE.indexOf(value)))
		await page.screenshot({ element: target, path: `${SHOTS}/${name}-${HOSTILE.indexOf(value)}.png` });
};

const lines = {
	model: 'lines',
	parent: 'job',
	owned: true,
	create: { columns: ['name'] },
	update: { columns: ['name'] },
	delete: true
} as const;
// `total` and `amount` are read but never written: computed columns, read-only in a record that is being edited
const catalog = {
	jobs: {
		label: ['title'],
		search: ['title'],
		fields: {
			title: { kind: 'text' },
			note: { kind: 'text', optional: true },
			total: { kind: 'text' },
			status: { kind: 'enum', values: ['active', 'done'] }
		},
		update: { columns: ['title', 'note'], with: { lines } },
		children: { lines }
	},
	lines: {
		label: ['name'],
		fields: { name: { kind: 'text' }, amount: { kind: 'text' } },
		relations: { job: { targets: ['jobs'] } },
		create: { columns: ['name', 'job'] },
		update: { columns: ['name'] },
		delete: true
	}
} satisfies NonNullable<KindsHost['catalog']>;
const roots = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));
const field = (writable: boolean) => ({ writable, proposal: false, reasons: [] });
const WIDTHS = [320, 640, 1100];

/** One hostile value in every field of the fixture's records, behind the real page client. */
const client = (value: string) =>
	scriptedFuselage({
		catalog,
		answer: (read) => {
			if (read.m === 'history') return [];
			if (read.m === 'aggregate')
				return { rows: [{ key: { status: 'active' }, count: 2 }, { key: { status: 'done' }, count: 1 }], next: null };
			const data: { readonly [model: string]: readonly { readonly [field: string]: string | number }[] } = {
				jobs: ['j1', 'j2'].map((id) => ({ id, revision: 3, title: value, note: value, total: value, status: 'active' })),
				lines: ['l1', 'l2'].map((id) => ({ id, revision: 7, name: value, amount: value, job: 'j1' }))
			};
			return Object.fromEntries(
				Object.keys(roots(read.a[0])).map((root) => [root, { rows: data[root] ?? [], next: null, total: data[root]?.length ?? 0 }])
			);
		},
		capabilities: (model, id): RecordCapabilities => ({
			model,
			id,
			revision: model === 'jobs' ? 3 : 7,
			fields:
				model === 'jobs'
					? { title: field(true), note: field(true), total: field(false) }
					: { name: field(true), amount: field(false), job: field(false) },
			update: { allowed: true, proposal: false, reasons: [] },
			delete: { allowed: true, proposal: false, reasons: [] },
			moves: {},
			proposal_moves: {}
		})
	});

/** Mounts `view` at a viewport that holds `width`, hands its target to `check`, and leaves nothing behind. */
const withPage = async (width: number, check: (target: HTMLElement, dispose: (() => Promise<void>)[]) => Promise<void>) => {
	const previous = { width: innerWidth, height: innerHeight, url: location.href };
	await page.viewport(width + 40, 900);
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const dispose: (() => Promise<void>)[] = [mount_edge(ManagedRuntime.make(Layer.empty))];
	try {
		await check(target, dispose);
	} finally {
		for (const close of dispose.reverse()) await close();
		for (const item of [...toasts]) toast.dismiss(item.id);
		document.body.replaceChildren();
		localStorage.clear();
		history.replaceState(null, '', previous.url);
		await page.viewport(previous.width, previous.height);
	}
};
const box = (element: Element) => element.getBoundingClientRect();
const named = (value: string) => JSON.stringify(value.slice(0, 16));
/** The parts under `target`, each checked inside its own box. */
const partFaults = (target: HTMLElement, value: string) =>
	[...target.querySelectorAll<HTMLElement>('[data-part]')].flatMap((part) =>
		misrendered(part).map((fault) => `${part.dataset['part']} ${named(value)}: ${fault}`)
	);
/** `selector`'s elements under `target` taller or wider than a bound: one value never makes a row, card or chip a page. */
const oversize = (target: HTMLElement, value: string, selector: string, limit: { width?: number; height?: number }) =>
	[...target.querySelectorAll<HTMLElement>(selector)].flatMap((element) => {
		const { width, height } = box(element);
		return (limit.width !== undefined && width > limit.width + 1) || (limit.height !== undefined && height > limit.height + 1)
			? [`${selector} ${named(value)}: ${Math.round(width)}x${Math.round(height)}`]
			: [];
	});

for (const anywhere of [true, false])
	for (const width of WIDTHS)
		test(`views ${anywhere ? 'in a record' : 'on a page'} keep their shape whatever their values hold (${width}px)`, async () => {
			const faults: string[] = [];
			for (const value of HOSTILE)
				await withPage(width, async (target, dispose) => {
					const fixture = await client(value);
					dispose.push(fixture.dispose);
					const view = mount(Views, {
						target,
						props: {
							fuselage: {
								...fixture.fuselage,
								options: () =>
									Effect.succeed({
										fields: [{ label: value || 'Title', path: [{ k: 'field' as const, name: 'title' }], op: 'eq', opLabel: 'is', kind: 'text' }]
									})
							},
							catalog,
							value,
							width,
							anywhere
						}
					});
					dispose.push(() => unmount(view));
					toast.error(value, { description: value, action: { label: value, on_click: () => {} } });
					await expect.poll(() => target.querySelectorAll('[data-part=board] [data-board-card]').length).toBeGreaterThan(0);
					await expect.poll(() => target.querySelectorAll('[data-part=board-grid] [data-board-card]').length).toBeGreaterThan(0);
					await expect.poll(() => target.querySelectorAll('[data-part=table] :is(tbody tr, [data-row-card])').length).toBeGreaterThan(0);
					await expect.poll(() => target.querySelector('[data-part=filter-editor] [data-filter-rows] > *')).not.toBeNull();
					await expect.poll(() => target.querySelector('[data-toast]')).not.toBeNull();
					await shoot(target, `views-${anywhere ? 'record' : 'page'}-${width}`, value);
					// under 48rem a table is its card list, a view's filter shows as chips, and a row's actions open as one menu
					expect(target.querySelectorAll('[data-part=table] [data-table-list] > li').length).toBe(width < 768 ? 3 : 0);
					expect(target.querySelectorAll('[data-part=table] [data-filter-chip]').length).toBe(value === '' ? 0 : 1);
					const opened = async (trigger: string) => {
						// by the element: two columns of one hostile label have one accessible name
						required(target.querySelector<HTMLElement>(trigger)).click();
						await expect.poll(() => document.querySelector('[role=menu]')).not.toBeNull();
						return required(document.querySelector<HTMLElement>('[role=menu]'));
					};
					if (width >= 768) {
						// a hidden column is offered again by its heading, in the menu of another
						const hide = required((await opened('[data-part=table] [data-column-menu=note]')).querySelectorAll<HTMLElement>('[role=menuitem]')[1]);
						hide.click();
						await expect.poll(() => target.querySelector('[data-part=table] [data-column-menu=note]')).toBeNull();
						await userEvent.keyboard('{Escape}');
						await expect.poll(() => document.querySelector('[role=menu]')).toBeNull();
						const columns = await opened('[data-part=table] [data-column-menu=name]');
						expect(columns.querySelectorAll('[role=menuitem]').length).toBe(5);
						if (box(columns).width > 260) faults.push(`column menu ${named(value)}: ${Math.round(box(columns).width)}px wide`);
						faults.push(...misrendered(columns).map((fault) => `column menu ${named(value)}: ${fault}`));
						faults.push(...oversize(columns, value, '[role=menuitem]', { height: 64 }));
						await userEvent.keyboard('{Escape}');
						await expect.poll(() => document.querySelector('[role=menu]')).toBeNull();
					}
					const menu = await opened('[data-part=row-menus] [data-row-menu]');
					if (box(menu).width > 260) faults.push(`row menu ${named(value)}: ${Math.round(box(menu).width)}px wide`);
					faults.push(...misrendered(menu).map((fault) => `row menu ${named(value)}: ${fault}`));
					faults.push(...partFaults(target, value));
					// a toast stays within its place however long its text
					const toaster = required(target.querySelector<HTMLElement>('[data-toaster]'));
					faults.push(...misrendered(toaster).map((fault) => `toast ${named(value)}: ${fault}`));
					faults.push(...oversize(target, value, '[data-toast]', { width: Math.min(384, width + 40), height: 420 }));
					// one value never makes a card, a list row, a chip or a heading a page tall
					faults.push(...oversize(target, value, '[data-part=board] [data-board-card]', { height: 200 }));
					faults.push(...oversize(target, value, '[data-table-list] > li', { height: 120 }));
					faults.push(...oversize(target, value, '[data-filter-chip]', { width, height: 28 }));
					// a footer's range is one line: a selectable table's bar is a size container, which has no width of its own
					faults.push(...oversize(target, value, '[data-range]', { height: 28 }));
					// a heading is one line and no wider than the cells under it may grow; a card list never scrolls sideways
					faults.push(...oversize(target, value, '[data-part=table] thead th', { width: Math.max(440, width / 2), height: 44 }));
					for (const list of target.querySelectorAll<HTMLElement>('[data-table-list]'))
						if (list.scrollWidth > list.clientWidth + 1) faults.push(`card list ${named(value)}: scrolls sideways ${list.scrollWidth} > ${list.clientWidth}`);
					// the app's title keeps its room beside its controls
					for (const title of target.querySelectorAll<HTMLElement>('[data-part^=app-header] h1'))
						if (value.length > 8 && box(title).width < 40) faults.push(`app header ${named(value)}: title squeezed to ${Math.round(box(title).width)}px`);
					faults.push(...oversize(target, value, '[data-view-toolbar], [data-view=table] > :first-child', { height: 160 }));
					faults.push(...oversize(target, value, '[data-part^=app-header]', { height: 160 }));
					faults.push(...oversize(target, value, '[data-part=pager], [data-part=selection]', { height: 120 }));
					faults.push(...oversize(target, value, '[data-view=approval-timeline] > li', { height: 120 }));
				});
			expect(faults).toEqual([]);
		});

for (const mode of ['view', 'edit'] as const)
	for (const width of WIDTHS)
		test(`a record ${mode === 'view' ? 'shown' : 'being edited'} keeps its shape whatever its fields hold (${width}px)`, async () => {
			const faults: string[] = [];
			for (const value of HOSTILE)
				await withPage(width, async (target, dispose) => {
					const fixture = await client(value);
					dispose.push(fixture.dispose);
					const view = mount(Record, { target, props: { fuselage: fixture.fuselage, catalog, value, width, mode } });
					dispose.push(() => unmount(view));
					await expect.poll(() => target.querySelectorAll('[data-child-grid] tbody tr').length).toBe(2);
					await expect.poll(() => target.querySelectorAll('[role=tab]').length).toBeGreaterThan(0);
					await shoot(target, `record-${mode}-${width}`, value);
					faults.push(...partFaults(target, value));
					const part = required(target.querySelector<HTMLElement>('[data-part]'));
					// the frame is the page's: its header, tabs and footer never scroll it sideways or push the footer out
					const frame = required(target.querySelector<HTMLElement>('[data-view=record]'));
					if (frame.scrollWidth > frame.clientWidth + 1) faults.push(`record ${named(value)}: frame scrolls sideways ${frame.scrollWidth} > ${frame.clientWidth}`);
					const foot = required(target.querySelector<HTMLElement>('[data-record-foot]'));
					if (box(foot).bottom > box(part).bottom + 1) faults.push(`record ${named(value)}: footer leaves the page`);
					faults.push(...oversize(target, value, '[data-record-chrome], [data-view=record] > header', { height: 120 }));
					faults.push(...oversize(target, value, '[role=tablist]', { width, height: 96 }));
					faults.push(...oversize(target, value, '[data-record-foot]', { height: 200 }));
					for (const control of foot.querySelectorAll<HTMLElement>('button'))
						if (box(control).width < 40 || box(control).right > box(part).right + 1) faults.push(`record ${named(value)}: footer control squeezed or cut`);
					// the child grid's rows hold one line, as any table's
					faults.push(...oversize(target, value, '[data-child-grid] tbody td', { height: mode === 'view' ? 44 : 56 }));
					const body = required(target.querySelector<HTMLElement>('[data-record-main]'));
					if (box(body).height < 120) faults.push(`record ${named(value)}: body squeezed to ${Math.round(box(body).height)}px`);
				});
			expect(faults).toEqual([]);
		});

test('a narrow touch view keeps filter buttons, selection and the pager inside their rows', async () => {
	const clientBrowser = cdp();
	await clientBrowser.send('Emulation.setTouchEmulationEnabled', { enabled: true });
	try {
		await withPage(320, async (target, dispose) => {
			const value = 'Supply orders';
			const fixture = await client(value);
			dispose.push(fixture.dispose);
			const view = mount(Views, {
				target, props: { fuselage: fixture.fuselage, catalog, value, width: 320, anywhere: false }
			});
			dispose.push(() => unmount(view));
			const get = (selector: string) => required(target.querySelector<HTMLElement>(selector));
			await expect.poll(() => target.querySelector('[data-part=table] [data-filter-chip]')).not.toBeNull();
			const chip = get('[data-part=table] [data-filter-chip]');
			const remove = required(chip.querySelector('button'));
			expect(box(remove).width).toBeGreaterThanOrEqual(44);
			expect(box(remove).height).toBeGreaterThanOrEqual(44);
			expect(box(chip).height).toBeGreaterThanOrEqual(box(remove).height);
			for (const selector of ['[data-part=table] [data-table-list]', '[data-part=pager]', '[data-part=app-header-compact]']) {
				const part = get(selector);
				expect(part.scrollWidth).toBeLessThanOrEqual(part.clientWidth + 1);
			}
			const header = get('[data-part=app-header-compact] [data-compact]');
			expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth + 1);
			expect(box(get('[aria-label=Assistant]')).right).toBeLessThanOrEqual(box(header).right);
			const summary = get('[data-part=metrics]');
			expect(summary.scrollWidth).toBeLessThanOrEqual(summary.clientWidth + 1);
			const metrics = get('[data-metrics]');
			expect(getComputedStyle(metrics).gridTemplateColumns.split(' ')).toHaveLength(2);
			const node = get('[data-view=approval-timeline] [data-node]');
			const marker = required(node.querySelector<HTMLElement>('[data-step-marker]'));
			expect(box(node).width).toBeGreaterThanOrEqual(44);
			expect(box(node).height).toBeGreaterThanOrEqual(44);
			expect(box(marker).width).toBe(24);
			expect(box(marker).height).toBe(24);
			const mode = get('[data-part=table] [data-select-mode]');
			expect(mode.offsetWidth).toBeGreaterThan(0);
			expect(get('[data-part=table] [data-select-page]').offsetWidth).toBe(0);
			mode.click();
			await expect.poll(() => get('[data-part=table] [data-select-page]').offsetWidth).toBeGreaterThan(0);
		});
		for (const mode of ['view', 'edit'] as const) {
			await withPage(320, async (target, dispose) => {
				const value = 'Order';
				const fixture = await client(value);
				dispose.push(fixture.dispose);
				const view = mount(Record, { target, props: { fuselage: fixture.fuselage, catalog, value, width: 320, mode } });
				dispose.push(() => unmount(view));
				await expect.poll(() => target.querySelectorAll('[data-child-grid] tbody tr').length).toBe(2);
				const status = required(target.querySelector<HTMLElement>('[data-form-overview] [data-field=status]'));
				expect(status.hasAttribute('data-field-redacted')).toBe(true);
				expect(status.querySelector('input, button')).toBeNull();
				expect(box(status).bottom).toBeLessThanOrEqual(box(required(target.querySelector<HTMLElement>('[data-section=main]'))).top);
				const tab = required(target.querySelector<HTMLElement>('[role=tab]'));
				expect(box(tab).height).toBe(44);
				expect(box(required(tab.parentElement)).height).toBe(44);
				if (mode === 'view') {
					const field = required(target.querySelector<HTMLElement>('[data-field=title]'));
					expect(field.querySelector('[data-copy-value]')?.textContent?.trim()).toBe(value);
					expect(field.querySelectorAll('button').length).toBe(1);
				} else {
					const input = required(target.querySelector<HTMLElement>('[data-field=title] input'));
					expect(box(input).height).toBe(44);
					expect(parseFloat(getComputedStyle(input).fontSize)).toBeGreaterThanOrEqual(16);
					const amount = required(target.querySelector<HTMLElement>('[data-column-cell=amount] [data-copy-value]'));
					const remove = required(target.querySelector<HTMLElement>('[data-row-trailing] button'));
					expect(box(amount).right).toBeLessThanOrEqual(box(remove).left);
					const edge = box(required(target.querySelector<HTMLElement>('[data-record-chrome]'))).left;
					for (const selector of ['[role=tablist]', '[data-form-overview]', '[data-field=title]', '[data-child-grid]', '[data-record-foot]'])
						expect(box(required(target.querySelector<HTMLElement>(selector))).left, selector).toBeCloseTo(edge, 0);
					const grid = required(target.querySelector<HTMLElement>('[data-child-grid] [data-table-wide]'));
					expect(grid.scrollWidth).toBeLessThanOrEqual(grid.clientWidth + 1);
					const editable = required(grid.querySelector<HTMLInputElement>('input'));
					expect(box(editable).height).toBeGreaterThanOrEqual(44);
					expect(getComputedStyle(editable).borderTopWidth).toBe('0px');
					expect(box(required(grid.querySelector('tbody tr'))).height).toBeLessThanOrEqual(46);
				}
			});
		}
	} finally {
		await clientBrowser.send('Emulation.setTouchEmulationEnabled', { enabled: false });
	}
});

test('record tabs share the frame edge and a matrix editor keeps one stable focus box', async () => {
	await withPage(1100, async (target, dispose) => {
		const value = 'Materials';
		const fixture = await client(value);
		dispose.push(fixture.dispose);
		const view = mount(Record, { target, props: { fuselage: fixture.fuselage, catalog, value, width: 1100, mode: 'edit' } });
		dispose.push(() => unmount(view));
		const get = (selector: string) => required(target.querySelector<HTMLElement>(selector));
		const td = '[data-child-grid] tbody tr:first-child td[data-column-cell=name]';
		await expect.poll(() => target.querySelector(td + ' input')).not.toBeNull();
		const first = get(td);
		const field = required(first.querySelector('input'));
		const below = get('[data-child-grid] tbody tr:nth-child(2) [data-column-cell=name] input');
		const locked = get('[data-child-grid] tbody tr:first-child [data-column-cell=amount]');
		const left = box(get('[data-record-chrome]')).left;
		for (const selector of ['[role=tablist]', '[data-form-overview]', '[data-child-grid]', '[data-record-foot]'])
			expect(box(get(selector)).left, selector).toBeCloseTo(left, 0);
		expect(box(get('[data-field=title]')).left).toBeCloseTo(box(get('[data-section-icon]')).left + 26, 0);
		expect(box(get('[data-child-grid] [data-table-card]')).height).toBeLessThan(130);
		expect(box(get('[data-child-grid] th[data-column=name] [data-column-label]')).left).toBeCloseTo(box(field).left, 0);
		expect(getComputedStyle(field).borderLeftWidth).toBe('0px');
		expect(getComputedStyle(field).paddingLeft).toBe('0px');
		expect(getComputedStyle(locked).backgroundColor).not.toBe(getComputedStyle(first).backgroundColor);
		expect(locked.querySelector('input')).toBeNull();
		const before = box(below).top;
		first.focus();
		await userEvent.keyboard('{F2}');
		expect(document.activeElement).toBe(field);
		await userEvent.keyboard('Replaced');
		expect(field.value).toBe('Replaced');
		expect(box(below).top).toBeCloseTo(before, 1);
		expect(getComputedStyle(first).outlineStyle).toBe('solid');
		await userEvent.keyboard('{Escape}');
		expect(field.value).toBe(value);
		expect(document.activeElement).toBe(first);
		await userEvent.keyboard('{ArrowRight}');
		expect(document.activeElement).toBe(locked);
		await userEvent.keyboard('{Home}');
		expect(document.activeElement).toBe(first);
		await userEvent.keyboard('X');
		expect(field.value).toBe('X');
		await userEvent.keyboard('{Enter}');
		expect(document.activeElement).toBe(below);
		await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
		expect(document.activeElement).toBe(field);
		await userEvent.keyboard('{ArrowDown}');
		expect(document.activeElement).toBe(below);
		await userEvent.keyboard('{Enter}');
		expect(document.activeElement).toBe(below.closest('td'));
		const paste = new DataTransfer();
		paste.setData('text/plain', 'Lamp\t900\nDoor\t1500');
		first.dispatchEvent(new ClipboardEvent('paste', { clipboardData: paste, bubbles: true, cancelable: true }));
		await expect.poll(() => field.value).toBe('Lamp');
		expect(required(below.closest('td')?.querySelector('input') ?? null).value).toBe('Door');
		expect(locked.textContent).toContain(value);
		expect(target.querySelector('[data-view=record]')).not.toBeNull();
	});
});

test('the date matrix advances once, wraps rows and keeps its geometry during edits', async () => {
	await withPage(930, async (target, dispose) => {
		const { default: DateMatrix } = await import('../../ui/src/date-matrix/DateMatrix.svelte');
		const view = mount(DateMatrix, { target, props: {
			title: 'Shifts',
			rows: [{ id: 'r1', label: 'Team A' }, { id: 'r2', label: 'Team B' }],
			columns: [{ id: 'mon', label: 'Monday' }, { id: 'tue', label: 'Tuesday' }],
			value: () => '10',
			on_save: () => {}
		} });
		dispose.push(() => unmount(view));
		const cell = (r: number, c: number) => required(target.querySelector<HTMLElement>(`[data-cell-row="${r}"][data-cell-col="${c}"]`));
		const first = cell(0, 0);
		expect(first.tabIndex).toBe(0);
		const size = box(first);
		first.focus();
		await userEvent.keyboard('{Enter}');
		const input = required(first.querySelector('input'));
		expect(document.activeElement).toBe(input);
		expect(getComputedStyle(input).borderLeftWidth).toBe('0px');
		expect(box(first).width).toBeCloseTo(size.width, 1);
		expect(box(first).height).toBeCloseTo(size.height, 1);
		await userEvent.keyboard('11{Tab}');
		expect(document.activeElement).toBe(cell(0, 1));
		await userEvent.keyboard('{F2}20{Tab}');
		expect(document.activeElement).toBe(cell(1, 0));
		await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
		expect(document.activeElement).toBe(cell(0, 1));
		await userEvent.keyboard('{Enter}21{Enter}');
		expect(document.activeElement).toBe(cell(1, 1));
		await userEvent.keyboard('{Tab}');
		expect(document.activeElement).not.toBe(cell(1, 1));
		await page.viewport(320, 720);
		const narrow = target.querySelectorAll<HTMLInputElement>('[data-matrix-mobile] input');
		await expect.poll(() => required(narrow[0]).offsetHeight).toBeGreaterThan(0);
		const mobile = required(narrow[0]);
		mobile.focus();
		mobile.select();
		await userEvent.keyboard('17{Escape}');
		expect(mobile.value).toBe('11');
		await userEvent.keyboard('{Enter}');
		expect(document.activeElement).toBe(narrow[1]);
	});
});

test('an inline table commits to the next cell without stealing focus back', async () => {
	await withPage(900, async (target, dispose) => {
		const { default: Table } = await import('../../ui/src/table/Table.svelte');
		const { default: Harness } = await import('../../ui/tests/view-harness.svelte');
		const fixture = await client('Job');
		dispose.push(fixture.dispose);
		const view = mount(Harness, { target, props: {
			fuselage: fixture.fuselage, catalog, part: 'table', view: Table,
			props: { of: 'jobs', columns: ['title', 'note'], layout: 'grid', inline_edit: true, toolbar: false }
		} });
		dispose.push(() => unmount(view));
		await expect.poll(() => target.querySelectorAll('tbody td[data-column-cell]').length).toBe(4);
		const cells = target.querySelectorAll<HTMLElement>('tbody td[data-column-cell]');
		const first = required(cells[0]);
		first.focus();
		await userEvent.keyboard('{F2}');
		expect(document.activeElement).toBe(first.querySelector('input'));
		await userEvent.keyboard('Order 2{Tab}');
		expect(document.activeElement).toBe(cells[1]);
		await userEvent.keyboard('{Enter}Memo{Enter}');
		expect(document.activeElement).toBe(cells[3]);
		await userEvent.keyboard('{Enter}Other{Escape}');
		expect(document.activeElement).toBe(cells[3]);
		expect(target.querySelector('[data-inline-editor]')).toBeNull();
	});
});
