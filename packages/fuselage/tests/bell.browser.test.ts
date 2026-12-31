/// <reference types="@vitest/browser-playwright" />
import { expect, it } from '@effect/vitest';
import { Effect, Layer, ManagedRuntime, Queue, Stream } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { cdp, page, userEvent } from 'vitest/browser';
import { mount, unmount } from 'svelte';
import Bell from '../src/shell/Bell.svelte';
import type { NoticeRow } from '../src/protocol/schema.ts';
import type { ActOutcome } from '../src/engine/contracts.ts';
import './support/shell.css';

const at = new Date(Date.now() - 2 * 3_600_000).toISOString();
const notice = (id: string, title: string, fields: Partial<NoticeRow> = {}): NoticeRow => ({
	id,
	source: 'app',
	title,
	body: null,
	link: null,
	at,
	read: false,
	...fields
});
const order = { model: 'orders', id: '1' };

const opened = async (
	rows: readonly NoticeRow[],
	run: (seen: { read: string[][]; to: string[] }) => Promise<void>,
	width = 1200,
	touch = false
) => {
	const previous = { width: innerWidth, height: innerHeight };
	await page.viewport(width, 800);
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const seen: { read: string[][]; to: string[] } = { read: [], to: [] };
	let current = [...rows];
	let emit: (() => void) | undefined;
	const answer = () => ({ rows: [...current], unread: current.filter((row) => !row.read).length });
	const done = Effect.succeed<ActOutcome>({ kind: 'committed', output: null, records: [] });
	const read = (ids: readonly string[]) =>
		Effect.suspend(() => {
			seen.read.push([...ids]);
			current = current.map((row) => (ids.includes(row.id) ? { ...row, read: true } : row));
			emit?.();
			return done;
		});
	const view = mount(Bell, {
		target,
		props: {
			api: {
				mark_notices_read: read,
				mark_all_notices_read: () => read(current.filter((row) => !row.read).map((row) => row.id))
			},
			fuselage: {
				observe: () =>
					Stream.callback<{ rows: NoticeRow[]; unread: number }>((queue) =>
						Effect.sync(() => {
							emit = () => {
								Queue.offerUnsafe(queue, answer());
							};
							emit();
						})
					)
			},
			t: (key: string) => key,
			on_navigate: (href: string) => {
				seen.to.push(href);
			}
		}
	});
	try {
		if (touch) await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true });
		await page.getByTestId('notification-bell').click();
		await run(seen);
	} finally {
		if (touch) await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
		await unmount(view);
		await dispose();
		target.remove();
		await page.viewport(previous.width, previous.height);
	}
};

it('badges each notice as business or system, and narrows to either', () =>
	opened(
		[
			notice('n9', 'Ada merged change !4', { source: 'workspace' }),
			notice('n2', 'Order approved', { link: order, body: 'Ready to ship' }),
			notice('n1', 'Order waiting on you', { link: order, read: true }),
			notice('n0', 'Payslip ready', { read: true })
		],
		async () => {
			const line = (text: string) => page.getByRole('button', { name: new RegExp(text) });
			await expect.element(line('Order approved Business')).toBeInTheDocument();
			await expect.element(line('Ada merged change !4 System')).toBeInTheDocument();
			await page.getByRole('radio', { name: /^System/ }).click();
			await expect.element(page.getByText('Order approved')).not.toBeInTheDocument();
			await expect.element(line('Ada merged change !4')).toBeInTheDocument();
			await page.getByRole('radio', { name: /^Business/ }).click();
			await expect.element(line('Order approved')).toBeInTheDocument();
			await expect.element(page.getByText('Ada merged change !4')).not.toBeInTheDocument();
		}
	));

it('runs from the keyboard: moves, marks read, and opens a whole line', () =>
	opened(
		[
			notice('n3', 'Order approved', { link: order }),
			notice('n2', 'Order waiting on you', { link: order }),
			notice('n1', 'Payslip ready')
		],
		async (seen) => {
			const first = page.getByRole('button', { name: /Order approved/ });
			await expect.element(first).toHaveFocus();
			await userEvent.keyboard('j');
			await expect.element(page.getByRole('button', { name: /Payslip ready/ })).toHaveFocus();
			await userEvent.keyboard('u');
			expect(seen.read).toEqual([['n1']]);
			await userEvent.keyboard('k');
			await expect.element(first).toHaveFocus();
			await userEvent.keyboard('{Enter}');
			expect(seen.read.at(-1)).toEqual(['n3', 'n2']);
			expect(seen.to).toEqual(['/personal/approvals?record=orders/1']);
		}
	));

