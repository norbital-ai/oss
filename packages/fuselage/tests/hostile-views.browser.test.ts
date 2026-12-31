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
import View from '../../ui/tests/view-harness.svelte';
import Table from '../../ui/src/table/Table.svelte';
import { scriptedFuselage } from '../../ui/tests/scripted-fuselage.ts';
import { toast, toasts } from '../../ui/src/toast/toast.svelte.ts';
import { HOSTILE, misrendered } from './support/hostile.ts';
import { required } from './support/required.ts';
import './support/filter-editor.css';

/** Opt-in: `VITE_HOSTILE_SHOTS=<directory under oss>` writes a screenshot of a few cases; a normal run writes none. */
const SHOTS: unknown = import.meta.env['VITE_HOSTILE_SHOTS'];
const shoot = async (target: HTMLElement, name: string, value: string) => {
	if (typeof SHOTS === 'string' && [0, 2, 3, 5].includes(HOSTILE.indexOf(value)))
		await page.screenshot({
			element: target,
			path: `${SHOTS}/${name}-${HOSTILE.indexOf(value)}.png`
		});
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
				return {
					rows: [
						{ key: { status: 'active' }, count: 2 },
						{ key: { status: 'done' }, count: 1 }
					],
					next: null
				};
			const data: {
				readonly [model: string]: readonly { readonly [field: string]: string | number }[];
			} = {
				jobs: ['j1', 'j2'].map((id) => ({
					id,
					revision: 3,
					title: value,
					note: value,
					total: value,
					status: 'active'
				})),
				lines: ['l1', 'l2'].map((id) => ({
					id,
					revision: 7,
					name: value,
					amount: value,
					job: 'j1'
				}))
			};
			return Object.fromEntries(
				Object.keys(roots(read.a[0])).map((root) => [
					root,
					{ rows: data[root] ?? [], next: null, total: data[root]?.length ?? 0 }
				])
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
const withPage = async (
	width: number,
	check: (target: HTMLElement, dispose: (() => Promise<void>)[]) => Promise<void>
) => {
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
const oversize = (
	target: HTMLElement,
	value: string,
	selector: string,
	limit: { width?: number; height?: number }
) =>
	[...target.querySelectorAll<HTMLElement>(selector)].flatMap((element) => {
		const { width, height } = box(element);
		return (limit.width !== undefined && width > limit.width + 1) ||
			(limit.height !== undefined && height > limit.height + 1)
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
										fields: [
											{
												label: value || 'Title',
												path: [{ k: 'field' as const, name: 'title' }],
												op: 'eq',
												opLabel: 'is',
												kind: 'text'
											}
										]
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
					await expect
						.poll(() => target.querySelectorAll('[data-part=board] [data-board-card]').length)
						.toBeGreaterThan(0);
					await expect
						.poll(() => target.querySelectorAll('[data-part=board-grid] [data-board-card]').length)
						.toBeGreaterThan(0);
					await expect
						.poll(
							() =>
								target.querySelectorAll('[data-part=table] :is(tbody tr, [data-row-card])').length
						)
						.toBeGreaterThan(0);
					await expect
						.poll(() => target.querySelector('[data-part=filter-editor] [data-filter-rows] > *'))
						.not.toBeNull();
					await expect.poll(() => target.querySelector('[data-toast]')).not.toBeNull();
					await shoot(target, `views-${anywhere ? 'record' : 'page'}-${width}`, value);
					// under 48rem a table is its card list, a view's filter shows as chips, and a row's actions open as one menu
					expect(target.querySelectorAll('[data-part=table] [data-table-list] > li').length).toBe(
						width < 768 ? 3 : 0
					);
					expect(target.querySelectorAll('[data-part=table] [data-filter-chip]').length).toBe(
						value === '' ? 0 : 1
					);
					const opened = async (trigger: string) => {
						// by the element: two columns of one hostile label have one accessible name
						required(target.querySelector<HTMLElement>(trigger)).click();
						await expect.poll(() => document.querySelector('[role=menu]')).not.toBeNull();
						return required(document.querySelector<HTMLElement>('[role=menu]'));
					};
					if (width >= 768) {
						// a hidden column is offered again by its heading, in the menu of another
						const hide = required(
							(
								await opened('[data-part=table] [data-column-menu=note]')
							).querySelectorAll<HTMLElement>('[role=menuitem]')[1]
						);
						hide.click();
						await expect
							.poll(() => target.querySelector('[data-part=table] [data-column-menu=note]'))
							.toBeNull();
						await userEvent.keyboard('{Escape}');
						await expect.poll(() => document.querySelector('[role=menu]')).toBeNull();
						const columns = await opened('[data-part=table] [data-column-menu=name]');
						expect(columns.querySelectorAll('[role=menuitem]').length).toBe(5);
						if (box(columns).width > 260)
							faults.push(`column menu ${named(value)}: ${Math.round(box(columns).width)}px wide`);
						faults.push(
							...misrendered(columns).map((fault) => `column menu ${named(value)}: ${fault}`)
						);
						faults.push(...oversize(columns, value, '[role=menuitem]', { height: 64 }));
						await userEvent.keyboard('{Escape}');
						await expect.poll(() => document.querySelector('[role=menu]')).toBeNull();
					}
					const menu = await opened('[data-part=row-menus] [data-row-menu]');
					if (box(menu).width > 260)
						faults.push(`row menu ${named(value)}: ${Math.round(box(menu).width)}px wide`);
					faults.push(...misrendered(menu).map((fault) => `row menu ${named(value)}: ${fault}`));
					faults.push(...partFaults(target, value));
					// a toast stays within its place however long its text: 24rem, 28rem from 40rem up
					const toaster = required(target.querySelector<HTMLElement>('[data-toaster]'));
					faults.push(...misrendered(toaster).map((fault) => `toast ${named(value)}: ${fault}`));
					faults.push(
						...oversize(target, value, '[data-toast]', {
							width: Math.min(width >= 640 ? 448 : 384, width + 40),
							height: 420
						})
					);
					// one value never makes a card, a list row, a chip or a heading a page tall
					faults.push(
						...oversize(target, value, '[data-part=board] [data-board-card]', { height: 200 })
					);
					faults.push(...oversize(target, value, '[data-table-list] > li', { height: 120 }));
					faults.push(...oversize(target, value, '[data-filter-chip]', { width, height: 28 }));
					// a footer's range is one line: a selectable table's bar is a size container, which has no width of its own
					faults.push(...oversize(target, value, '[data-range]', { height: 28 }));
					// a heading is one line and no wider than the cells under it may grow; a card list never scrolls sideways
					faults.push(
						...oversize(target, value, '[data-part=table] thead th', {
							width: Math.max(440, width / 2),
							height: 44
						})
					);
					for (const list of target.querySelectorAll<HTMLElement>('[data-table-list]'))
						if (list.scrollWidth > list.clientWidth + 1)
							faults.push(
								`card list ${named(value)}: scrolls sideways ${list.scrollWidth} > ${list.clientWidth}`
							);
					// the app's title keeps its room beside its controls
					for (const title of target.querySelectorAll<HTMLElement>('[data-part^=app-header] h1'))
						if (value.length > 8 && box(title).width < 40)
							faults.push(
								`app header ${named(value)}: title squeezed to ${Math.round(box(title).width)}px`
							);
					faults.push(
						...oversize(target, value, '[data-view-toolbar], [data-view=table] > :first-child', {
							height: 160
						})
					);
					faults.push(...oversize(target, value, '[data-part^=app-header]', { height: 160 }));
					faults.push(
						...oversize(target, value, '[data-part=pager], [data-part=selection]', { height: 120 })
					);
					faults.push(
						...oversize(target, value, '[data-view=approval-timeline] > li', { height: 120 })
					);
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
					const view = mount(Record, {
						target,
						props: { fuselage: fixture.fuselage, catalog, value, width, mode }
					});
					dispose.push(() => unmount(view));
					await expect
						.poll(() => target.querySelectorAll('[data-child-grid] tbody tr').length)
						.toBe(2);
					await expect.poll(() => target.querySelectorAll('[role=tab]').length).toBeGreaterThan(0);
					await shoot(target, `record-${mode}-${width}`, value);
					faults.push(...partFaults(target, value));
					const part = required(target.querySelector<HTMLElement>('[data-part]'));
					// the frame is the page's: its header, tabs and footer never scroll it sideways or push the footer out
					const frame = required(target.querySelector<HTMLElement>('[data-view=record]'));
					if (frame.scrollWidth > frame.clientWidth + 1)
						faults.push(
							`record ${named(value)}: frame scrolls sideways ${frame.scrollWidth} > ${frame.clientWidth}`
						);
					const foot = required(target.querySelector<HTMLElement>('[data-record-foot]'));
					if (box(foot).bottom > box(part).bottom + 1)
						faults.push(`record ${named(value)}: footer leaves the page`);
					faults.push(
						...oversize(target, value, '[data-record-chrome], [data-view=record] > header', {
							height: 120
						})
					);
					faults.push(...oversize(target, value, '[role=tablist]', { width, height: 96 }));
					faults.push(...oversize(target, value, '[data-record-foot]', { height: 200 }));
					for (const control of foot.querySelectorAll<HTMLElement>('button'))
						if (box(control).width < 40 || box(control).right > box(part).right + 1)
							faults.push(`record ${named(value)}: footer control squeezed or cut`);
					// the child grid's rows hold one line, as any table's
					faults.push(
						...oversize(target, value, '[data-child-grid] tbody td', {
							height: mode === 'view' ? 44 : 56
						})
					);
					const body = required(target.querySelector<HTMLElement>('[data-record-main]'));
					if (box(body).height < 120)
						faults.push(
							`record ${named(value)}: body squeezed to ${Math.round(box(body).height)}px`
						);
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
				target,
				props: { fuselage: fixture.fuselage, catalog, value, width: 320, anywhere: false }
			});
			dispose.push(() => unmount(view));
			const get = (selector: string) => required(target.querySelector<HTMLElement>(selector));
			await expect
				.poll(() => target.querySelector('[data-part=table] [data-filter-chip]'))
				.not.toBeNull();
			const chip = get('[data-part=table] [data-filter-chip]');
			const remove = required(chip.querySelector('button'));
			expect(box(remove).width).toBeGreaterThanOrEqual(36);
			expect(box(remove).height).toBeGreaterThanOrEqual(36);
			expect(box(chip).height).toBeGreaterThanOrEqual(box(remove).height);
			for (const selector of [
				'[data-part=table] [data-table-list]',
				'[data-part=pager]',
				'[data-part=app-header-compact]'
			]) {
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
			expect(box(node).width).toBeGreaterThanOrEqual(36);
			expect(box(node).height).toBeGreaterThanOrEqual(36);
			expect(box(marker).width).toBe(24);
			expect(box(marker).height).toBe(24);
		});
		for (const mode of ['view', 'edit'] as const) {
			await withPage(320, async (target, dispose) => {
				const value = 'Order';
				const fixture = await client(value);
				dispose.push(fixture.dispose);
				const view = mount(Record, {
					target,
					props: { fuselage: fixture.fuselage, catalog, value, width: 320, mode }
				});
				dispose.push(() => unmount(view));
				await expect
					.poll(() => target.querySelectorAll('[data-child-grid] tbody tr').length)
					.toBe(2);
				const status = required(
					target.querySelector<HTMLElement>('[data-form-overview] [data-field=status]')
				);
				expect(status.hasAttribute('data-field-redacted')).toBe(true);
				expect(status.querySelector('input, button')).toBeNull();
				expect(box(status).bottom).toBeLessThanOrEqual(
					box(required(target.querySelector<HTMLElement>('[data-section=main]'))).top
				);
				const tab = required(target.querySelector<HTMLElement>('[role=tab]'));
				expect(box(tab).height).toBe(36);
				expect(box(required(tab.parentElement)).height).toBe(36);
				if (mode === 'view') {
					const field = required(target.querySelector<HTMLElement>('[data-field=title]'));
					expect(field.querySelector('[data-copy-value]')?.textContent?.trim()).toBe(value);
					expect(field.querySelectorAll('button').length).toBe(1);
				} else {
					const input = required(target.querySelector<HTMLElement>('[data-field=title] input'));
					expect(box(input).height).toBe(36);
					// a field keeps its own text size on touch; only iOS, which zooms the page under 16px, takes more
					expect(parseFloat(getComputedStyle(input).fontSize)).toBe(13);
					const amount = required(
						target.querySelector<HTMLElement>('[data-column-cell=amount] [data-copy-value]')
					);
					const remove = required(target.querySelector<HTMLElement>('[data-row-trailing] button'));
					expect(box(amount).right).toBeLessThanOrEqual(box(remove).left);
					const edge = box(
						required(target.querySelector<HTMLElement>('[data-record-chrome]'))
					).left;
					for (const selector of [
						'[role=tablist]',
						'[data-form-overview]',
						'[data-field=title]',
						'[data-child-grid]',
						'[data-record-foot]'
					])
						expect(
							box(required(target.querySelector<HTMLElement>(selector))).left,
							selector
						).toBeCloseTo(edge, 0);
					const grid = required(
						target.querySelector<HTMLElement>('[data-child-grid] [data-table-wide]')
					);
					expect(grid.scrollWidth).toBeLessThanOrEqual(grid.clientWidth + 1);
					const editable = required(grid.querySelector<HTMLInputElement>('input'));
					expect(box(editable).height).toBeGreaterThanOrEqual(36);
					expect(getComputedStyle(editable).borderTopWidth).toBe('0px');
					expect(box(required(grid.querySelector('tbody tr'))).height).toBeLessThanOrEqual(46);
				}
			});
		}
	} finally {
		await clientBrowser.send('Emulation.setTouchEmulationEnabled', { enabled: false });
	}
});

