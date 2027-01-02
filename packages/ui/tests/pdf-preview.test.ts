import './dom.ts';
import assert from 'node:assert/strict';
import { Deferred, Effect, Layer, ManagedRuntime } from 'effect';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, it, vi } from 'vitest';
import { mount_edge } from '../src/effect/index.ts';
import { UI_ZH } from '../src/i18n-zh.ts';
import { UI_TEXT } from '../src/i18n.ts';

const { flushSync, mount, unmount } = await import('svelte');
const { default: PdfPreview } = await import('../src/media/PdfPreview.svelte');

// happy-dom cannot navigate blob URLs. Give every synthetic PDF its own local
// frame while exercising the component's actual object URL and revocation paths.
const frameUrl = (id: number) => `about:blank#pdf-${id}`;

afterEach(() => {
	vi.restoreAllMocks();
});

it('renders PDF bytes in a native iframe, downloads via download_blob, and revokes the object URL on teardown', async () => {
	const created: string[] = [];
	const revoked: string[] = [];
	const clicks: string[] = [];
	let seq = 0;
	vi.spyOn(URL, 'createObjectURL').mockImplementation(
		(blob: Parameters<typeof URL.createObjectURL>[0]) => {
			assert.ok(blob instanceof Blob);
			assert.equal(blob.type, 'application/pdf');
			const href = frameUrl(++seq);
			created.push(href);
			return href;
		}
	);
	vi.spyOn(URL, 'revokeObjectURL').mockImplementation((href: string) => {
		revoked.push(href);
	});
	vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
		this: HTMLAnchorElement
	) {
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
		assert.equal(iframe.src, frameUrl(1));

		const openLink = target.querySelector<HTMLAnchorElement>('[data-pdf-open]');
		assert.ok(openLink);
		assert.equal(openLink.getAttribute('href'), frameUrl(1));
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
	assert.ok(revoked.includes(frameUrl(1)));
	assert.equal(created[0], frameUrl(1));
});

it('renders loading, error, empty, and direct url states cleanly', async () => {
	const cases = [
		{ props: { loading: true }, selector: '[data-pdf-loading]', expectFrame: false },
		{ props: { error: 'Permission denied' }, selector: '[data-read="error"]', expectFrame: false },
		{ props: {}, selector: '[data-read="empty"]', expectFrame: false },
		{
			props: { url: 'about:blank#direct-pdf', title: 'Report' },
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
	// Verify safe same-origin relative path using mobile fallback card (avoids happy-dom iframe network navigation).
	const prevDescriptor = Object.getOwnPropertyDescriptor(navigator, 'pdfViewerEnabled');
	Object.defineProperty(navigator, 'pdfViewerEnabled', { value: false, configurable: true });
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(PdfPreview, {
		target,
		props: { url: '/files/report.pdf', title: 'Safe relative' }
	});
	try {
		flushSync();
		const link = target.querySelector<HTMLAnchorElement>('[data-pdf-fallback-open]');
		assert.ok(link);
		assert.equal(link.getAttribute('href'), '/files/report.pdf');
	} finally {
		await unmount(app);
		target.remove();
		if (prevDescriptor === undefined) Reflect.deleteProperty(navigator, 'pdfViewerEnabled');
		else Object.defineProperty(navigator, 'pdfViewerEnabled', prevDescriptor);
	}
});

it('says why it shows no address but one of its own origin', () => {
	for (const url of [
		'https://evil.example/doc.pdf',
		'//evil.example/doc.pdf',
		'/\\evil.example/doc.pdf',
		// a browser reads past these, so each is the line above it
		'/\t/evil.example/doc.pdf',
		'/\r/evil.example/doc.pdf',
		'/\n/evil.example/doc.pdf',
		'javascript:alert(1)',
		'data:application/pdf,x'
	])
		for (const [messages, reason] of [
			[UI_TEXT, 'Only a document of this workspace can be shown here.'],
			[UI_ZH, '此处只能显示本工作区的文档。']
		] as const) {
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(PdfPreview, {
				target,
				props: { url },
				context: new Map([[Symbol.for('norbital.ui.text'), messages]])
			});
			flushSync();
			assert.equal(target.querySelector('iframe'), null, url);
			assert.ok(target.querySelector('[data-read="error"]')?.textContent?.includes(reason), url);
			void unmount(app);
			target.remove();
		}
});

it('renders its source: a wait, then the pages; a new source drops the render before it, and a failure says why', async () => {
	const saved: Blob[] = [];
	let seq = 0;
	vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
		assert.ok(blob instanceof Blob);
		saved.push(blob);
		return frameUrl(++seq);
	});
	vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
	const closeEdge = mount_edge(ManagedRuntime.make(Layer.empty));
	const props = new SvelteMap<'source', Effect.Effect<Uint8Array, Error> | null>([
		['source', null]
	]);
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(PdfPreview, {
		target,
		props: {
			get source() {
				return props.get('source');
			}
		}
	});
	const settle = async () => {
		for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
		flushSync();
	};
	const has = (selector: string) => target.querySelector(selector) !== null;
	try {
		// what it renders from is still loading
		await settle();
		assert.ok(has('[data-pdf-loading]'));

		const slow = Deferred.makeUnsafe<Uint8Array>();
		let dropped = false;
		props.set(
			'source',
			Deferred.await(slow).pipe(Effect.onInterrupt(() => Effect.sync(() => void (dropped = true))))
		);
		await settle();
		assert.ok(has('[data-pdf-loading]'));

		props.set('source', Effect.succeed(new Uint8Array([2])));
		await settle();
		assert.equal(dropped, true);
		Deferred.doneUnsafe(slow, Effect.succeed(new Uint8Array([1, 1])));
		await settle();
		assert.equal(target.querySelector<HTMLIFrameElement>('[data-pdf-frame]')?.src, frameUrl(1));
		assert.deepEqual(
			saved.map((blob) => blob.size),
			[1]
		);
		assert.equal(target.querySelector<HTMLButtonElement>('[data-pdf-download]')?.disabled, false);

		props.set('source', Effect.fail(new Error('No layout is published')));
		await settle();
		assert.ok(
			target.querySelector('[data-read="error"]')?.textContent?.includes('No layout is published')
		);
		assert.equal(target.querySelector<HTMLButtonElement>('[data-pdf-download]')?.disabled, true);
	} finally {
		await unmount(app);
		await closeEdge();
		target.remove();
	}
});
