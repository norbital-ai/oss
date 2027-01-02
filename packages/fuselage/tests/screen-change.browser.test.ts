// Studio previews a workspace in a frame and sizes it: Phone, Tablet, Desktop, or an edge dragged by hand. This runner's
// tests are in a frame too, so these drag its edge, a step each animation frame.
import { expect, it } from '@effect/vitest';
import { Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { page } from 'vitest/browser';
import { createRawSnippet, mount, unmount } from 'svelte';
import Board from '../../ui/src/board/Board.svelte';
import Table from '../../ui/src/table/Table.svelte';
import Harness from '../../ui/tests/view-harness.svelte';
import { scriptedFuselage } from '../../ui/tests/scripted-fuselage.ts';
import './support/shell.css';

const PHONE = 414;
const DESKTOP = 1200;
const lanes = ['waiting', 'done'];
const catalog = {
	jobs: {
		label: ['title'],
		fields: { title: { kind: 'text' }, status: { kind: 'enum', values: lanes } }
	}
} satisfies Parameters<typeof scriptedFuselage>[0]['catalog'];
// the toolbar measures its trailing controls in the animation frame after each step, and asks for the width there
const toolbar = {
	trailing: createRawSnippet(() => ({ render: () => '<button type="button">Plan</button>' }))
};

const drag = async (from: number, to: number) => {
	for (let step = 1; step <= 12; step++) {
		await new Promise(requestAnimationFrame);
		const width = Math.round(from + ((to - from) * step) / 12);
		window.parent.document.body.style.setProperty('--viewport-width', `${width}px`);
	}
};

const VIEWS = {
	table: {
		part: { part: 'table', view: Table, props: { of: 'jobs', toolbar } },
		phone: 'li',
		desktop: 'table'
	},
	board: {
		part: {
			part: 'board',
			view: Board,
			props: { of: 'jobs', by: 'status', lanes, card: ['title'], toolbar }
		},
		phone: '[data-lane-reel]',
		desktop: '[data-lane]'
	}
} as const;

for (const [name, { part, phone, desktop }] of Object.entries(VIEWS))
	it(`a ${name} follows its frame dragged from phone to desktop width and back`, async () => {
		const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
		const { fuselage, dispose: close } = await scriptedFuselage({
			catalog,
			answer: (read) =>
				read.m === 'aggregate'
					? { rows: lanes.map((status) => ({ key: { status }, count: 1 })), next: null }
					: {
							jobs: {
								rows: [{ id: '1', revision: 1, title: 'Pump alpha', status: 'waiting' }],
								total: 1,
								next: null
							}
						}
		});
		await page.viewport(PHONE, 900);
		const target = document.createElement('div');
		document.body.replaceChildren(target);
		const view = mount(Harness, { target, props: { fuselage, catalog, ...part } });
		const drawn = () =>
			target.querySelector(phone) !== null
				? 'phone'
				: target.querySelector(desktop) !== null
					? 'desktop'
					: 'nothing';
		try {
			await expect.poll(drawn).toBe('phone');
			await drag(PHONE, DESKTOP);
			await expect.poll(drawn).toBe('desktop');
			await drag(DESKTOP, PHONE);
			await expect.poll(drawn).toBe('phone');
		} finally {
			await unmount(view);
			await close();
			await dispose();
			target.remove();
		}
	});
