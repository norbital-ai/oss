/// <reference types="@vitest/browser-playwright" />
import { expect, it } from '@effect/vitest';
import { Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { cdp, page, userEvent } from 'vitest/browser';
import { mount, unmount } from 'svelte';
import Board from '../../ui/src/board/Board.svelte';
import Harness from '../../ui/tests/view-harness.svelte';
import { scriptedFuselage } from '../../ui/tests/scripted-fuselage.ts';
import { required } from './support/required.ts';
import './support/shell.css';

it('expanding a lane leaves hints closed and keeps its search keyboard-accessible', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const catalog = {
		jobs: {
			record_label: 'record.title',
			label: ['title'],
			search: ['title'],
			fields: {
				title: { kind: 'text' },
				status: { kind: 'enum', values: ['active'] }
			}
		}
	} satisfies Parameters<typeof scriptedFuselage>[0]['catalog'];
	const fixture = await scriptedFuselage({
		catalog,
		answer: (read) =>
			read.m === 'aggregate'
				? { rows: [{ key: { status: 'active' }, count: 2 }], next: null }
				: {
						jobs: {
							rows: [
								{ id: '1', revision: 1, title: 'Pump alpha', status: 'active' },
								{ id: '2', revision: 1, title: 'Valve beta', status: 'active' }
							],
							total: 2,
							next: null
						}
					}
	});
	const previous = {
		width: innerWidth,
		height: innerHeight,
		dark: document.documentElement.classList.contains('dark')
	};
	await page.viewport(1200, 900);
	const target = document.createElement('div');
	target.style.cssText = 'height:100%;padding:24px;background:var(--color-background)';
	document.body.replaceChildren(target);
	const view = mount(Harness, {
		target,
		props: {
			fuselage: fixture.fuselage,
			catalog,
			part: 'board',
			view: Board,
			props: { of: 'jobs', by: 'status', card: ['title'], toolbar: false }
		}
	});
	try {
		const expand = page.getByRole('button', { name: 'Expand Active' });
		await expand.click();
		await expect.element(page.getByRole('dialog')).toBeVisible();
		const opener = target.querySelector('[data-lane-expand]');
		await expect.poll(() => document.activeElement?.hasAttribute('data-lane-dialog')).toBe(true);
		expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
		await userEvent.keyboard('{Tab}');
		await expect.poll(() => document.activeElement?.hasAttribute('data-search-toggle')).toBe(true);
		await expect.element(page.getByRole('tooltip', { name: 'Search', exact: true })).toBeVisible();
		await userEvent.keyboard('{Enter}');
		const search = page.getByRole('searchbox', { name: 'Search', exact: true });
		await expect.element(search).toBeVisible();
		// the popover moves focus into its input asynchronously; Escape must wait for that focus,
		// otherwise it is dispatched to the dialog underneath and closes the wrong layer
		await expect.element(search).toHaveFocus();
		await userEvent.keyboard('{Escape}');
		// Escape dismisses the search popover, never the dialog beneath it: assert the state before a
		// click so a bubbling Escape fails here, not as a 15-second Playwright actionability timeout.
		await expect.poll(() => document.querySelector('[data-search-panel]')).toBeNull();
		await expect.poll(() => document.activeElement?.hasAttribute('data-search-toggle')).toBe(true);
		await expect.element(page.getByRole('dialog')).toBeVisible();
		await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
		await expect.poll(() => document.activeElement === opener).toBe(true);
	} finally {
		await unmount(view);
		await dispose();
		target.remove();
		document.documentElement.classList.toggle('dark', previous.dark);
		await page.viewport(previous.width, previous.height);
	}
});

it('keeps selection actions inside the board at phone and desktop widths', async () => {
	const previous = { width: innerWidth, height: innerHeight };
	const catalog = {
		jobs: {
			label: ['title'],
			delete: true,
			fields: { title: { kind: 'text' }, status: { kind: 'enum', values: ['active'] } }
		}
	} satisfies Parameters<typeof scriptedFuselage>[0]['catalog'];
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const fixture = await scriptedFuselage({
		catalog,
		answer: (read) =>
			read.m === 'aggregate'
				? { rows: [{ key: { status: 'active' }, count: 1 }], next: null }
				: {
						jobs: {
							total: 1,
							rows: [{ id: '1', revision: 1, title: 'Pump alpha', status: 'active' }],
							next: null
						}
					}
	});
	const target = document.createElement('div');
	target.style.cssText = 'height:100%;padding:16px';
	document.body.replaceChildren(target);
	const view = mount(Harness, {
		target,
		props: {
			fuselage: fixture.fuselage,
			catalog,
			part: 'board',
			view: Board,
			props: { of: 'jobs', by: 'status', card: ['title'], toolbar: { select: true, new: () => {} } }
		}
	});
	try {
		await page.viewport(320, 700);
		await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true });
		await expect.element(page.getByText('Pump alpha', { exact: true })).toBeVisible();
		const checkbox = required(target.querySelector<HTMLButtonElement>('[data-select-lane]'));
		await expect.poll(() => getComputedStyle(checkbox).opacity).toBe('1');
		checkbox.click();
		await expect.poll(() => target.querySelector('[data-selection]')).not.toBeNull();
		for (const width of [320, 1200]) {
			await page.viewport(width, 700);
			const dock = required(target.querySelector<HTMLElement>('[data-selection]'));
			expect(dock.clientWidth).toBeGreaterThan(200);
			expect(dock.scrollWidth).toBeLessThanOrEqual(dock.clientWidth + 1);
			const clear = required(dock.querySelector<HTMLElement>('[data-select-clear]'));
			expect(clear.getBoundingClientRect().right).toBeLessThanOrEqual(width);
		}
	} finally {
		await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
		await unmount(view);
		await fixture.dispose();
		await dispose();
		target.remove();
		await page.viewport(previous.width, previous.height);
	}
});

