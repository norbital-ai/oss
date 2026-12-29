/// <reference types="@vitest/browser-playwright" />
import { expect, it } from '@effect/vitest';
import { Layer, ManagedRuntime, Schema } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { cdp, page, userEvent } from 'vitest/browser';
import { mount, unmount } from 'svelte';
import type { Json } from '@norbital-ai/store';
import type { KindsHost } from '../../ui/src/kinds/context.ts';
import Harness from '../../ui/tests/record-footer-harness.svelte';
import type { Outcome } from '../../ui/src/client/contract.ts';
import { scriptedFuselage } from '../../ui/tests/scripted-fuselage.ts';
import { positions, settled } from './support/positions.ts';
import { required } from './support/required.ts';
import './support/shell.css';

const ROW = { id: 'j1', revision: 3, title: 'Paint v3', crew: 'B' };
const catalog = {
	jobs: {
		label: ['title'],
		fields: { title: { kind: 'text' }, crew: { kind: 'text', optional: true } },
		create: { columns: ['title', 'crew'] },
		update: { columns: ['title', 'crew'] }
	},
	notes: {
		label: ['title'],
		fields: { title: { kind: 'text' } },
		create: { columns: ['title'] }
	}
} satisfies NonNullable<KindsHost['catalog']>;
const extraFields = Array.from({ length: 40 }, (_, index) => `detail_${index + 1}`);
const readonlyCatalog = {
	jobs: {
		label: catalog.jobs.label,
		fields: {
			...catalog.jobs.fields,
			...Object.fromEntries(extraFields.map((name) => [name, { kind: 'text' as const }]))
		}
	}
} satisfies NonNullable<KindsHost['catalog']>;
const longRow = {
	...ROW,
	...Object.fromEntries(extraFields.map((name) => [name, `Value of ${name}`]))
};
type Act = { callable: string; input: Json };
// the harness's props, but `fuselage` (this check reads no `<script module>` exports)
type Options = {
	rows?: Record<string, Json[]>;
	catalog?: NonNullable<KindsHost['catalog']>;
	layout?: 'sheet' | 'page';
	representation?: 'generated' | 'raw' | 'decorated';
	mode?: 'view' | 'edit' | 'create';
	id?: string;
	independent_form?: boolean;
	form_actions?: boolean;
	lock?: string;
	on_native_action?: () => void;
	on_form_action?: () => void;
	on_done?: (outcome: Outcome) => void;
	/** Every write is refused, for this reason. */
	refused?: { readonly message: string; readonly field?: string };
	width?: number;
	height?: number;
};
const readObject = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

