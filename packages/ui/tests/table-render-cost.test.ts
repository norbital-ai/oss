// What a Table costs to show: no layout box is read while it mounts (widths come from the boxes the browser lays out),
// and each cell formats through formatters built once.
import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, it } from '@effect/vitest';
import { vi } from 'vitest';
import type { KindsHost } from '../src/kinds/context.ts';
import type { TableProps } from '../src/table/Table.svelte';
import type { Row } from '../src/model/types.ts';
import { format } from '../src/kinds/kind.ts';
import { browser, required, viewFixture } from './view-fixture.ts';

const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./view-harness.svelte');
const { default: Table } = await import('../src/table/Table.svelte');
const { default: NestedHarness } = await import('./nested-table-harness.svelte');

const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of mounted.splice(0).reverse()) await close();
	localStorage.clear();
	vi.restoreAllMocks();
});
const settle = async () => {
	for (let i = 0; i < 3; i++) {
		flushSync();
		await tick();
	}
};

const catalog: NonNullable<KindsHost['catalog']> = {
	orders: {
		record_label: 'record.number',
		label: ['number'],
		fields: {
			revision: { kind: 'int' },
			number: { kind: 'text' },
			status: { kind: 'enum', values: ['open', 'closed'] },
			ordered_on: { kind: 'date' },
			total: { kind: 'money', currency: 'currency' },
			currency: { kind: 'text' },
			line_count: { kind: 'int' },
			open_line_count: { kind: 'int' },
			note: { kind: 'text' },
			warehouse: { kind: 'text' }
		}
	}
};
const rows: Row[] = Array.from({ length: 25 }, (_, i) => ({
	id: `o${i}`,
	revision: 1,
	number: `SO-${100 + i}`,
	status: i % 2 === 0 ? 'open' : 'closed',
	ordered_on: '2026-12-01',
	total: `${1000 + i}.50`,
	currency: 'SGD',
	line_count: 4,
	open_line_count: i % 4,
	note: 'A long note nobody shows',
	warehouse: 'North'
}));

async function mountOrders(props: Partial<Omit<TableProps, 'ctx' | 'of'>>) {
	const fixture = await viewFixture({
		catalog,
		read: () => ({ rows: [...rows], next: null, total: rows.length })
	});
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(Harness, {
		target,
		props: {
			fuselage: fixture.fuselage,
			catalog,
			part: 'table',
			view: Table,
			props: { of: 'orders', ...props }
		}
	});
	mounted.push(async () => {
		await unmount(app);
		target.remove();
	});
	await vi.waitFor(async () => {
		await settle();
		assert.equal(target.querySelectorAll('tbody tr').length, rows.length);
	});
}

const mountNested = async (products: readonly string[]) => {
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(NestedHarness, {
		target,
		props: {
			rows: products.map((product, i) => ({
				id: `n${i}`,
				number: `ORD-${i}`,
				party: 'Northwind Materials',
				lines: [
					{ id: `n${i}a`, product, qty: '1,990', unit: 'MT', price: 'USD 20' },
					{ id: `n${i}b`, product: 'Resin', qty: '10', unit: 'MT', price: 'USD 12,000' }
				]
			}))
		}
	});
	mounted.push(async () => {
		await unmount(app);
		target.remove();
	});
	await settle();
	return target;
};

/** The browser's ResizeObserver, driven by the test: `layOut` delivers one frame's boxes to every observer. */
class FakeResizeObserver implements ResizeObserver {
	static readonly live = new Set<FakeResizeObserver>();
	readonly targets = new Set<Element>();
	readonly callback: ResizeObserverCallback;
	constructor(callback: ResizeObserverCallback) {
		this.callback = callback;
		FakeResizeObserver.live.add(this);
	}
	observe(target: Element) {
		this.targets.add(target);
	}
	unobserve(target: Element) {
		this.targets.delete(target);
	}
	disconnect() {
		this.targets.clear();
	}
}
/** A laid-out element's width: its text at 8 px a character, and 24 px of padding. */
const widthOf = (element: Element) => (element.textContent?.trim().length ?? 0) * 8 + 24;
const layOut = async () => {
	for (const observer of [...FakeResizeObserver.live]) {
		const entries = [...observer.targets].map((target): ResizeObserverEntry => {
			const size = { inlineSize: widthOf(target), blockSize: 24 };
			return {
				target,
				borderBoxSize: [size],
				contentBoxSize: [size],
				devicePixelContentBoxSize: [size],
				contentRect: new DOMRect(0, 0, size.inlineSize, size.blockSize)
			};
		});
		if (entries.length > 0) observer.callback(entries, observer);
	}
	await settle();
};
const widthStyle = (col: Element | null) => (col instanceof HTMLElement ? col.style.width : null);
const laidOut = () => {
	FakeResizeObserver.live.clear();
	vi.stubGlobal('ResizeObserver', FakeResizeObserver);
	vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
		return new DOMRect(0, 0, widthOf(this), 24);
	});
};

