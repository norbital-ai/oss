<!--
@component
A scannable code. `value` is the payload the provider published; the matrix is drawn from it here, so nothing is fetched
and nothing leaves the browser. Colours are fixed rather than themed: a code is read by a camera, not by a person, and a
low-contrast code in dark mode is one that simply does not scan.
-->
<script lang="ts">

	import { ui_text } from '../utils.js';

	let {
		value,
		size = 240,
		alt,
		class: className
	}: {
		/** The payload to encode; `''` draws nothing. */
		value: string;
		/** The rendered pixel size; the code keeps its own quiet zone. */
		size?: number;
		/** The image's alternative text; default `Scannable code`. */
		alt?: string;
		/** Classes on the image. */
		class?: string;
	} = $props();
	const t = ui_text();

	// a rotated code is a new promise, so the previous one never paints over the current payload
	// ponytail: `toDataURL` returns a promise but works synchronously; a synchronous encoder when one is worth it
	// the encoder loads with the first code drawn, never with a page's startup
	const src = $derived(
		value === ''
			? null
			: import('qrcode').then(({ toDataURL }) =>
					toDataURL(value, { margin: 2, width: size, color: { dark: '#000000', light: '#ffffff' } })
				)
	);
</script>

{#if src !== null}
	{#await src}
		<span class="inline-block animate-pulse bg-muted" style="width:{size}px;height:{size}px"></span>
	{:then url}
		<img src={url} alt={alt ?? t('scannableCode')} width={size} height={size} class={className} />
	{:catch error}
		<div
			role="alert"
			class="inline-flex items-center justify-center rounded-md border border-destructive/40 bg-destructive/5 px-3 text-center text-xs text-destructive"
			style="width:{size}px;height:{size}px"
		>
			{error instanceof Error && error.message !== '' ? error.message : t('qrRenderError')}
		</div>
	{/await}
{/if}