it('keeps read lines steady until the next open, then moves them to the read tab', () =>
	opened(
		[notice('n1', 'A completed update'), notice('n2', 'Another completed update')],
		async (seen) => {
			await expect.element(page.getByText('A completed update')).toBeVisible();
			// measure the settled popover, not its open animation
			await Promise.all(document.getAnimations().map((animation) => animation.finished));
			const popover = document.querySelector<HTMLElement>('[data-slot="popover-content"]');
			if (popover === null) throw new Error('Missing popover');
			const popoverBefore = popover.getBoundingClientRect();
			const before = page
				.getByRole('button', { name: /A completed update/ })
				.element()
				.getBoundingClientRect();
			await page.getByRole('button', { name: 'Mark all read', exact: true }).click();
			await expect.poll(() => seen.read).toEqual([['n1', 'n2']]);
			await expect.element(page.getByText('A completed update')).toBeVisible();
			const after = page
				.getByRole('button', { name: /A completed update/ })
				.element()
				.getBoundingClientRect();
			expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(1);
			expect(
				Math.abs(popover.getBoundingClientRect().height - popoverBefore.height)
			).toBeLessThanOrEqual(1);
			await page.getByTestId('notification-bell').click();
			await page.getByTestId('notification-bell').click();
			await expect.element(page.getByText('You’re all caught up', { exact: true })).toBeVisible();
			await expect.element(page.getByText('A completed update')).not.toBeInTheDocument();
			const empty = document.querySelector<HTMLElement>('[data-notice-empty]');
			if (empty === null) throw new Error('Missing empty inbox');
			expect(empty.getBoundingClientRect().height).toBeGreaterThanOrEqual(140);
			await page.getByRole('radio', { name: 'Read', exact: true }).click();
			await expect.element(page.getByText('A completed update')).toBeVisible();
			await expect.element(page.getByText('Another completed update')).toBeVisible();
			await page.getByTestId('notification-bell').click();
			await page.getByTestId('notification-bell').click();
			await expect.element(page.getByText('A completed update')).not.toBeInTheDocument();
			await expect.element(page.getByText('You’re all caught up', { exact: true })).toBeVisible();
		}
	));

it('hoists source and read/unread tabs onto the header row without popover or accordion layout shifts', () =>
	opened(
		[
			notice('s1', 'Sync needs attention', { body: 'Database request failed.' }),
			notice('w1', 'Workspace deployed', { source: 'workspace', body: 'Version 2 is live.' }),
			notice('long1', 'kingdee needs attention', {
				body: 'Review Kingdee delivery 41386 (FSourceInterId), invoice 17774 (FSourceInterId). Full details available at https://erp.example.org/invoices/17774 for reconciliation and audit sign-off.'
			}),
			notice('r1', 'Archived notice', { read: true, body: 'Already handled.' })
		],
		async () => {
			await expect.element(page.getByText('Sync needs attention')).toBeVisible();
			await Promise.all(document.getAnimations().map((animation) => animation.finished));
			const popover = document.querySelector<HTMLElement>('[data-slot="popover-content"]');
			if (popover === null) throw new Error('Missing popover');
			const initial = popover.getBoundingClientRect();

			// Title, source tabs, and read/unread icon tabs share the header row.
			const titleBox = page
				.getByText(/^Notifications/)
				.element()
				.getBoundingClientRect();
			const sourceTabBox = page
				.getByRole('radio', { name: /^Business/ })
				.element()
				.getBoundingClientRect();
			const statusTabBox = page
				.getByRole('radio', { name: 'Unread', exact: true })
				.element()
				.getBoundingClientRect();
			expect(
				Math.abs(
					(titleBox.top + titleBox.bottom) / 2 - (sourceTabBox.top + sourceTabBox.bottom) / 2
				)
			).toBeLessThanOrEqual(4);
			expect(
				Math.abs(
					(titleBox.top + titleBox.bottom) / 2 - (statusTabBox.top + statusTabBox.bottom) / 2
				)
			).toBeLessThanOrEqual(4);

			// Clicking a short non-expandable notice marks it read without expanding or shifting height.
			const shortBtn = page.getByRole('button', { name: /Sync needs attention/ }).element();
			const shortBefore = shortBtn.getBoundingClientRect();
			await page.getByRole('button', { name: /Sync needs attention/ }).click();
			await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			expect(
				Math.abs(shortBtn.getBoundingClientRect().height - shortBefore.height)
			).toBeLessThanOrEqual(1);
			expect(Math.abs(popover.getBoundingClientRect().height - initial.height)).toBeLessThanOrEqual(
				1
			);
			expect(Math.abs(popover.getBoundingClientRect().top - initial.top)).toBeLessThanOrEqual(1);

			// Expanding a long notice keeps the popover box and the row's title position rock-steady.
			const longRow = page.getByRole('button', { name: /kingdee needs attention/ }).element();
			const longTitleBefore = longRow.getBoundingClientRect().top;
			await page.getByRole('button', { name: 'Show more', exact: true }).click();
			await expect
				.element(page.getByRole('button', { name: 'Show less', exact: true }))
				.toBeVisible();
			await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			expect(Math.abs(longRow.getBoundingClientRect().top - longTitleBefore)).toBeLessThanOrEqual(
				1
			);
			expect(Math.abs(popover.getBoundingClientRect().height - initial.height)).toBeLessThanOrEqual(
				1
			);
			expect(Math.abs(popover.getBoundingClientRect().top - initial.top)).toBeLessThanOrEqual(1);

			// Switching source and read/unread tabs never changes the popover's size or position.
			await page.getByRole('radio', { name: /^System/ }).click();
			await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			expect(Math.abs(popover.getBoundingClientRect().height - initial.height)).toBeLessThanOrEqual(
				1
			);
			expect(Math.abs(popover.getBoundingClientRect().top - initial.top)).toBeLessThanOrEqual(1);

			await page.getByRole('radio', { name: /^All/ }).click();
			await page.getByRole('radio', { name: 'Read', exact: true }).click();
			await expect.element(page.getByText('Archived notice')).toBeVisible();
			await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			expect(Math.abs(popover.getBoundingClientRect().height - initial.height)).toBeLessThanOrEqual(
				1
			);
			expect(Math.abs(popover.getBoundingClientRect().top - initial.top)).toBeLessThanOrEqual(1);
		}
	));