const withRecord = async (
	options: Options,
	check: (target: HTMLElement, acts: Act[], formActions: () => number) => Promise<void>
) => {
	const previous = { width: innerWidth, height: innerHeight };
	await page.viewport(options.width ?? 1200, options.height ?? 850);
	localStorage.clear();
	localStorage.clear();
	window.scrollTo(0, 0);
	const acts: Act[] = [];
	let formActions = 0;
	// the fuselage build reads through the package edge; the source harness mounts its own
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const { width: _width, height: _height, rows: records, refused, ...props } = options;
	const data: Record<string, Json[]> = records ?? {
		jobs: [options.catalog === readonlyCatalog ? longRow : ROW]
	};
	const fixture = await scriptedFuselage({
		catalog: options.catalog ?? catalog,
		answer: (read) => {
			if (read.m === 'history') return [];
			if (read.m !== 'view') throw new Error(`Unexpected footer fixture read ${read.m}`);
			return Object.fromEntries(
				Object.keys(readObject(read.a[0])).map((root) => {
					const rows = data[root] ?? [];
					return [root, { rows, next: null, total: rows.length }];
				})
			);
		},
		act: (body) => {
			const entries =
				'callable' in body ? [[body.callable, body.input] as const] : Object.entries(body.acts);
			if (entries.length !== 1) throw new Error('Footer controls must send one operation');
			const [callable, input] = required(entries[0]);
			if (!['jobs.create', 'jobs.update', 'notes.create'].includes(callable))
				throw new Error(`Unexpected footer fixture write ${callable}`);
			acts.push({ callable, input });
			if (refused !== undefined) return { kind: 'refused', code: 'refused', ...refused };
			return {
				kind: 'committed',
				output: null,
				records: [{ model: callable === 'notes.create' ? 'notes' : 'jobs', id: 'j1', revision: 4 }]
			};
		}
	});
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(Harness, {
		target,
		props: {
			fuselage: fixture.fuselage,
			catalog,
			on_done: () => {},
			on_form_action: () => formActions++,
			...props
		}
	});
	try {
		await expect.poll(() => target.querySelectorAll('[data-record-foot]').length).toBe(1);
		if (options.representation !== 'generated') {
			await expect.poll(() => target.querySelector('[data-long-detail]')).not.toBeNull();
			const recordTab = [...target.querySelectorAll<HTMLButtonElement>('[role=tab]')].find(
				(tab) => tab.textContent?.trim() === 'Record'
			);
			if (recordTab !== undefined) await page.elementLocator(recordTab).click();
		}
		const panel = target.querySelector<HTMLElement>('[data-sheet-side]');
		if (panel !== null)
			await Promise.all(
				panel.getAnimations().map((animation) => animation.finished.catch(() => {}))
			);
		await check(target, acts, () => formActions);
	} finally {
		await unmount(view);
		await fixture.dispose();
		await dispose();
		target.remove();
		localStorage.clear();
		await page.viewport(previous.width, previous.height);
	}
};

const chrome = (target: HTMLElement) => ({
	frame: required(target.querySelector<HTMLElement>('[data-view=record]')),
	header: required(
		target.querySelector<HTMLElement>('[data-sheet-side] > header, [data-record-chrome]')
	),
	main: required(target.querySelector<HTMLElement>('[data-record-main]')),
	footer: required(target.querySelector<HTMLElement>('[data-record-foot]'))
});
const scrollParent = (node: HTMLElement, main: HTMLElement): HTMLElement => {
	let current = node.parentElement;
	while (current !== null && main.contains(current)) {
		if (
			['auto', 'scroll'].includes(getComputedStyle(current).overflowY) &&
			current.scrollHeight > current.clientHeight + 1
		)
			return current;
		current = current.parentElement;
	}
	throw new Error('Long record content has no bounded scrolling ancestor');
};
const checkScroll = async (target: HTMLElement, content: HTMLElement) => {
	const { frame, header, main, footer } = chrome(target);
	expect(target.querySelectorAll('[data-view=record]')).toHaveLength(1);
	expect(target.querySelectorAll('[data-record-foot]')).toHaveLength(1);
	expect(main.contains(footer)).toBe(false);
	await expect.element(page.elementLocator(footer)).toBeVisible();
	const before = { header: header.getBoundingClientRect(), footer: footer.getBoundingClientRect() };
	expect(before.footer.height).toBeGreaterThan(0);
	expect(before.footer.bottom).toBeLessThanOrEqual(innerHeight + 1);
	expect(main.getBoundingClientRect().height).toBeGreaterThan(0);
	expect(main.getBoundingClientRect().bottom).toBeLessThanOrEqual(before.footer.top + 1);
	const scroll = scrollParent(content, main);
	scroll.scrollTop = scroll.scrollHeight;
	await expect.poll(() => scroll.scrollTop).toBeGreaterThan(0);
	expect(Math.abs(header.getBoundingClientRect().top - before.header.top)).toBeLessThan(1);
	expect(Math.abs(footer.getBoundingClientRect().top - before.footer.top)).toBeLessThan(1);
	expect(frame.scrollHeight).toBeLessThanOrEqual(frame.clientHeight + 1);
	const sheetBody = target.querySelector<HTMLElement>('[data-sheet-body]');
	if (sheetBody !== null) {
		// the footer's hairline runs from edge to edge of the sheet, as the header's does
		for (const side of ['left', 'right'] as const)
			expect(Math.abs(before.footer[side] - before.header[side])).toBeLessThan(1);
		expect(sheetBody.scrollTop).toBe(0);
		expect(sheetBody.scrollHeight).toBeLessThanOrEqual(sheetBody.clientHeight + 1);
	}
	expect(window.scrollY).toBe(0);
	expect(required(document.scrollingElement).scrollHeight).toBeLessThanOrEqual(innerHeight + 1);
};