it.live('a model table and a page of nested detail tables mount without reading a layout box', () =>
	browser(async () => {
		const boxes = vi.spyOn(Element.prototype, 'getBoundingClientRect');
		await mountOrders({
			columns: ['number', 'status', 'ordered_on', 'total'],
			actions: [{ label: 'Close', run: () => {} }]
		});
		const target = await mountNested(Array.from({ length: 12 }, () => 'Polymer Grade A'));
		assert.equal(target.querySelectorAll('tr[data-row-detail]').length, 12);
		assert.equal(target.querySelectorAll('table[data-nested-table]').length, 12);
		assert.deepEqual(
			boxes.mock.contexts.map((element) =>
				element instanceof Element ? element.outerHTML.slice(0, 80) : String(element)
			),
			[]
		);
	})
);

it.live('a table locks each column at the width its header first lays out at', () =>
	browser(async () => {
		laidOut();
		await mountOrders({
			columns: ['number', 'status', 'ordered_on', 'total'],
			actions: [{ label: 'Close', run: () => {} }]
		});
		const table = document.querySelector('th[data-column]')?.closest('table');
		assert.ok(table instanceof HTMLTableElement);
		assert.equal(table.classList.contains('table-fixed'), false);
		await layOut();
		assert.equal(table.classList.contains('table-fixed'), true);
		const headers = [...table.querySelectorAll('thead th[data-column]')];
		assert.deepEqual(
			[...table.querySelectorAll('colgroup > col')].slice(0, headers.length).map(widthStyle),
			headers.map((th) => `${Math.max(64, widthOf(th))}px`)
		);
	})
);

it.live('sibling nested tables laid out in one frame lock together at their widest cell', () =>
	browser(async () => {
		laidOut();
		const target = await mountNested(['Polymer Grade A', 'A much longer resin compound']);
		const tables = [...target.querySelectorAll('table[data-nested-table]')];
		assert.equal(tables.length, 2);
		assert.equal(target.querySelectorAll('table[data-nested-locked]').length, 0);
		await layOut();
		assert.equal(target.querySelectorAll('table[data-nested-locked]').length, 2);
		const product = (table: Element) => widthStyle(table.querySelector('colgroup > col'));
		const widest = widthOf(
			required(target.querySelector('[data-product-btn="n1a"]')?.closest('td'))
		);
		assert.deepEqual(tables.map(product), [`${widest}px`, `${widest}px`]);
	})
);

it('formats a page of cells through formatters built once', () => {
	const kinds = [
		{ kind: 'int' },
		{ kind: 'decimal', scale: 3 },
		{ kind: 'date' },
		{ kind: 'date', precision: 'month' },
		{ kind: 'instant' }
	] as const;
	const page = (n: number) => {
		for (let i = 0; i < n; i++) {
			format({ kind: 'money', currency: 'currency' }, `${i}.5`, {
				locale: 'en-SG',
				currency: 'SGD'
			});
			format(kinds[0], i, { locale: 'en-SG' });
			format(kinds[1], `${i}.125`, { locale: 'en-SG' });
			format(kinds[2], '2026-12-01', { locale: 'en-SG' });
			format(kinds[3], '2026-12-01', { locale: 'en-SG' });
			format(kinds[4], '2026-12-01T08:30:00Z', { locale: 'en-SG', zone: 'Asia/Singapore' });
		}
	};
	page(1);
	const numbers = vi.spyOn(Intl, 'NumberFormat');
	const dates = vi.spyOn(Intl, 'DateTimeFormat');
	const dateText = vi.spyOn(Date.prototype, 'toLocaleString');
	const dayText = vi.spyOn(Date.prototype, 'toLocaleDateString');
	page(50);
	assert.equal(numbers.mock.calls.length, 0);
	assert.equal(dates.mock.calls.length, 0);
	assert.equal(dateText.mock.calls.length + dayText.mock.calls.length, 0);
	// reused formatters still answer the locale's own text
	assert.equal(
		format({ kind: 'money', currency: 'currency' }, '1234.5', { locale: 'en-SG', currency: 'SGD' }),
		'SGD 1,234.50'
	);
	assert.equal(format(kinds[1], '1234567.125', { locale: 'de-DE' }), '1.234.567,125');
	assert.equal(format(kinds[3], '2026-12-01', { locale: 'en-SG' }), 'December 2026');
});