it('expands long messages in place, linkifies inline URLs, and navigates via CTA for path links', () =>
	opened(
		[
			notice('k1', 'kingdee needs attention', {
				body: 'Review Kingdee delivery 41386 (FSourceInterId), invoice 17774 (FSourceInterId). Full details available at https://erp.example.org/invoices/17774 for reconciliation and audit sign-off.',
				link: { path: '/app/kingdee/reconcile', label: 'Open reconciliation' }
			})
		],
		async (seen) => {
			await expect
				.element(page.getByRole('button', { name: 'Show more', exact: true }))
				.toBeVisible();
			await page.getByRole('button', { name: 'Show more', exact: true }).click();
			await expect.element(page.getByText(/reconciliation and audit sign-off\./)).toBeVisible();
			const inlineLink = page.getByRole('link', { name: 'https://erp.example.org/invoices/17774' });
			await expect.element(inlineLink).toBeVisible();
			await expect
				.element(inlineLink)
				.toHaveAttribute('href', 'https://erp.example.org/invoices/17774');
			await page.getByRole('button', { name: 'Open reconciliation' }).click();
			expect(seen.to).toEqual(['/app/kingdee/reconcile']);
		}
	));

it('renders Markdown headings, tables, badges, and links in the notification center (collapsed and expanded)', () =>
	opened(
		[
			notice('md1', 'Orders affected: 2. Please review.', {
				body: [
					'Stock changed.',
					'',
					'### Can no longer be fulfilled',
					'| Order | Tags | Detail |',
					'| --- | --- | --- |',
					'| **TR-1** | `SO` `Sales` | [Open order](/app/sales/orders?record=orders%2F1) |',
					'',
					'### Can be fulfilled again',
					'| Order | Tags | Detail |',
					'| --- | --- | --- |'
				].join('\n')
			})
		],
		async (seen) => {
			// Collapsed preview renders Markdown directly (no raw pipes or orphan empty headings).
			const preview = document.querySelector<HTMLElement>('[data-notice-preview]');
			if (preview === null) throw new Error('Missing collapsed Markdown preview');
			await expect.poll(() => preview.querySelector('h3')?.textContent?.trim()).toBe('Can no longer be fulfilled');
			await expect.poll(() => preview.querySelector('table') !== null).toBe(true);
			expect(preview.textContent ?? '').not.toContain('Can be fulfilled again');
			expect(preview.textContent ?? '').not.toContain('| --- |');

			// Expand to view full Markdown detail and navigate via same-origin Markdown link.
			await page.getByRole('button', { name: 'Show more', exact: true }).click();
			const detail = document.querySelector<HTMLElement>('[data-notice-detail]');
			if (detail === null) throw new Error('Missing expanded Markdown detail');
			await expect.poll(() => detail.querySelector('table') !== null).toBe(true);
			expect([...detail.querySelectorAll('code')].map((el) => el.textContent)).toEqual(['SO', 'Sales']);
			await page.getByRole('link', { name: 'Open order' }).click();
			expect(seen.to).toEqual(['/app/sales/orders?record=orders%2F1']);
		}
	));

