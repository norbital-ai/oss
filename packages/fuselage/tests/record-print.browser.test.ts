/// <reference types="@vitest/browser-playwright" />
// The print route's view (`?record=<model>/<id>&print`, `ctx.convert.record`): the record alone, no sheet or footer
// controls, and `<html data-fuselage-print="ready">` only once its reads have settled.
import { expect, it } from '@effect/vitest';
import { cdp } from 'vitest/browser';
import { Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import type { UiContext } from '@norbital-ai/ui';
import { mount, unmount } from 'svelte';
import type { KindsHost } from '../../ui/src/kinds/context.ts';
import { scriptedFuselage } from '../../ui/tests/scripted-fuselage.ts';
import RecordPrint from '../src/shell/RecordPrint.svelte';
import RecordPrintChartHost from './support/record-print-chart-host.svelte';
import './support/shell.css';

// Print readiness includes lazy chart imports, drawing and font loading.
// Observe the same signal as the host instead of racing Vite's first transform.
const printReady = () =>
	new Promise<void>((resolve) => {
		const root = document.documentElement;
		const check = () => {
			if (!root.dataset['fuselagePrint']) return;
			observer.disconnect();
			resolve();
		};
		const observer = new MutationObserver(check);
		observer.observe(root, { attributes: true, attributeFilter: ['data-fuselage-print'] });
		check();
	});

const catalog = {
	jobs: {
		label: ['title'],
		fields: { title: { kind: 'text' }, crew: { kind: 'text', optional: true } }
	}
} satisfies NonNullable<KindsHost['catalog']>;

it('renders the record view without chrome and signals ready when its reads settle', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	const fixture = await scriptedFuselage({
		catalog,
		answer: async (read) => {
			if (read.m !== 'view') return [];
			await held;
			return {
				jobs: {
					rows: [{ id: 'j1', revision: 1, title: 'Paint v3', crew: 'B' }],
					next: null,
					total: 1
				}
			};
		}
	});
	const fuselage = fixture.fuselage;
	const ctx: UiContext = {
		ui: { fuselage, kinds: { catalog, query: (request) => fuselage.query(request) } }
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(RecordPrint, { target, props: { ctx, model: 'jobs', id: 'j1' } });
	try {
		await expect.poll(() => target.querySelector('[aria-busy="true"]')).not.toBeNull();
		expect(document.documentElement.dataset['fuselagePrint']).toBeUndefined();
		release();
		await printReady();
		expect(document.documentElement.dataset['fuselagePrint']).toBe('ready');
		expect(target.querySelector('[data-view=record]')?.textContent).toContain('Paint v3');
		expect(target.querySelector('[data-sheet-side]')).toBeNull();
		const foot = target.querySelector<HTMLElement>('[data-record-foot]');
		if (foot !== null) expect(getComputedStyle(foot).display).toBe('none');
	} finally {
		await unmount(view);
		await fixture.dispose();
		await dispose();
		target.remove();
	}
	expect(document.documentElement.dataset['fuselagePrint']).toBeUndefined();
});

it('renders charts with real dimensions and a white page background when print settles', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const reportCatalog = {
		report: { label: ['title'], fields: { title: { kind: 'text' } } }
	} satisfies NonNullable<KindsHost['catalog']>;
	const fixture = await scriptedFuselage({
		catalog: reportCatalog,
		answer: async (read) => {
			if (read.m !== 'view') return [];
			return {
				report: {
					rows: [{ id: 'r1', revision: 1, title: 'Portfolio report · 2026-12-02' }],
					next: null,
					total: 1
				}
			};
		}
	});
	const fuselage = fixture.fuselage;
	const ctx: UiContext = {
		ui: { fuselage, kinds: { catalog: reportCatalog, query: (request) => fuselage.query(request) } }
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const client = cdp();
	await client.send('Emulation.setEmulatedMedia', { media: 'print' });
	const view = mount(RecordPrintChartHost, { target, props: { ctx, model: 'report', id: 'r1' } });
	try {
		await printReady();
		expect(document.documentElement.dataset['fuselagePrint']).toBe('ready');
		expect(getComputedStyle(document.body).backgroundColor).toBe('rgb(255, 255, 255)');
		const tools = target.querySelector<HTMLElement>('[data-record-tools]');
		if (tools !== null) expect(getComputedStyle(tools).display).toBe('none');
		const charts = [...target.querySelectorAll<HTMLElement>('[data-view="chart"]')];
		expect(charts.length).toBe(2);
		for (const fig of charts) {
			const lc = fig.querySelector<HTMLElement>('.lc-root-container');
			const svg = fig.querySelector<SVGSVGElement>('svg');
			expect(lc?.getBoundingClientRect().width).toBeGreaterThan(100);
			expect(lc?.getBoundingClientRect().height).toBeGreaterThan(100);
			expect(Number(svg?.getAttribute('width'))).toBeGreaterThan(100);
			expect(Number(svg?.getAttribute('height'))).toBeGreaterThan(100);
			expect(svg?.getAttribute('font-family')).toContain('Geist');
			const tickText = fig.querySelector<SVGTextElement>('svg text');
			expect(tickText?.getAttribute('font-family')).toContain('Geist');
			expect(fig.querySelectorAll('svg path, svg rect').length).toBeGreaterThan(0);
		}
	} finally {
		await client.send('Emulation.setEmulatedMedia', { media: '' });
		await unmount(view);
		await fixture.dispose();
		await dispose();
		target.remove();
	}
});