it('pages by one lane on a phone, preserving the card scroll and a direct picker route', async () => {
	const previous = { width: innerWidth, height: innerHeight };
	const lanes = ['waiting', 'active', 'done'];
	const catalog = {
		jobs: {
			label: ['title'],
			fields: { title: { kind: 'text' }, status: { kind: 'enum', values: lanes } }
		}
	} satisfies Parameters<typeof scriptedFuselage>[0]['catalog'];
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const fixture = await scriptedFuselage({
		catalog,
		answer: (read) => {
			if (read.m === 'aggregate')
				return { rows: lanes.map((status) => ({ key: { status }, count: 20 })), next: null };
			const status =
				lanes.find((value) => JSON.stringify(read).includes('"' + value + '"')) ?? 'waiting';
			const rows = Array.from({ length: 20 }, (_, i) => ({
				id: status + '-' + i,
				revision: 1,
				title: status + ' job ' + i,
				status
			}));
			return { jobs: { rows, total: rows.length, next: null } };
		}
	});
	await page.viewport(390, 700);
	const client = cdp();
	await client.send('Emulation.setTouchEmulationEnabled', { enabled: true });
	const target = document.createElement('div');
	target.style.cssText = 'height:100%;padding:16px';
	document.body.replaceChildren(target);
	const view = mount(Harness, {
		target,
		props: {
			fuselage: fixture.fuselage,
			catalog,
			part: 'board',
			view: Board,
			props: { of: 'jobs', by: 'status', lanes, columns: 3, card: ['title'], toolbar: false }
		}
	});
	try {
		await expect.element(page.getByText('waiting job 0', { exact: true })).toBeVisible();
		const port = required(target.querySelector<HTMLElement>('[data-lane-reel]'));
		const active = () => required(port.querySelector<HTMLElement>('[data-lane]:not([inert])'));
		const snapped = async (key: string) => {
			const lane = required(
				Array.from(port.querySelectorAll<HTMLElement>('[data-lane]')).find(
					(el) => el.dataset['lane'] === JSON.stringify(key)
				) ?? null
			);
			// Wait for the physical snap and the active lane independently.
			await expect
				.poll(() => Math.abs(port.getBoundingClientRect().left - lane.getBoundingClientRect().left))
				.toBeLessThanOrEqual(1);
			await expect.poll(() => active().dataset['lane']).toBe(JSON.stringify(key));
		};
		expect(getComputedStyle(port).scrollSnapType).toBe('x mandatory');
		expect(getComputedStyle(active()).scrollSnapStop).toBe('always');
		expect(active().clientWidth + 2).toBe(port.clientWidth);
		const list = required(active().querySelector<HTMLElement>('[data-lane-scroll]'));
		// CDP sends screen coordinates to the browser hosting the Vitest iframe.
		const swipe = async (dx: number, dy: number) => {
			const box = port.getBoundingClientRect();
			const frame = window.frameElement?.getBoundingClientRect();
			const scale = frame ? frame.width / innerWidth : 1;
			const x = (frame?.left ?? 0) + (box.left + box.width / 2 - dx / 2) * scale;
			const y = (frame?.top ?? 0) + (box.top + box.height / 2 - dy / 2) * scale;
			await client.send('Input.dispatchTouchEvent', {
				type: 'touchStart',
				touchPoints: [{ x, y }]
			});
			// Pace the gesture on compositor frames. Back-to-back CDP calls
			// otherwise simulate a different fling speed on each runner.
			for (let i = 1; i <= 12; i++) {
				await new Promise(requestAnimationFrame);
				await client.send('Input.dispatchTouchEvent', {
					type: 'touchMove',
					touchPoints: [{ x: x + (dx * scale * i) / 12, y: y + (dy * scale * i) / 12 }]
				});
			}
			await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		};
		// A new touch during momentum stops the vertical fling. Start the
		// horizontal gesture only once Chromium has finished scrolling the list.
		const settled = new Promise<void>((resolve) => {
			list.addEventListener('scrollend', () => resolve(), { once: true });
		});
		await swipe(0, -180);
		await settled;
		expect(list.scrollTop).toBeGreaterThan(0);
		await snapped('waiting');
		await swipe(-260, 0);
		await snapped('active');
		await expect.element(page.getByRole('combobox', { name: /Active/ })).toBeVisible();
		await swipe(260, 0);
		await snapped('waiting');
		expect(list.scrollTop).toBeGreaterThan(0);
		await page.getByRole('combobox', { name: /Waiting/ }).click();
		await page.getByRole('option', { name: /Done/ }).click();
		await snapped('done');
		await page.viewport(320, 680);
		await snapped('done');
		await page.viewport(1200, 700);
		await expect.poll(() => port.querySelectorAll('[inert]').length).toBe(0);
		expect(getComputedStyle(port).display).toBe('grid');
	} finally {
		await client.send('Emulation.setTouchEmulationEnabled', { enabled: false });
		await unmount(view);
		await fixture.dispose();
		await dispose();
		target.remove();
		await page.viewport(previous.width, previous.height);
	}
});