it('keeps the source picker and read actions in reach on a phone', () =>
	opened(
		[notice('1', 'Order approved'), notice('2', 'Workspace deployed', { source: 'workspace' })],
		async () => {
			const source = page.getByRole('combobox', { name: /Show notifications/ });
			await expect.element(source).toBeVisible();
			await source.click();
			await page.getByRole('option', { name: /^System/ }).click();
			await expect.element(page.getByText('Order approved')).not.toBeInTheDocument();
			await expect.element(page.getByText('Workspace deployed')).toBeVisible();
			const mark = page.getByRole('button', { name: 'Mark all read' }).element();
			expect(mark.getBoundingClientRect().height).toBeGreaterThanOrEqual(36);
			expect(mark.getBoundingClientRect().right).toBeLessThanOrEqual(innerWidth);
		},
		320,
		true
	));

it('widens the popover, hovers the entire row across CTA and Show more, and animates Show more like Accordion', () =>
	opened(
		[
			notice('g2', 'Integration failed: kingdee', {
				source: 'workspace',
				body: 'the workspace ran out of memory, and this was its largest call',
				link: { path: '/workspace/bulletin', label: 'Open in the Bulletin' }
			}),
			notice('g1', 'Integration failed: kingdee', {
				source: 'workspace',
				body: 'earlier memory spike',
				link: { path: '/workspace/bulletin', label: 'Open in the Bulletin' },
				at: new Date(Date.now() - 4 * 3_600_000).toISOString()
			})
		],
		async (seen) => {
			await expect.element(page.getByText('Integration failed: kingdee')).toBeVisible();
			await Promise.all(document.getAnimations().map((animation) => animation.finished));
			const popover = document.querySelector<HTMLElement>('[data-slot="popover-content"]');
			if (popover === null) throw new Error('Missing popover');
			// Widened to 32rem (512px) on desktop.
			expect(popover.getBoundingClientRect().width).toBeGreaterThanOrEqual(500);

			const item = document.querySelector<HTMLLIElement>('li:has([data-notice])');
			if (item === null) throw new Error('Missing notification item');
			const restBg = getComputedStyle(item).backgroundColor;

			// Hovering the CTA or Show more highlights the entire <li> uniformly.
			await userEvent.hover(page.getByRole('button', { name: 'Open in the Bulletin' }));
			await Promise.all(item.getAnimations().map((animation) => animation.finished));
			const hoveredBg = getComputedStyle(item).backgroundColor;
			expect(hoveredBg).not.toBe(restBg);
			const titleBtn = item.querySelector<HTMLElement>('[data-notice]');
			if (titleBtn === null) throw new Error('Missing notice button');
			expect(getComputedStyle(titleBtn).backgroundColor).toBe('rgba(0, 0, 0, 0)');

			await userEvent.hover(page.getByRole('button', { name: 'Show more', exact: true }));
			await Promise.all(item.getAnimations().map((animation) => animation.finished));
			expect(getComputedStyle(item).backgroundColor).toBe(hoveredBg);

			// Clicking Show more animates the older updates disclosure with the accordion curve and toggles aria-expanded.
			const expandBtn = page.getByRole('button', { name: 'Show more', exact: true });
			await expect.element(expandBtn).toHaveAttribute('aria-expanded', 'false');
			await expandBtn.click();
			const updatesPanel = document.querySelector<HTMLElement>('[data-notice-updates]');
			if (updatesPanel === null) throw new Error('Missing expanded updates panel');
			expect(updatesPanel.getAnimations().length).toBeGreaterThan(0);
			await Promise.all(updatesPanel.getAnimations().map((animation) => animation.finished));
			await expect.element(page.getByText('earlier memory spike')).toBeVisible();
			const collapseBtn = page.getByRole('button', { name: 'Show less', exact: true });
			await expect.element(collapseBtn).toHaveAttribute('aria-expanded', 'true');
			await collapseBtn.click();
			await expect
				.element(page.getByRole('button', { name: 'Show more', exact: true }))
				.toBeVisible();

			// Clicking the CTA still navigates as expected.
			await page.getByRole('button', { name: 'Open in the Bulletin' }).click();
			expect(seen.to).toEqual(['/workspace/bulletin']);
		}
	));
