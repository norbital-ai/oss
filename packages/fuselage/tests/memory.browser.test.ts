// Norbius's memory page over a scripted store: what a member and an administrator can do with its notes, at both widths.
import { expect, it } from 'vitest';
import { mount, unmount } from 'svelte';
import { page } from 'vitest/browser';
import { Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import Memory from './support/memory.svelte';
import MemoryCenter from './support/memory-center.svelte';
import type {
	MemoryNote,
	MemoryScope,
	MemoryUpkeep,
	SaveMemory
} from '../src/protocol/shell-schemas.ts';
import './support/shell.css';

const note = (
	id: string,
	scope: MemoryScope,
	title: string,
	text: string,
	retired?: Pick<MemoryNote, 'status' | 'superseded_by'>
): MemoryNote => ({
	id,
	scope,
	title,
	text,
	saved_by: 'Ada Lovelace',
	at: '2026-12-21T00:00:00.000Z',
	created: '2026-12-20T00:00:00.000Z',
	revision: 1,
	concepts: ['payment terms'],
	status: retired?.status ?? 'current',
	superseded_by: retired?.superseded_by ?? null
});
const open = (
	create: MemoryScope | null,
	notes: readonly MemoryNote[],
	refuse: string | null = null
) => {
	let kept = notes;
	const saved: SaveMemory[] = [],
		restored: string[] = [];
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.append(target);
	const app = mount(Memory, {
		target,
		props: {
			kept: () => kept,
			create,
			save: (input: SaveMemory) => {
				saved.push(input);
				if (refuse !== null) return refuse;
				kept =
					'scope' in input
						? [note('new', input.scope, input.title, input.text), ...kept]
						: kept.map((one) =>
								one.id === input.id ? { ...one, title: input.title, text: input.text } : one
							);
				return null;
			},
			restore: (id: string) => {
				restored.push(id);
				kept = kept.map((one) =>
					one.id === id ? { ...one, status: 'current', superseded_by: null } : one
				);
			},
			forget: (id: string) => {
				kept = kept.filter((one) => one.id !== id);
			}
		}
	});
	return {
		saved,
		restored,
		close: async () => {
			await unmount(app);
			target.remove();
			await dispose();
		}
	};
};
const WORKSPACE = [
	note('b', 'workspace', 'Backorder', 'An order line with no stock yet.'),
	note('c', 'workspace', 'Net 30', 'Paid within 30 days of the invoice.')
];

for (const width of [1200, 390])
	it(`adds, finds, changes and removes a note (${width})`, async () => {
		await page.viewport(width, 900);
		const view = open('workspace', WORKSPACE);
		try {
			await expect.element(page.getByText('Backorder')).toBeVisible();
			await page.screenshot({ path: `../../../.vitest/memory-${width}.png` });
			await page.getByRole('searchbox', { name: 'Find a note' }).fill('invoice');
			await expect.poll(() => page.getByText('Backorder').elements().length).toBe(0);
			await page.getByText('Net 30', { exact: true }).click();
			await page
				.getByLabelText('What Norbius should know')
				.fill('Paid within 30 days of delivery.');
			await page.screenshot({ path: `../../../.vitest/memory-edit-${width}.png` });
			await page.getByRole('button', { name: 'Save' }).click();
			await page.getByRole('searchbox', { name: 'Find a note' }).fill('');
			await expect.element(page.getByText('Paid within 30 days of delivery.')).toBeVisible();
			await page.getByRole('button', { name: 'Add a note' }).click();
			await expect.element(page.getByRole('button', { name: 'Save' })).toBeDisabled();
			await page.getByLabelText('What it is about').fill('Starter kit');
			await page.getByLabelText('What Norbius should know').fill('Sold as one item.');
			await page.getByRole('button', { name: 'Save' }).click();
			await page.getByText('Starter kit', { exact: true }).click();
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

it('a retired note says what replaced it, and is restored into use', async () => {
	const view = open(null, [
		note('a', 'personal', 'Acme terms', 'Acme pays net 45.'),
		note('d', 'personal', 'Acme payment terms', 'Acme pays net 30.', {
			status: 'superseded',
			superseded_by: { id: 'a', title: 'Acme terms' }
		})
	]);
	try {
		// a list an administrator opens for a member adds no note
		expect(page.getByRole('button', { name: 'Add a note' }).elements()).toHaveLength(0);
		await expect.element(page.getByText('Superseded', { exact: true })).toBeVisible();
		await page.getByText('Acme payment terms', { exact: true }).click();
		await expect
			.element(page.getByText('Superseded by “Acme terms”: Norbius no longer uses it.'))
			.toBeVisible();
		await expect
			.element(page.getByRole('dialog').last().getByText('payment terms', { exact: true }))
			.toBeVisible();
		await page.getByRole('button', { name: 'Restore' }).click();
		await expect
			.poll(() => page.getByText('Superseded', { exact: true }).elements().length)
			.toBe(0);
		expect(view.restored).toEqual(['d']);
	} finally {
		await view.close();
	}
});

it('a refused save says why and keeps what was typed', async () => {
	const REFUSED = 'A note with this title already exists. Open it to change it.';
	const view = open('personal', [note('a', 'personal', 'Reply style', 'Short bullets.')], REFUSED);
	try {
		await page.getByRole('button', { name: 'Add a note' }).click();
		await page.getByLabelText('What it is about').fill('Reply style');
		await page.getByLabelText('What Norbius should know').fill('One sentence.');
		await page.getByRole('button', { name: 'Save' }).click();
		await expect.element(page.getByRole('alert')).toHaveTextContent(REFUSED);
		await expect
			.element(page.getByLabelText('What Norbius should know'))
			.toHaveValue('One sentence.');
	} finally {
		await view.close();
	}
});

for (const width of [1200, 390])
	it(`the command center opens the workspace's notes, then a member's, and turns upkeep off (${width})`, async () => {
		await page.viewport(width, 900);
		const upkeep: { current: MemoryUpkeep; turned: boolean[] } = {
			current: {
				on: true,
				last: { at: '2026-12-21T03:00:00.000Z', reviewed: 7, merged: 1, superseded: 1, obsolete: 1 }
			},
			turned: []
		};
		const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
		const target = document.createElement('div');
		document.body.append(target);
		const app = mount(MemoryCenter, {
			target,
			props: {
				owners: [
					{ id: null, name: null, notes: 2, current: 2 },
					{ id: 'm1', name: 'Grace Hopper', notes: 2, current: 1 }
				],
				notes: {
					'': WORKSPACE,
					m1: [
						note('a', 'personal', 'Acme terms', 'Acme pays net 45.'),
						note('d', 'personal', 'Acme payment terms', 'Acme pays net 30.', {
							status: 'superseded',
							superseded_by: { id: 'a', title: 'Acme terms' }
						})
					]
				},
				upkeep
			}
		});
		try {
			await expect.element(page.getByText('Backorder')).toBeVisible();
			await expect.element(page.getByRole('button', { name: 'Add a note' })).toBeVisible();
			await expect
				.element(page.getByText(/Last tidied .*: 1 merged, 1 superseded, 1 no longer relevant\./))
				.toBeVisible();
			await page.getByRole('combobox', { name: 'Whose notes' }).click();
			await page.getByRole('option', { name: /Grace Hopper/ }).click();
			await expect.element(page.getByText('Acme payment terms')).toBeVisible();
			expect(page.getByText('Backorder').elements()).toHaveLength(0);
			// a member's notes are managed here, never added to
			expect(page.getByRole('button', { name: 'Add a note' }).elements()).toHaveLength(0);
			await page.screenshot({ path: `../../../.vitest/memory-center-${width}.png` });
			await page.getByRole('checkbox').click();
			await expect.poll(() => upkeep.turned).toEqual([false]);
			expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
		} finally {
			await unmount(app);
			target.remove();
			await dispose();
			await page.viewport(1200, 900);
		}
	});

it('hides the owner combobox when only workspace memory exists', async () => {
	const upkeep: { current: MemoryUpkeep; turned: boolean[] } = {
		current: { on: true, last: null },
		turned: []
	};
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.append(target);
	const app = mount(MemoryCenter, {
		target,
		props: {
			owners: [{ id: null, name: null, notes: 0, current: 0 }],
			notes: { '': [] },
			upkeep
		}
	});
	try {
		await expect.element(page.getByText('Nothing is remembered yet')).toBeVisible();
		expect(page.getByRole('combobox', { name: 'Whose notes' }).elements()).toHaveLength(0);
	} finally {
		await unmount(app);
		target.remove();
		await dispose();
	}
});