it.each([393, 1200])(
	'read-only references show a link or an unframed dash at %i px',
	async (width) => {
		const crews = {
			label: ['name'],
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		} as const;
		const jobs = {
			...catalog.jobs,
			fields: {
				title: catalog.jobs.fields.title,
				crew: { kind: 'ref', to: 'crews' },
				backup: { kind: 'ref', to: 'crews', optional: true }
			}
		} as const;
		const previous = location.href;
		const browser = cdp();
		await browser.send('Emulation.setTouchEmulationEnabled', { enabled: width === 393 });
		try {
			await withRecord(
				{
					width,
					representation: 'generated',
					catalog: { jobs, crews },
					rows: { jobs: [{ ...ROW, backup: null }], crews: [{ id: 'B', name: 'Blue team' }] }
				},
				async (target) => {
					const link = '[data-field=crew] [data-ref-open]';
					await expect
						.poll(() => target.querySelector(link)?.textContent?.trim())
						.toBe('Blue team');
					for (const name of ['crew', 'backup']) {
						const body = required(target.querySelector(`[data-field=${name}] [data-field-body]`));
						const value = required(body.firstElementChild);
						expect(getComputedStyle(value).borderTopWidth).toBe('0px');
						expect(getComputedStyle(value).backgroundColor).toBe('rgba(0, 0, 0, 0)');
						expect(getComputedStyle(body, '::before').content).toBe('none');
						if (name === 'backup') expect(body.textContent?.trim()).toBe('—');
					}
					const button = required(target.querySelector<HTMLElement>(link));
					const title = required(target.querySelector('[data-field=title] [data-readonly]'));
					expect(getComputedStyle(button).fontSize).toBe(getComputedStyle(title).fontSize);
					const normal = getComputedStyle(title).color;
					expect(getComputedStyle(button).color).toBe(normal);
					// A Linux runner's Chromium matches no `hover:` style, so the highlight is checked on keyboard focus.
					await userEvent.keyboard('{Shift}');
					button.focus();
					await expect.poll(() => getComputedStyle(button).color).not.toBe(normal);
					button.blur();
					await expect.poll(() => getComputedStyle(button).color).toBe(normal);
					button.focus();
					await userEvent.keyboard('{Enter}');
					expect(new URL(location.href).searchParams.get('record')).toBe('crews/B');
				}
			);
		} finally {
			history.replaceState(null, '', previous);
			await browser.send('Emulation.setTouchEmulationEnabled', { enabled: false });
		}
	}
);

it.each([393, 1200])('a single enum is a compact badge until Edit at %i px', async (width) => {
	const jobs = {
		...catalog.jobs,
		fields: { ...catalog.jobs.fields, crew: { kind: 'enum', values: ['A', 'B'] } }
	} satisfies NonNullable<KindsHost['catalog']>[string];
	await withRecord(
		{
			width,
			layout: 'sheet',
			representation: 'generated',
			mode: 'view',
			catalog: { jobs }
		},
		async (target) => {
			const field = '[data-field=crew]';
			await expect
				.poll(() => target.querySelector(field + ' [data-enum-value]')?.textContent?.trim())
				.toBe('B');
			const body = required(target.querySelector(field + ' [data-field-body]'));
			expect(body.querySelector('[data-selector-value], [role=combobox]')).toBeNull();
			const badge = required(body.querySelector('[data-enum-list] [data-enum-value]'));
			expect(badge.getBoundingClientRect().width).toBeLessThan(body.clientWidth);
			await page.getByRole('button', { name: 'Edit', exact: true }).click();
			await expect.poll(() => target.querySelector(field + ' [role=combobox]')).not.toBeNull();
		}
	);
});

