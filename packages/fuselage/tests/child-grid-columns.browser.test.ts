/// <reference types="@vitest/browser-playwright" />
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { Layer, ManagedRuntime, Schema } from 'effect';
import { mount, unmount } from 'svelte';
import { mount_edge } from '@norbital-ai/ui/effect';
import type { KindsHost } from '../../ui/src/kinds/context.ts';
import type { RecordCapabilities } from '../../ui/src/record/types.ts';
import Record from '../../ui/tests/hostile-record-harness.svelte';
import { scriptedFuselage } from '../../ui/tests/scripted-fuselage.ts';
import './support/filter-editor.css';

const lines = {
	model: 'lines',
	parent: 'job',
	owned: true,
	update: { columns: ['name', 'product'] }
} as const;
const catalog = {
	jobs: {
		label: ['title'],
		fields: { title: { kind: 'text' }, note: { kind: 'text' }, total: { kind: 'text' } },
		update: { columns: ['title'], with: { lines } },
		children: { lines }
	},
	lines: {
		label: ['name'],
		fields: { name: { kind: 'text' }, amount: { kind: 'text' } },
		relations: { job: { targets: ['jobs'] }, product: { targets: ['products'] } },
		update: { columns: ['name', 'product'] }
	},
	products: { record_label: 'record.name', label: ['name'], fields: { name: { kind: 'text' } } }
} satisfies NonNullable<KindsHost['catalog']>;
const roots = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));
const NAME = 'Polyamide resin, 25 kg bags';

/** A job and its lines; their permissions, and the names of the products they link to, once `behind` settles. */
const client = (behind: Promise<void>) =>
	scriptedFuselage({
		catalog,
		answer: async (read) => {
			if (read.m === 'history') return [];
			const rows: {
				readonly [model: string]: readonly { readonly [field: string]: string | number }[];
			} = {
				jobs: [{ id: 'j1', revision: 3, title: 'Job', note: '', total: '' }],
				lines: ['l1', 'l2'].map((id) => ({
					id,
					revision: 7,
					name: NAME,
					amount: NAME,
					product: 'p1',
					job: 'j1'
				})),
				products: [{ id: 'p1', name: NAME }]
			};
			const asked = Object.keys(roots(read.a[0]));
			if (asked.includes('products')) await behind;
			return Object.fromEntries(
				asked.map((root) => [
					root,
					{ rows: rows[root] ?? [], next: null, total: rows[root]?.length ?? 0 }
				])
			);
		},
		capabilities: async (model, id): Promise<RecordCapabilities> => {
			if (model === 'lines') await behind;
			const allowed = { allowed: true, proposal: false, reasons: [] };
			return {
				model,
				id,
				revision: model === 'jobs' ? 3 : 7,
				fields: {
					...Object.fromEntries(
						(model === 'jobs' ? ['title'] : ['name', 'product', 'amount']).map((name) => [
							name,
							{ writable: name !== 'amount', proposal: false, reasons: [] }
						])
					)
				},
				update: allowed,
				delete: allowed,
				moves: {},
				proposal_moves: {}
			};
		}
	});

for (const mode of ['view', 'edit'] as const)
	for (const order of ['with', 'after'] as const)
		test(`a related grid's columns fit the values they show (${mode}, their permissions and names ${order} the rows)`, async () => {
			await page.viewport(1140, 900);
			localStorage.clear();
			const target = document.createElement('div');
			document.body.replaceChildren(target);
			const closeEdge = mount_edge(ManagedRuntime.make(Layer.empty));
			const behind = Promise.withResolvers<void>();
			if (order === 'with') behind.resolve();
			const fixture = await client(behind.promise);
			const view = mount(Record, {
				target,
				props: { fuselage: fixture.fuselage, catalog, value: 'Job', width: 300, mode }
			});
			try {
				const grid = () => target.querySelector<HTMLElement>('[data-child-grid]');
				await expect
					.poll(() => target.querySelectorAll('[data-child-grid] tbody tr').length)
					.toBe(2);
				behind.resolve();
				// each line's name, product and amount, which a line being edited holds in an input and a picker
				const shown = () => grid()?.textContent?.split(NAME).length;
				await expect.poll(shown).toBe(mode === 'view' ? 7 : 5);
				const widths = Object.fromEntries(
					[...(grid()?.querySelectorAll<HTMLElement>('thead th[data-column]') ?? [])].map((th) => [
						th.dataset['column'],
						th.getBoundingClientRect().width
					])
				);
				// the name takes about 170px; a column of its heading, with its share of the panel, under 120
				for (const column of ['name', 'product', 'amount'])
					expect(widths[column]).toBeGreaterThan(150);
			} finally {
				await unmount(view);
				await fixture.dispose();
				await closeEdge();
				document.body.replaceChildren();
				localStorage.clear();
			}
		});
