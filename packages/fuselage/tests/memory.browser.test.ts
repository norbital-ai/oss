// Norbius's memory page over a scripted store: what a member and an administrator can do with its notes, at both widths.
import { expect, it } from 'vitest';
import { mount, unmount } from 'svelte';
import { page } from 'vitest/browser';
import { Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import Memory from './support/memory.svelte';
import type { MemoryNote, MemoryScope, SaveMemory } from '../src/protocol/shell-schemas.ts';
import './support/shell.css';

const note = (id: string, scope: MemoryScope, title: string, text: string): MemoryNote => ({
	id,
	scope,
	title,
	text,
	saved_by: 'Ada Lovelace',
	at: '2026-12-21T00:00:00.000Z',
	revision: 1
});
const open = (scope: MemoryScope, editable: boolean, refuse: string | null = null) => {
	let kept: readonly MemoryNote[] = [
		note('a', 'personal', 'Reply style', 'Short bullets, figures first.'),
		note('b', 'workspace', 'Backorder', 'An order line with no stock yet.'),
		note('c', 'workspace', 'Net 30', 'Paid within 30 days of the invoice.')
	];
	const saved: SaveMemory[] = [];
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.append(target);
	const app = mount(Memory, {
		target,
		props: {
			kept: () => kept,
			scope,
			editable,
			save: (input: SaveMemory) => {
				saved.push(input);
				if (refuse !== null) return refuse;
				kept = 'scope' in input
					? [note('new', input.scope, input.title, input.text), ...kept]
					: kept.map((one) => (one.id === input.id ? { ...one, title: input.title, text: input.text } : one));
				return null;
			},
			forget: (id: string) => {
				kept = kept.filter((one) => one.id !== id);
			}
		}
	});
	return {
		saved,
		close: async () => {
			await unmount(app);
			target.remove();
			await dispose();
		}
	};
};

for (const width of [1200, 390])
	it(`adds, finds, changes and removes a note (${width})`, async () => {
		await page.viewport(width, 900);
		const view = open('workspace', true);
		try {
			// one scope at a time: the member's own note is not among the workspace's
			await expect.element(page.getByText('Backorder')).toBeVisible();
			expect(page.getByText('Reply style').elements()).toHaveLength(0);
			await page.screenshot({ path: `../../../.vitest/memory-${width}.png` });
			await page.getByRole('searchbox', { name: 'Find a note' }).fill('invoice');
			await expect.poll(() => page.getByText('Backorder').elements().length).toBe(0);
			await page.getByRole('button', { name: /Net 30/ }).click();
			await page.getByLabelText('What Norbius should know').fill('Paid within 30 days of delivery.');
			await page.screenshot({ path: `../../../.vitest/memory-edit-${width}.png` });
			await page.getByRole('button', { name: 'Save' }).click();
			await page.getByRole('searchbox', { name: 'Find a note' }).fill('');
			await expect.element(page.getByText('Paid within 30 days of delivery.')).toBeVisible();
			await page.getByRole('button', { name: 'Add a note' }).click();
			await expect.element(page.getByRole('button', { name: 'Save' })).toBeDisabled();
			await page.getByLabelText('What it is about').fill('Starter kit');
			await page.getByLabelText('What Norbius should know').fill('Sold as one item.');
			await page.getByRole('button', { name: 'Save' }).click();
			await page.getByRole('button', { name: /Starter kit/ }).click();
			await page.getByRole('button', { name: 'Remove' }).click();
			await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
			await expect.poll(() => page.getByText('Sold as one item.').elements().length).toBe(0);
			expect(view.saved).toEqual([
				{ id: 'c', revision: 1, title: 'Net 30', text: 'Paid within 30 days of delivery.' },
				{ scope: 'workspace', title: 'Starter kit', text: 'Sold as one item.' }
			]);
			expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
		} finally {
			await view.close();
			await page.viewport(1200, 900);
		}
	});

it('a member opens a workspace note to read it, with nothing to change it by', async () => {
	const view = open('workspace', false);
	try {
		await expect.element(page.getByText('Backorder')).toBeVisible();
		expect(page.getByRole('button', { name: 'Add a note' }).elements()).toHaveLength(0);
		await page.getByRole('button', { name: /Backorder/ }).click();
		await expect.element(page.getByText('An order line with no stock yet.')).toBeVisible();
		for (const name of ['Save', 'Remove']) expect(page.getByRole('button', { name }).elements()).toHaveLength(0);
		await page.getByRole('button', { name: 'Back' }).click();
		await expect.element(page.getByText('Net 30')).toBeVisible();
	} finally {
		await view.close();
	}
});

it('a refused save says why and keeps what was typed', async () => {
	const REFUSED = 'A note with this title already exists. Open it to change it.';
	const view = open('personal', true, REFUSED);
	try {
		await page.getByRole('button', { name: 'Add a note' }).click();
		await page.getByLabelText('What it is about').fill('Reply style');
		await page.getByLabelText('What Norbius should know').fill('One sentence.');
		await page.getByRole('button', { name: 'Save' }).click();
		await expect.element(page.getByRole('alert')).toHaveTextContent(REFUSED);
		await expect.element(page.getByLabelText('What Norbius should know')).toHaveValue('One sentence.');
	} finally {
		await view.close();
	}
});
