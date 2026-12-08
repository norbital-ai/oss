/// <reference types="@vitest/browser-playwright" />
import { expect, test } from 'vitest';
import { Effect, Layer, ManagedRuntime, Schema } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { page, userEvent } from 'vitest/browser';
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
		capabilities: (params): RecordCapabilities => ({
			model: params.get('model') ?? '',
			id: params.get('id') ?? '',
			revision: params.get('model') === 'jobs' ? 3 : 7,
			fields:
				params.get('model') === 'jobs'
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