/** 25 orders of 334, which the reader may edit, delete and hand to the assistant: the fullest footer a selection has. */
const orders = Array.from({ length: 25 }, (_, i) => ({
	id: `j${i}`,
	revision: 1,
	title: `Order ${i + 1}`,
	note: 'Supply',
	total: '12',
	status: 'active'
}));
for (const touch of [false, true])
	test.each([320, 375, 600, 720, 1100])(
		`selecting moves nothing in a %ipx table (${touch ? 'touch' : 'mouse'})`,
		async (width) => {
			const browser = cdp();
			if (touch)
				await browser.send('Emulation.setTouchEmulationEnabled', {
					enabled: true,
					maxTouchPoints: 5
				});
			try {
				await withPage(width, async (target, dispose) => {
					target.style.cssText = `width:${width}px;height:600px;display:flex;flex-direction:column`;
					const fixture = await scriptedFuselage({
						catalog,
						answer: () => ({ jobs: { rows: orders, next: 'more', total: 334 } })
					});
					dispose.push(fixture.dispose);
					const all = { ...catalog, jobs: { ...catalog.jobs, delete: true } };
					const table = mount(View, {
						target,
						props: {
							part: 'table',
							view: Table,
							fuselage: fixture.fuselage,
							catalog: all,
							ask_agent: () => {},
							props: {
								of: 'jobs',
								columns: ['title', 'note'],
								toolbar: { select: true },
								key: 'steady'
							}
						}
					});
					dispose.push(() => unmount(table));
					const cards = innerWidth < 768;
					const rows = () => [
						...target.querySelectorAll<HTMLElement>(
							cards ? '[data-table-list] > li' : '[data-table-wide] tbody tr'
						)
					];
					await expect.poll(() => rows().length).toBeGreaterThan(5);
					const footer = required(target.querySelector<HTMLElement>('[data-table-footer]'));
					const place = (element: Element) => {
						const { x, y, width: w, height } = box(element);
						return [x, y, w, height].map(Math.round);
					};
					// one box for the page: a table's stands in its header, a card list's in the footer
					const boxes = target.querySelectorAll<HTMLInputElement>(
						'[data-select-page], [data-table-select-all]'
					);
					expect(boxes.length).toBe(1);
					const pageBox = required(boxes[0]);
					const next = required([...footer.querySelectorAll('[data-pager] button')].at(-1));
					const layout = () => [footer, next, pageBox, ...rows().slice(0, 6)].map(place);
					const before = layout();
					const steady = async (state: string) => {
						await shoot(
							target,
							`select-${touch ? 'touch' : 'mouse'}-${width}-${state}`,
							HOSTILE[0] ?? ''
						);
						expect(layout(), state).toEqual(before);
						expect(footer.scrollWidth, `${state}: the footer holds its row`).toBeLessThanOrEqual(
							footer.clientWidth
						);
					};
					await steady('none');
					if (cards) {
						const first = required(rows()[0]);
						const tick = required(first.querySelector<HTMLElement>('[data-row-select]'));
						// a thumb's width, the card's whole height, and the page's box in the same column
						expect(box(tick).width).toBeGreaterThanOrEqual(36);
						expect(box(tick).height).toBeGreaterThanOrEqual(box(first).height - 2);
						expect(
							Math.abs(box(required(tick.querySelector('input'))).x - box(pageBox).x)
						).toBeLessThanOrEqual(2);
						tick.click();
					} else
						required(rows()[0]?.querySelector<HTMLInputElement>('input[type=checkbox]')).click();
					await expect
						.poll(() => footer.querySelector('[data-selected-count]')?.textContent)
						.toBe('1 selected');
					if (cards) expect(pageBox.indeterminate).toBe(true);
					await steady('one');
					pageBox.click();
					await expect
						.poll(() => footer.querySelector('[data-selected-count]')?.textContent)
						.toBe('25 selected');
					expect(required(footer.querySelector('[data-select-matching]')).textContent).toBe(
						'Select all 334'
					);
					await steady('page');
					required(footer.querySelector<HTMLElement>('[data-select-clear]')).click();
					await expect.poll(() => footer.querySelector('[data-selected-count]')).toBeNull();
					await steady('cleared');
				});
			} finally {
				if (touch) await browser.send('Emulation.setTouchEmulationEnabled', { enabled: false });
			}
		}
	);