it('a crossfade the browser abandons leaves no unhandled rejection', async () => {
	// the browser abandons a crossfade whose viewport changes under it (a rotated phone, a resized window)
	const start = document.startViewTransition.bind(document);
	const rejected: unknown[] = [];
	const onRejection = (event: PromiseRejectionEvent) => {
		event.preventDefault();
		rejected.push(event.reason);
	};
	addEventListener('unhandledrejection', onRejection);
	document.startViewTransition = (update) => {
		const transition = start(update);
		transition.skipTransition();
		return transition;
	};
	try {
		await withRecord(
			{ layout: 'sheet', representation: 'generated', mode: 'view' },
			async (target) => {
				await page.getByRole('button', { name: 'Edit', exact: true }).click();
				await expect.poll(() => target.querySelector('[data-field] input')).not.toBeNull();
				await new Promise(requestAnimationFrame);
				await new Promise(requestAnimationFrame);
			}
		);
		expect(rejected).toEqual([]);
	} finally {
		document.startViewTransition = start;
		removeEventListener('unhandledrejection', onRejection);
	}
});

it.each([
	{ layout: 'sheet', representation: 'generated', width: 1200, height: 850 },
	{ layout: 'sheet', representation: 'raw', width: 1200, height: 850 },
	{ layout: 'sheet', representation: 'decorated', width: 1200, height: 850 },
	{ layout: 'sheet', representation: 'raw', width: 393, height: 851 },
	{ layout: 'sheet', representation: 'decorated', width: 393, height: 851 },
	{ layout: 'page', representation: 'decorated', width: 1200, height: 850 },
	{ layout: 'page', representation: 'generated', width: 393, height: 851 },
	{ layout: 'page', representation: 'raw', width: 393, height: 851 }
] as const)(
	'the $layout $representation record keeps chrome fixed at $width px',
	async (options) => {
		await withRecord({ ...options, catalog: readonlyCatalog }, async (target) => {
			await expect.poll(() => target.querySelector('[data-field=title]')).not.toBeNull();
			const content = required(
				target.querySelector<HTMLElement>(
					options.representation === 'generated' ? '[data-field=title]' : '[data-long-detail]'
				)
			);
			await checkScroll(target, content);
			if (options.representation === 'decorated') {
				const footer = chrome(target).footer;
				await page.getByRole('tab', { name: 'Extra detail', exact: true }).click();
				await checkScroll(
					target,
					required(target.querySelector<HTMLElement>('[data-extra-detail]'))
				);
				expect(chrome(target).footer).toBe(footer);
				await page.getByRole('tab', { name: 'Record', exact: true }).click();
			}
		});
	}
);

it.each([
	{ layout: 'sheet', representation: 'generated' },
	{ layout: 'sheet', representation: 'decorated' },
	{ layout: 'page', representation: 'raw' }
] as const)('the $layout $representation record cannot be scrolled sideways', async (options) => {
	await withRecord({ ...options, catalog: readonlyCatalog }, async (target) => {
		await expect.poll(() => target.querySelector('[data-field=title]')).not.toBeNull();
		const { frame, main } = chrome(target);
		// a hidden overflow still scrolls when asked (a scroll into view, a focus): nothing may be wider than its box
		for (const box of [frame, main]) {
			box.scrollLeft = 8;
			expect(box.scrollLeft).toBe(0);
			expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
		}
	});
});

