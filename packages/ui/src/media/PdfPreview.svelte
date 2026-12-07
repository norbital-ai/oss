<!--
@component
Lightweight zero-dependency PDF preview using the browser's native PDF frame, with a hairline-bordered
toolbar (Download and Open in new tab) and automatic `URL.createObjectURL` cleanup on teardown.
-->
<script lang="ts">
	import { Button, Icon, Spinner } from '../primitives/index.js';
	import EmptyState from '../primitives/empty-state/EmptyState.svelte';
	import { download_blob } from '../utilities/download.js';

	let {
		bytes = null,
		url = null,
		title = 'PDF preview',
		filename = 'document.pdf',
		loading = false,
		error = null,
		height = '32rem'
	}: {
		/** Raw PDF document bytes; converted to an object URL that revokes automatically on change or teardown. */
		bytes?: Uint8Array | null;
		/** Direct PDF URL used when `bytes` is not provided. */
		url?: string | null;
		/** Accessible iframe title and toolbar heading. Default `'PDF preview'`. */
		title?: string;
		/** Filename suggested when downloading the PDF. Default `'document.pdf'`. */
		filename?: string;
		/** Shows a loading state while the PDF is being fetched or rendered. */
		loading?: boolean;
		/** Error message displayed in an alert state when the PDF could not be loaded. */
		error?: string | null;
		/** CSS height of the preview surface (e.g. `'32rem'`, `'100%'`). Default `'32rem'`. */
		height?: string;
	} = $props();

	let objectUrl = $state<string | null>(null);
	$effect(() => {
		if (bytes === null || bytes === undefined || bytes.byteLength === 0) {
			objectUrl = null;
			return;
		}
		const part =
			bytes.buffer instanceof ArrayBuffer
				? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
				: new Uint8Array(bytes);
		const next = URL.createObjectURL(new Blob([part], { type: 'application/pdf' }));
		objectUrl = next;
		return () => {
			URL.revokeObjectURL(next);
		};
	});

	const activeUrl = $derived(objectUrl ?? (url !== null && url !== '' ? url : null));

	type PdfViewState =
		| { readonly kind: 'error'; readonly message: string }
		| { readonly kind: 'loading' }
		| { readonly kind: 'ready'; readonly src: string }
		| { readonly kind: 'empty' };

	const viewState = $derived<PdfViewState>(
		error !== null && error !== ''
			? { kind: 'error', message: error }
			: loading
				? { kind: 'loading' }
				: activeUrl !== null
					? { kind: 'ready', src: activeUrl }
					: { kind: 'empty' }
	);

	function handleDownload(): void {
		if (bytes !== null && bytes !== undefined && bytes.byteLength > 0) {
			download_blob(bytes, { name: filename, mime: 'application/pdf' });
			return;
		}
		if (activeUrl === null) return;
		const link = Object.assign(document.createElement('a'), {
			href: activeUrl,
			download: filename
		});
		document.body.append(link);
		try {
			link.click();
		} finally {
			link.remove();
		}
	}
</script>

<div
	class="flex min-w-0 flex-col overflow-hidden rounded-md border border-border bg-card"
	data-pdf-preview
>
	<div
		class="flex min-h-10 items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5"
		data-pdf-toolbar
	>
		<div class="flex min-w-0 items-center gap-2">
			<Icon name="lucide:file-text" class="size-4 shrink-0 text-muted-foreground" />
			<span class="truncate text-xs font-medium text-foreground">{title}</span>
		</div>
		<div class="flex shrink-0 items-center gap-1">
			<Button
				variant="ghost"
				disabled={viewState.kind !== 'ready'}
				onclick={handleDownload}
				aria-label="Download PDF"
				data-pdf-download
			>
				<Icon name="lucide:download" class="size-3.5" />
				<span>Download</span>
			</Button>
			{#if viewState.kind === 'ready'}
				<Button
					variant="ghost"
					href={viewState.src}
					target="_blank"
					rel="noopener noreferrer"
					aria-label="Open PDF in new tab"
					data-pdf-open
				>
					<Icon name="lucide:external-link" class="size-3.5" />
					<span>Open</span>
				</Button>
			{:else}
				<Button variant="ghost" disabled aria-label="Open PDF in new tab" data-pdf-open>
					<Icon name="lucide:external-link" class="size-3.5" />
					<span>Open</span>
				</Button>
			{/if}
		</div>
	</div>

	<div class="relative min-w-0 flex-1 bg-muted/30" style:height={height}>
		{#if viewState.kind === 'error'}
			<EmptyState
				title="Unable to preview PDF"
				hint={viewState.message}
				icon="alert"
				tone="danger"
				size="fill"
				read="error"
			/>
		{:else if viewState.kind === 'loading'}
			<div
				role="status"
				data-pdf-loading
				class="flex h-full w-full flex-col items-center justify-center gap-2 p-4 text-center"
			>
				<Spinner class="size-5" />
				<p class="text-meta">Loading PDF…</p>
			</div>
		{:else if viewState.kind === 'ready'}
			<!-- Document previews stay on paper white in both themes: they are content, not chrome. -->
			<iframe
				{title}
				src={viewState.src}
				class="block h-full w-full border-0 bg-white"
				data-pdf-frame
			></iframe>
		{:else}
			<EmptyState
				title="No PDF available"
				hint="Provide PDF bytes or a document URL to preview."
				icon="file"
				size="fill"
			/>
		{/if}
	</div>
</div>