test('record tabs share the frame edge and a matrix editor keeps one stable focus box', async () => {
	await withPage(1100, async (target, dispose) => {
		const value = 'Materials';
		const fixture = await client(value);
		dispose.push(fixture.dispose);
		const view = mount(Record, {
			target,
			props: { fuselage: fixture.fuselage, catalog, value, width: 1100, mode: 'edit' }
		});
		dispose.push(() => unmount(view));
		const get = (selector: string) => required(target.querySelector<HTMLElement>(selector));
		const td = '[data-child-grid] tbody tr:first-child td[data-column-cell=name]';
		await expect.poll(() => target.querySelector(td + ' input')).not.toBeNull();
		const first = get(td);
		const field = required(first.querySelector('input'));
		const below = get('[data-child-grid] tbody tr:nth-child(2) [data-column-cell=name] input');
		const locked = get('[data-child-grid] tbody tr:first-child [data-column-cell=amount]');
		const left = box(get('[data-record-chrome]')).left;
		for (const selector of [
			'[role=tablist]',
			'[data-form-overview]',
			'[data-child-grid]',
			'[data-record-foot]'
		])
			expect(box(get(selector)).left, selector).toBeCloseTo(left, 0);
		expect(box(get('[data-field=title]')).left).toBeCloseTo(
			box(get('[data-section-icon]')).left + 26,
			0
		);
		expect(box(get('[data-child-grid] [data-table-card]')).height).toBeLessThan(130);
		expect(box(get('[data-child-grid] th[data-column=name] [data-column-label]')).left).toBeCloseTo(
			box(field).left,
			0
		);
		expect(getComputedStyle(field).borderLeftWidth).toBe('0px');
		expect(getComputedStyle(field).paddingLeft).toBe('0px');
		expect(getComputedStyle(locked).backgroundColor).not.toBe(
			getComputedStyle(first).backgroundColor
		);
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
		first.dispatchEvent(
			new ClipboardEvent('paste', { clipboardData: paste, bubbles: true, cancelable: true })
		);
		await expect.poll(() => field.value).toBe('Lamp');
		expect(required(below.closest('td')?.querySelector('input') ?? null).value).toBe('Door');
		expect(locked.textContent).toContain(value);
		expect(target.querySelector('[data-view=record]')).not.toBeNull();
	});
});

