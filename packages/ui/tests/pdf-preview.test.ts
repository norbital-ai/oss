import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';

const { flushSync, mount, unmount } = await import('svelte');
const { default: PdfPreview } = await import('../src/media/PdfPreview.svelte');

afterEach(() => {
	vi.restoreAllMocks();
});

it('renders PDF bytes in a native iframe, downloads via download_blob, and revokes the object URL on teardown', async () => {
	const created: string[] = [];
	const revoked: string[] = [];
	const clicks: string[] = [];
	let seq = 0;
	vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Parameters<typeof URL.createObjectURL>[0]) => {
		assert.ok(blob instanceof Blob);
		assert.equal(blob.type, 'application/pdf');
		const href = `blob:pdf-${++seq}`;
		created.push(href);
		return href;
	});
	vi.spyOn(URL, 'revokeObjectURL').mockImplementation((href: string) => {
		revoked.push(href);
	});
	vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
		clicks.push(this.download);
	});

	const target = document.body.appendChild(document.createElement('div'));
	const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
	const app = mount(PdfPreview, {
		target,
		props: { bytes, title: 'Invoice #100', filename: 'invoice-100.pdf' }
	});
	try {
		flushSync();
		const iframe = target.querySelector<HTMLIFrameElement>('iframe[data-pdf-frame]');
		assert.ok(iframe);
		assert.equal(iframe.title, 'Invoice #100');
		assert.equal(iframe.src, 'blob:pdf-1');

		const openLink = target.querySelector<HTMLAnchorElement>('[data-pdf-open]');
		assert.ok(openLink);
		assert.equal(openLink.getAttribute('href'), 'blob:pdf-1');
		assert.equal(openLink.getAttribute('target'), '_blank');

		const downloadBtn = target.querySelector<HTMLButtonElement>('[data-pdf-download]');
		assert.ok(downloadBtn);
		assert.equal(downloadBtn.disabled, false);
		downloadBtn.click();
		assert.deepEqual(clicks, ['invoice-100.pdf']);
	} finally {
		await unmount(app);
		target.remove();
	}
	assert.ok(revoked.includes('blob:pdf-1'));
	assert.equal(created[0], 'blob:pdf-1');
});

it('renders loading, error, empty, and direct url states cleanly', async () => {
	const cases = [
		{ props: { loading: true }, selector: '[data-pdf-loading]', expectFrame: false },
		{ props: { error: 'Permission denied' }, selector: '[data-read="error"]', expectFrame: false },
		{ props: {}, selector: '[data-read="empty"]', expectFrame: false },
		{
			props: { url: 'https://workspace.test/__fuselage/files/f1', title: 'Report' },
			selector: 'iframe[data-pdf-frame]',
			expectFrame: true
		}
	];
	for (const c of cases) {
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(PdfPreview, { target, props: c.props });
		try {
			flushSync();
			assert.ok(target.querySelector(c.selector), `Expected ${c.selector}`);
			assert.equal(target.querySelector('iframe[data-pdf-frame]') !== null, c.expectFrame);
		} finally {
			await unmount(app);
			target.remove();
		}
	}
});