it('a registered custom edit keeps Save visible and submits one current revision', async () => {
	await withRecord({}, async (target, acts) => {
		await page.getByRole('button', { name: 'Edit', exact: true }).click();
		await expect.poll(() => target.querySelector('[data-field=title] input')).not.toBeNull();
		await page
			.elementLocator(required(target.querySelector<HTMLInputElement>('[data-field=title] input')))
			.fill('Shared footer edit');
		await checkScroll(target, required(target.querySelector<HTMLElement>('[data-long-detail]')));
		await page.getByRole('button', { name: 'Save', exact: true }).click();
		await expect.poll(() => acts.length).toBe(1);
		expect(acts[0]).toEqual({
			callable: 'jobs.update',
			input: [{ target: { id: 'j1', revision: 3 }, set: { title: 'Shared footer edit' } }]
		});
	});
});

it.each(['native', 'form'] as const)(
	'custom create through %s retains one native label and actual form submission',
	async (submit) => {
		await withRecord(
			{ mode: 'create', form_actions: true, independent_form: true },
			async (target, acts, formActions) => {
				const named = page.getByRole('button', { name: 'Create named job', exact: true });
				await expect.element(named).toBeVisible();
				expect(
					[...target.querySelectorAll('button')].filter(
						(button) => button.textContent?.trim() === 'Create named job'
					)
				).toHaveLength(1);
				const matching = required(target.querySelector<HTMLFormElement>('[data-long-detail] form'));
				const local = required(target.querySelector<HTMLButtonElement>('[data-form-action]'));
				expect(local.form).toBe(matching);
				await page
					.elementLocator(
						required(matching.querySelector<HTMLInputElement>('[data-field=title] input'))
					)
					.fill('Named create');
				await checkScroll(
					target,
					required(target.querySelector<HTMLElement>('[data-long-detail]'))
				);
				if (submit === 'native') await named.click();
				else await page.elementLocator(local).click();
				await expect
					.poll(() => acts.filter((act) => act.callable === 'jobs.create').length)
					.toBe(1);
				expect(acts.find((act) => act.callable === 'jobs.create')).toEqual({
					callable: 'jobs.create',
					input: [{ title: 'Named create' }]
				});
				expect(formActions()).toBe(submit === 'form' ? 1 : 0);

				const note = required(
					[...target.querySelectorAll<HTMLButtonElement>('button')].find(
						(button) => button.textContent?.trim() === 'Create independent note'
					)
				);
				const independent = required(note.form);
				expect(independent).not.toBe(matching);
				expect(chrome(target).footer.contains(note)).toBe(false);
				await page
					.elementLocator(
						required(independent.querySelector<HTMLInputElement>('[data-field=title] input'))
					)
					.fill('Independent note');
				await page.elementLocator(note).click();
				await expect.poll(() => acts.length).toBe(2);
				expect(acts[1]).toEqual({
					callable: 'notes.create',
					input: [{ title: 'Independent note' }]
				});
				expect(target.querySelectorAll('[data-record-foot]')).toHaveLength(1);
			}
		);
	}
);

it('a registered record view stays valid while a live row disappears and returns', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	let current: typeof ROW | null = ROW;
	const readers = new Set<() => void>();
	const fixture = await scriptedFuselage({
		catalog,
		answer: (read) =>
			read.m === 'history'
				? []
				: Object.fromEntries(
						Object.keys(readObject(read.a[0])).map((root) => [
							root,
							{
								rows: root === 'jobs' && current !== null ? [current] : [],
								next: null,
								total: root === 'jobs' && current !== null ? 1 : 0
							}
						])
					),
		changes: (_read, emit) => {
			readers.add(emit);
			return () => {
				readers.delete(emit);
			};
		}
	});
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(Harness, {
		target,
		props: { fuselage: fixture.fuselage, catalog, representation: 'decorated' }
	});
	try {
		await expect.poll(() => target.querySelector('[data-long-detail]') !== null).toBe(true);
		current = null;
		for (const read of readers) read();
		await expect.poll(() => target.querySelector('[data-long-detail]') === null).toBe(true);
		current = { ...ROW, revision: 4, title: 'Restored view' };
		for (const read of readers) read();
		await expect
			.poll(() => target.querySelector('[data-field=title]')?.textContent)
			.toContain('Restored view');
	} finally {
		await unmount(view);
		await fixture.dispose();
		await dispose();
		target.remove();
	}
});