test('the date matrix advances once, wraps rows and keeps its geometry during edits', async () => {
	await withPage(930, async (target, dispose) => {
		const { default: DateMatrix } = await import('../../ui/src/date-matrix/DateMatrix.svelte');
		const view = mount(DateMatrix, {
			target,
			props: {
				title: 'Shifts',
				rows: [
					{ id: 'r1', label: 'Team A' },
					{ id: 'r2', label: 'Team B' }
				],
				columns: [
					{ id: 'mon', label: 'Monday' },
					{ id: 'tue', label: 'Tuesday' }
				],
				value: () => '10',
				on_save: () => {}
			}
		});
		dispose.push(() => unmount(view));
		const cell = (r: number, c: number) =>
			required(target.querySelector<HTMLElement>(`[data-cell-row="${r}"][data-cell-col="${c}"]`));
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
		// Footer controls still act on the selection. Moving beyond them releases it.
		target.appendChild(document.createElement('button')).focus();
		await expect.poll(() => target.querySelector('[data-cell-focused]')).toBeNull();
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
		const view = mount(Harness, {
			target,
			props: {
				fuselage: fixture.fuselage,
				catalog,
				part: 'table',
				view: Table,
				props: {
					of: 'jobs',
					columns: ['title', 'note'],
					layout: 'grid',
					inline_edit: true,
					toolbar: false
				}
			}
		});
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
		await userEvent.keyboard('{Shift>}{ArrowLeft}{ArrowUp}{/Shift}');
		expect(target.querySelectorAll('[data-cell-selected]')).toHaveLength(4);
		await userEvent.click(required(cells[1]));
		expect(target.querySelectorAll('[data-cell-selected]')).toHaveLength(1);
		expect(document.activeElement).toBe(cells[1]);
		await userEvent.keyboard('{F2}Keep');
		const editor = required(target.querySelector('input[data-inline-editor]'));
		expect(getComputedStyle(editor).borderLeftWidth).toBe('0px');
		expect(getComputedStyle(editor).boxShadow).toBe('none');
		const outside = target.appendChild(document.createElement('button'));
		outside.textContent = 'Outside';
		await userEvent.click(outside);
		expect(document.activeElement).toBe(outside);
		expect(target.querySelector('[data-cell-focused]')).toBeNull();
		expect(cells[1]?.textContent).toContain('Keep');
	});
});

