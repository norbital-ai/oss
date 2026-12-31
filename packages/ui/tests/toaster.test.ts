// The toaster: a description keeps its line breaks (an importer's problem list) and scrolls inside its toast.
import './dom.ts';
import assert from 'node:assert/strict';
import { it, vi } from 'vitest';
import { element } from './elements.ts';

const { flushSync, mount, unmount } = await import('svelte');
const { default: Toaster } = await import('../src/toast/toaster.svelte');
const { toast, toasts } = await import('../src/toast/toast.svelte.ts');

it('a multi-line description renders as separate lines inside its own scroll', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(Toaster, { target });
	try {
		toast.error('Nothing was imported', {
			description: 'Row 2: name is required\nRow 5: amount is not a number'
		});
		flushSync();
		const description = element<HTMLElement>(target, '[data-toast-description]');
		for (const kept of ['max-h-48', 'overflow-y-auto'])
			assert.ok(description.classList.contains(kept), kept);
		await vi.waitFor(() => assert.equal(description.getAttribute('aria-busy'), null));
		assert.ok(description.querySelector('br') !== null, 'keeps explicit line breaks');
		assert.ok((description.textContent ?? '').includes('Row 2: name is required'));
		assert.ok((description.textContent ?? '').includes('Row 5: amount is not a number'));
	} finally {
		toasts.splice(0);
		await unmount(app);
		target.remove();
	}
});

it('renders Markdown headings, tables, badges, links, and escapes raw HTML in toast descriptions', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(Toaster, { target });
	try {
		toast.info('Orders affected: 2', {
			description: [
				'Stock changed.',
				'',
				'### Can no longer be fulfilled',
				'| Order | Tags | Detail |',
				'| --- | --- | --- |',
				'| **TR-1** | `SO` `Sales` | [View](https://example.test/orders/1) <script>alert(1)</script> |'
			].join('\n')
		});
		flushSync();
		const description = element<HTMLElement>(target, '[data-toast-description]');
		await vi.waitFor(() => assert.equal(description.getAttribute('aria-busy'), null));
		assert.equal(
			description.querySelector('h3')?.textContent?.trim(),
			'Can no longer be fulfilled'
		);
		assert.ok(description.querySelector('table') !== null, 'renders GFM table');
		assert.equal(description.querySelector('strong')?.textContent, 'TR-1');
		assert.deepEqual(
			[...description.querySelectorAll('code')].map((el) => el.textContent),
			['SO', 'Sales']
		);
		assert.equal(
			description.querySelector('a')?.getAttribute('href'),
			'https://example.test/orders/1'
		);
		assert.equal(description.querySelector('script'), null);
		assert.ok((description.textContent ?? '').includes('<script>alert(1)</script>'));
	} finally {
		toasts.splice(0);
		await unmount(app);
		target.remove();
	}
});

it('pauses auto-dismiss while the tab is hidden and resumes when visible again', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
	let state: DocumentVisibilityState = 'visible';
	const spy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);
	try {
		toast('Saved', { duration: 1000 });
		vi.advanceTimersByTime(400);
		assert.equal(toasts.length, 1);

		state = 'hidden';
		document.dispatchEvent(new Event('visibilitychange'));
		vi.advanceTimersByTime(5000);
		assert.equal(toasts.length, 1);

		state = 'visible';
		document.dispatchEvent(new Event('visibilitychange'));
		vi.advanceTimersByTime(599);
		assert.equal(toasts.length, 1);
		vi.advanceTimersByTime(1);
		assert.equal(toasts.length, 0);
	} finally {
		spy.mockRestore();
		toasts.splice(0);
		vi.useRealTimers();
	}
});
