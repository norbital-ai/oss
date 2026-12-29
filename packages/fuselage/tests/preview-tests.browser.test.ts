/// <reference types="@vitest/browser-playwright" />
import { expect, it } from '@effect/vitest';
import { page, userEvent } from 'vitest/browser';
import { mount, tick, unmount } from 'svelte';
import { PreviewFrame, TestResults } from '@norbital-ai/ui';
import type { StudioTestRun } from '@norbital-ai/host-api';
import './support/shell.css';

const failed: StudioTestRun = {
	id: 'run',
	commit: 'abcdef1234567890',
	state: 'failed',
	started_at: '2026-10-30T12:00:00Z',
	finished_at: '2026-10-30T12:00:01Z',
	summary: { files: 1, total: 1, passed: 0, failed: 1, skipped: 0, duration_ms: 12 },
	files: [
		{
			path: 'src/verify/orders.tla.ts',
			state: 'failed',
			tests: [
				{
					name: 'closes fully invoiced orders',
					state: 'failed',
					error: 'Expected closed, received <open>'
				}
			]
		}
	]
};
it('expands into a modal and returns without reloading the interactive iframe', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	target.style.height = '500px';
	target.style.width = '420px';
	const view = mount(PreviewFrame, { target, props: { src: 'about:blank' } });
	try {
		await tick();
		const frame = target.querySelector('iframe');
		await expect.poll(() => target.querySelector('[data-preview-loading]')).toBeNull();
		const previewDocument = frame?.contentDocument;
		if (previewDocument == null || frame === null) throw new Error('Missing preview document');
		const input = previewDocument.createElement('input');
		input.value = 'Unsaved preview work';
		previewDocument.body.append(input);
		const window = frame.contentWindow;
		await page.getByRole('button', { name: 'Expand preview', exact: true }).click();
		await expect.element(page.getByRole('dialog', { name: 'Preview', exact: true })).toBeVisible();
		const modal = target.querySelector<HTMLElement>('[data-preview-expanded]');
		if (modal === null) throw new Error('Missing expanded preview');
		expect(modal.matches(':popover-open')).toBe(true);
		expect(modal.getBoundingClientRect().width).toBeGreaterThan(innerWidth * 0.9);
		expect(modal.getBoundingClientRect().height).toBeGreaterThan(innerHeight * 0.9);
		expect(frame.contentWindow).toBe(window);
		expect(input.isConnected).toBe(true);
		await userEvent.keyboard('{Escape}');
		await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
		expect(target.querySelector('iframe')).toBe(frame);
		expect(frame.contentWindow).toBe(window);
		expect(input.value).toBe('Unsaved preview work');
		expect(input.isConnected).toBe(true);
	} finally {
		await unmount(view);
		target.remove();
	}
});
it('shows a preview this page may frame but not read, as one on an address of its own', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	target.style.height = '500px';
	const src = 'about:blank';
	const view = mount(PreviewFrame, { target, props: { src } });
	try {
		await expect.poll(() => target.querySelector('[data-preview-loading]')).toBeNull();
		await expect(fetch(src)).rejects.toThrow();
		await tick();
		expect(target.querySelector('[data-preview-failed]')).toBeNull();
	} finally {
		await unmount(view);
		target.remove();
	}
});
it('the preview Verify tab shows parsed failures and preserves the preview iframe', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	target.style.height = '700px';
	const view = mount(PreviewFrame, { target, props: { src: 'about:blank', tests: failed } });
	try {
		await tick();
		const frame = target.querySelector('iframe');
		await page.getByRole('tab', { name: 'Verify · Failed', exact: true }).click();
		await expect.element(page.getByText('Verification failed', { exact: true })).toBeVisible();
		await expect
			.element(page.getByText('Expected closed, received <open>', { exact: true }))
			.toBeVisible();
		expect(target.querySelector('pre open')).toBeNull();
		expect(target.querySelector('iframe')).toBe(frame);
		await page.getByRole('tab', { name: 'Preview', exact: true }).click();
		expect(target.querySelector('iframe')).toBe(frame);
	} finally {
		await unmount(view);
		target.remove();
	}
});
it('running, passed and empty results use distinct text and status colors', async () => {
	const base = {
		id: 'run',
		commit: 'abcdef1234567890',
		started_at: '2026-10-30T12:00:00Z',
		files: []
	};
	const emptySummary = { files: 0, total: 0, passed: 0, failed: 0, skipped: 0, duration_ms: 0 };
	const runs: readonly (readonly [StudioTestRun, string, string])[] = [
		[{ ...base, state: 'running' }, 'Verifying…', 'text-info'],
		[
			{ ...base, state: 'passed', finished_at: '2026-10-30T12:00:01Z', summary: emptySummary },
			'Verified',
			'text-success'
		],
		[
			{ ...base, state: 'empty', finished_at: '2026-10-30T12:00:01Z', summary: emptySummary },
			'No verification specs ran',
			'text-muted-foreground'
		]
	];
	for (const [run, label, color] of runs) {
		const target = document.body.appendChild(document.createElement('div'));
		const view = mount(TestResults, {
			target,
			props: { run }
		});
		try {
			await expect
				.element(page.getByRole('status', { name: label, exact: true }))
				.toHaveTextContent(label);
			expect(target.querySelector('[role=status]')?.classList.contains(color)).toBe(true);
		} finally {
			await unmount(view);
			target.remove();
		}
	}
});

it('verification failures remain readable before any preview has built', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(PreviewFrame, { target, props: { src: null, tests: failed } });
	try {
		await expect
			.element(page.getByRole('status', { name: 'Verification failed', exact: true }))
			.toBeVisible();
		expect(target.querySelector('iframe')).toBeNull();
	} finally {
		await unmount(view);
		target.remove();
	}
});