it('keeps the footer Edit button mounted across same-record refreshes while capabilities reload', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	let current = { ...ROW };
	let capabilityCalls = 0;
	const pendingCap: { release: (() => void) | null } = { release: null };
	const readers = new Set<() => void>();
	const fixture = await scriptedFuselage({
		catalog,
		answer: (read) =>
			read.m === 'history'
				? []
				: Object.fromEntries(
						Object.keys(readObject(read.a[0])).map((root) => [
							root,
							{
								rows: root === 'jobs' ? [current] : [],
								next: null,
								total: root === 'jobs' ? 1 : 0
							}
						])
					),
		capabilities: async () => {
			capabilityCalls += 1;
			if (capabilityCalls >= 2) {
				await new Promise<void>((resolve) => {
					pendingCap.release = resolve;
				});
			}
			return {
				model: 'jobs',
				id: current.id,
				revision: current.revision,
				fields: {
					title: { readable: true, writable: true, proposal: false, reasons: [] },
					crew: { readable: true, writable: true, proposal: false, reasons: [] }
				},
				update: { allowed: true, proposal: false, reasons: [] },
				delete: { allowed: true, proposal: false, reasons: [] },
				moves: {},
				proposal_moves: {}
			};
		},
		changes: (_read, emit) => {
			readers.add(emit);
			return () => {
				readers.delete(emit);
			};
		}
	});
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(Harness, {
		target,
		props: { fuselage: fixture.fuselage, catalog, representation: 'decorated' }
	});
	const editButton = () =>
		[...target.querySelectorAll<HTMLButtonElement>('[data-record-foot] button')].find(
			(button) => button.textContent?.trim() === 'Edit'
		) ?? null;
	try {
		await expect.poll(() => editButton()).not.toBeNull();
		const initialCalls = capabilityCalls;

		// Same-revision re-emit: Edit stays mounted and capabilities are not refetched
		current = { ...current };
		for (const read of readers) read();
		await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
		expect(editButton()).not.toBeNull();
		expect(capabilityCalls).toBe(initialCalls);

		// New-revision refresh with delayed capabilities: Edit stays visible while capabilities are in flight
		current = { ...current, revision: current.revision + 1, title: 'Paint v4' };
		for (const read of readers) read();
		await expect.poll(() => capabilityCalls).toBe(initialCalls + 1);
		expect(editButton()).not.toBeNull();

		required(pendingCap.release)();
		await expect
			.poll(() => target.querySelector('[data-field=title]')?.textContent)
			.toContain('Paint v4');
		expect(editButton()).not.toBeNull();
	} finally {
		pendingCap.release?.();
		await unmount(view);
		await fixture.dispose();
		await dispose();
		target.remove();
	}
});

const LIMIT = 'Daily limit: 5 of 20 MT left on 23 Dec, this is 25 MT.';
const PLACED =
	'[data-field], [data-field] input, [data-long-detail] p, form, [data-record-main], [data-record-foot], :is(form, [data-record-foot]) button:not([data-form-problems] *, [data-field-description]), [data-form-footer]';
const problems = (footer: HTMLElement) =>
	footer.querySelector<HTMLButtonElement>('[data-form-problems] button');
