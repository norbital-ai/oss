<!--
@component
A PDF in the browser's own frame, with Download and Open in new tab. `source` renders the document it shows: an Effect
that answers the PDF's bytes, run when the preview mounts. Another Effect (a `$derived` whose inputs changed) starts
over, ending the render before it; the preview shows the wait and the failure, and Download saves the bytes.
@example
const pdf = $derived(ctx.preview_pdf({ markdown }, { page: 'A4' }));
<PdfPreview source={pdf} title={t('report.title')} filename="report.pdf" height="70vh" />
-->
<script lang="ts">
	import type { Effect } from 'effect';
	import { observe_once } from '../effect/index.js';
	import { Button, Icon, Spinner } from '../primitives/index.js';
	import EmptyState from '../primitives/empty-state/EmptyState.svelte';
	import { cn, ui_text } from '../primitives/utils.js';
	import { download_blob } from '../utilities/download.js';

	let {
		source,
		bytes: given = null,
		url = null,
		title,
		filename = 'document.pdf',
		loading = false,
		error = null,
		height = '32rem',
		class: className
	}: {
		/** Renders the PDF: its bytes, or a failure whose message shows. `null` while what it renders is still loading. */
		source?: Effect.Effect<Uint8Array, Error> | null;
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
		/** Additional CSS classes applied to the preview container. */
		class?: string;
	} = $props();

	const t = ui_text();
	const resolvedTitle = $derived(title ?? t('pdfPreview'));
	const rendered = observe_once(() => source ?? null);
	const bytes = $derived(source === undefined ? given : (rendered.current ?? null));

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
			: rendered.result._tag === 'Failure'
				? { kind: 'error', message: rendered.error?.message ?? '' }
				: loading || source === null || (source !== undefined && rendered.loading)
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
	class={cn(
		'flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md border border-border bg-card',
		className
	)}
	style:height={height}
	data-pdf-preview
>
	<div
		class="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5"
		data-pdf-toolbar
	>
		<div class="flex min-w-0 items-center gap-2">
			<Icon name="lucide:file-text" class="size-4 shrink-0 text-muted-foreground" />
			<span class="truncate text-xs font-medium text-foreground">{resolvedTitle}</span>
		</div>
		<div class="flex shrink-0 items-center gap-1">
			<Button
				variant="ghost"
				disabled={viewState.kind !== 'ready'}
				onclick={handleDownload}
				aria-label={t('downloadPdf')}
				data-pdf-download
			>
				<Icon name="lucide:download" class="size-3.5" />
				<span>{t('download')}</span>
			</Button>
			{#if viewState.kind === 'ready'}
				<Button
					variant="ghost"
					href={viewState.src}
					target="_blank"
					rel="noopener noreferrer"
					aria-label={t('openPdfNewTab')}
					data-pdf-open
				>
					<Icon name="lucide:external-link" class="size-3.5" />
					<span>{t('open')}</span>
				</Button>
			{:else}
				<Button variant="ghost" disabled aria-label={t('openPdfNewTab')} data-pdf-open>
					<Icon name="lucide:external-link" class="size-3.5" />
					<span>{t('open')}</span>
				</Button>
			{/if}
		</div>
	</div>

	<div class="relative flex min-h-0 min-w-0 flex-1 flex-col bg-muted/30">
		{#if viewState.kind === 'error'}
			<EmptyState
				title={t('pdfPreviewError')}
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
				<p class="text-meta">{t('loadingPdf')}</p>
			</div>
		{:else if viewState.kind === 'ready'}
			<!-- Document previews stay on paper white in both themes: they are content, not chrome. -->
			<iframe
				title={resolvedTitle}
				src={viewState.src}
				class="block min-h-0 w-full flex-1 border-0 bg-white"
				data-pdf-frame
			></iframe>
		{:else}
			<EmptyState
				title={t('noPdfAvailable')}
				hint={t('noPdfAvailableHint')}
				icon="file"
				size="fill"
			/>
		{/if}
	</div>
</div>