for (const touch of [false, true]) {
	test(`matrix widgets share one frame and move selection on ${touch ? 'tap' : 'click'}`, async () => {
		const browser = cdp();
		if (touch) await browser.send('Emulation.setTouchEmulationEnabled', { enabled: true });
		try {
			await withPage(touch ? 350 : 1100, async (target, dispose) => {
				const { default: Matrix } = await import('./support/matrix-editors.svelte');
				const view = mount(Matrix, { target });
				dispose.push(() => unmount(view));
				const get = (selector: string) => required(target.querySelector<HTMLElement>(selector));
				if (touch && !document.documentElement.classList.contains('dark')) {
					document.documentElement.classList.add('dark');
					dispose.push(async () => document.documentElement.classList.remove('dark'));
				}
				const amount = get('[data-money-input] input');
				const month = get('[data-unit-picker=month]');
				const press = async (el: HTMLElement) => {
					if (!touch) return userEvent.click(el);
					el.scrollIntoView({ block: 'center', inline: 'nearest' });
					const rect = box(el);
					const point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
					await browser.send('Input.dispatchTouchEvent', {
						type: 'touchStart',
						touchPoints: [point]
					});
					await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
				};
				await press(amount);
				await expect.poll(() => get('[data-cell-focused]').dataset.columnCell).toBe('amount');
				await press(month);
				await expect.poll(() => month.getAttribute('aria-expanded')).toBe('true');
				expect(get('[data-cell-focused]')).toBe(month.closest('td'));
				expect(target.querySelectorAll('[data-cell-selected]')).toHaveLength(1);
				expect(getComputedStyle(required(amount.closest('td'))).boxShadow).toBe('none');
				await userEvent.keyboard('{Escape}');
				for (const selector of [
					'[data-money-input]',
					'[data-unit-picker]',
					'[data-selector-trigger]',
					'[data-date-input]',
					'[data-period-input]',
					'[data-phone-input]',
					'[data-point-picker]',
					'[data-tags-input]',
					'[data-file-field]',
					'textarea'
				]) {
					const widget = get(selector);
					const style = getComputedStyle(widget);
					expect(style.borderLeftWidth, selector).toBe('0px');
					expect(style.paddingLeft, selector).toBe('0px');
					expect(style.boxShadow, selector).toBe('none');
					const td = required(widget.closest('td'));
					expect(box(widget).left, selector).toBeCloseTo(
						box(get(`[data-column="${td.dataset.columnCell}"] [data-column-label]`)).left,
						0
					);
				}
				const prefix = get('[data-phone-input] [role=combobox]');
				const number = get('[data-phone-input] input');
				const location = get('[data-point-picker]');
				expect(box(number).left - box(prefix).right).toBeGreaterThanOrEqual(16);
				for (const trigger of [prefix, location]) {
					expect(box(required(trigger.querySelector(':scope > span'))).right).toBeCloseTo(
						box(trigger).right,
						0
					);
				}
				if (typeof SHOTS === 'string') {
					const grid = get('[data-view=table]');
					await page.screenshot({ element: grid, path: `${SHOTS}/grid-${touch}.png` });
					required(prefix.closest('td')).scrollIntoView({ inline: 'start', block: 'nearest' });
					await page.screenshot({ element: grid, path: `${SHOTS}/contact-${touch}.png` });
				}
				await press(get('[role=checkbox]'));
				expect(get('[data-cell-focused]').dataset.columnCell).toBe('done');
				expect(get('[role=checkbox]').getAttribute('aria-checked')).toBe('true');
				get('[data-after-grid]').focus();
				await expect.poll(() => target.querySelector('[data-cell-selected]')).toBeNull();
			});
		} finally {
			if (touch) await browser.send('Emulation.setTouchEmulationEnabled', { enabled: false });
		}
	});
}