it.each([
	{ save: 'Create', representation: 'generated', mode: 'create', width: 1200 },
	{ save: 'Create', representation: 'generated', mode: 'create', width: 393 },
	{ save: 'Create named job', representation: 'decorated', mode: 'create', width: 1200 },
	{ save: 'Create named job', representation: 'decorated', mode: 'create', width: 393 },
	{ save: 'Save', representation: 'decorated', mode: 'view', width: 1200 },
	{ save: 'Save', representation: 'decorated', mode: 'view', width: 393 },
	{ save: 'Save', representation: 'generated', mode: 'view', width: 320 },
	{ save: 'Create independent note', representation: 'decorated', mode: 'create', width: 1200 },
	{ save: 'Create independent note', representation: 'decorated', mode: 'create', width: 393 }
] as const)(
	'a refused "$save" ($representation, $width px) moves nothing and says why beside the button',
	async ({ save, representation, mode, width }) => {
		const browser = cdp();
		await browser.send('Emulation.setTouchEmulationEnabled', { enabled: width < 768 });
		try {
			await withRecord(
				{ representation, mode, width, independent_form: true, refused: { message: LIMIT } },
				async (target, acts) => {
					if (mode === 'view')
						await page.getByRole('button', { name: 'Edit', exact: true }).click();
					const own = save === 'Create independent note';
					const input = () =>
						[...target.querySelectorAll<HTMLInputElement>('form [data-field=title] input')].at(
							own ? -1 : 0
						);
					await expect.poll(input).toBeDefined();
					await settled();
					const untouched = positions(target, PLACED);
					await page.elementLocator(required(input())).fill('Too much');
					const button = page.getByRole('button', { name: save, exact: true });
					await expect.element(button).toBeEnabled();
					button.element().scrollIntoView({ block: 'nearest' });
					await settled();
					const before = positions(target, PLACED);
					if (representation === 'generated') expect(before).toEqual(untouched);
					const footer = required(
						target.querySelector<HTMLElement>(
							own ? 'form:last-of-type [data-form-footer]' : '[data-record-foot]'
						)
					);
					expect(problems(footer)).toBeNull();
					await button.click();
					await expect.poll(() => acts.length).toBe(1);
					await expect
						.poll(() =>
							[...target.querySelectorAll('[role=alert]')].map((node) => node.textContent?.trim())
						)
						.toContain(LIMIT);
					await settled();
					expect(positions(target, PLACED)).toEqual(before);
					expect(problems(footer)?.textContent?.trim()).toBe('1');
					// the reason is announced once in the form, and read again from the icon after the toast is gone
					expect(
						[...footer.querySelectorAll('[role=alert]')].map((node) => node.textContent?.trim())
					).toEqual([LIMIT]);
					const list = () =>
						document.querySelector('[data-form-problem-list]')?.textContent?.trim();
					if (!own) {
						expect(list()).toBeUndefined();
						await page.elementLocator(required(problems(footer))).click();
					}
					await expect.poll(list).toBe(LIMIT);
					expect(positions(target, PLACED)).toEqual(before);
				}
			);
		} finally {
			await browser.send('Emulation.setTouchEmulationEnabled', { enabled: false });
		}
	}
);

it('a field the host refuses is named in the footer list until it is changed', async () => {
	await withRecord(
		{
			mode: 'create',
			representation: 'generated',
			refused: { message: 'Crew B is on leave', field: 'crew' }
		},
		async (target, acts) => {
			await page
				.elementLocator(
					required(target.querySelector<HTMLInputElement>('[data-field=title] input'))
				)
				.fill('Paint v4');
			await settled();
			const before = positions(target, PLACED);
			await page.getByRole('button', { name: 'Create', exact: true }).click();
			await expect.poll(() => acts.length).toBe(1);
			const { footer } = chrome(target);
			await expect.poll(() => problems(footer)?.textContent?.trim()).toBe('1');
			expect(positions(target, PLACED)).toEqual(before);
			await page.elementLocator(required(problems(footer))).click();
			await expect
				.poll(() =>
					document
						.querySelector('[data-form-problem-list]')
						?.textContent?.replace(/\s+/g, ' ')
						.trim()
				)
				.toBe('Crew: Crew B is on leave');
			await userEvent.keyboard('{Escape}');
			await page
				.elementLocator(required(target.querySelector<HTMLInputElement>('[data-field=crew] input')))
				.fill('A');
			await expect.poll(() => problems(footer)).toBeNull();
			expect(positions(target, PLACED)).toEqual(before);
		}
	);
});