test('matrix selection extends from its anchor across widgets and collapses on a plain click', async () => {
	await withPage(1100, async (target, dispose) => {
		const { default: Matrix } = await import('./support/matrix-editors.svelte');
		const view = mount(Matrix, { target });
		dispose.push(() => unmount(view));
		const get = (selector: string) => required(target.querySelector<HTMLElement>(selector));
		const first = get('td[data-column-cell=amount]');
		const month = get('[data-unit-picker]');
		const selected = () => target.querySelectorAll('[data-cell-selected]');
		first.focus();
		await userEvent.keyboard('{Shift>}{ArrowRight}{ArrowDown}{/Shift}');
		expect(selected()).toHaveLength(4);
		expect(target.querySelectorAll('[data-cell-focused]')).toHaveLength(1);
		for (const td of selected()) expect(getComputedStyle(td).outlineStyle).toBe('none');
		await userEvent.keyboard('{Shift>}{ArrowUp}{/Shift}');
		expect(selected()).toHaveLength(2);
		await userEvent.click(required(first.querySelector('input')));
		expect(selected()).toHaveLength(1);
		await userEvent.keyboard('{Shift>}');
		await userEvent.click(month);
		await userEvent.keyboard('{/Shift}');
		expect(month.getAttribute('aria-expanded')).toBe('false');
		expect(selected()).toHaveLength(2);
		await userEvent.keyboard('{ArrowLeft}');
		expect(document.activeElement).toBe(first);
		expect(selected()).toHaveLength(1);
		await userEvent.keyboard('{ArrowRight}{F2}');
		expect(month.getAttribute('aria-expanded')).toBe('true');
	});
});

const geometry = (target: HTMLElement, selector: string) =>
	[...target.querySelectorAll(selector)].map((node) => {
		const { x, y, width, height } = box(node);
		return [x, y, width, height];
	});

for (const touch of [false, true]) {
	test(`form and matrix geometry stays fixed on Edit and Cancel (${touch ? 'touch' : 'desktop'})`, async () => {
		const browser = cdp();
		if (touch) await browser.send('Emulation.setTouchEmulationEnabled', { enabled: true });
		try {
			await withPage(touch ? 350 : 640, async (target, dispose) => {
				if (!document.documentElement.classList.contains('dark')) {
					document.documentElement.classList.add('dark');
					dispose.push(async () => document.documentElement.classList.remove('dark'));
				}
				const { default: MatrixForm } = await import('./support/matrix-form.svelte');
				const view = mount(MatrixForm, { target });
				dispose.push(() => unmount(view));
				const toggle = required(target.querySelector<HTMLElement>('[data-toggle]'));
				const measure = () =>
					geometry(target, '[data-field-body], h3, th[data-column], td[data-column-cell]');
				const capture = async (mode: string) => {
					if (typeof SHOTS === 'string')
						await page.screenshot({
							element: required(target.firstElementChild),
							path: `${SHOTS}/form-${touch}-${mode}.png`
						});
				};
				await expect.poll(() => target.querySelectorAll('td[data-column-cell]').length).toBe(12);
				const textPosition = () => {
					const month = required(
						target.querySelector(
							'[data-column-cell=month] :is([data-calendar-value], [data-unit-picker]) span.truncate:not(:has(*))'
						)
					);
					const range = document.createRange();
					range.selectNodeContents(month);
					const { x, y } = range.getBoundingClientRect();
					return [x, y];
				};
				await document.fonts.ready;
				// geometry as the browser paints it: a table's columns lock where it first lays them out, before that paint
				await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
				const type = required(target.querySelector('[data-field=type] [data-field-body]'));
				const value = required(type.querySelector('[data-selector-value]'));
				expect(value.textContent?.trim()).toBe('Advance');
				expect(getComputedStyle(value).borderTopWidth).toBe('0px');
				expect(getComputedStyle(value).backgroundColor).toBe('rgba(0, 0, 0, 0)');
				expect(getComputedStyle(type, '::before').content).toBe('none');
				const group = required(target.querySelector('[data-field=teams] [data-slot=input-group]'));
				expect(group.querySelector('[data-selector-value]')?.textContent?.trim()).toBe(
					'Alpha, Beta'
				);
				expect(getComputedStyle(group).borderTopWidth).toBe('0px');
				await capture('view');
				const before = measure();
				const position = textPosition();
				await userEvent.click(toggle);
				await expect.poll(() => target.querySelector('[data-unit-picker]')).not.toBeNull();
				await capture('edit');
				expect(group.querySelector('[role=combobox]')).not.toBeNull();
				expect(getComputedStyle(group).borderTopWidth).not.toBe('0px');
				expect(textPosition()).toEqual(position);
				expect(measure()).toEqual(before);
				await userEvent.click(toggle);
				expect(measure()).toEqual(before);
			});
		} finally {
			if (touch) await browser.send('Emulation.setTouchEmulationEnabled', { enabled: false });
		}
	});
}

for (const width of [350, 1100]) {
	test(`record keeps its fields and child matrix in place on Edit (${width}px)`, async () => {
		await withPage(width, async (target, dispose) => {
			if (width === 350) {
				const browser = cdp();
				await browser.send('Emulation.setTouchEmulationEnabled', { enabled: true });
				dispose.push(async () => {
					await browser.send('Emulation.setTouchEmulationEnabled', { enabled: false });
				});
			}
			const value = 'Materials';
			const fixture = await client(value);
			dispose.push(fixture.dispose);
			const view = mount(Record, {
				target,
				props: { fuselage: fixture.fuselage, catalog, value, width, mode: 'view' }
			});
			dispose.push(() => unmount(view));
			await expect.poll(() => target.querySelectorAll('[data-child-grid] tbody tr').length).toBe(2);
			const measure = () =>
				geometry(target, '[data-field-body], [data-child-grid], td[data-column-cell]');
			const edit = required(
				[...target.querySelectorAll('button')].find(
					(button) => button.textContent.trim() === 'Edit'
				) ?? null
			);
			const before = measure();
			await userEvent.click(edit);
			await expect.poll(() => target.querySelector('[data-child-grid] input')).not.toBeNull();
			expect(measure()).toEqual(before);
		});
	});
}
