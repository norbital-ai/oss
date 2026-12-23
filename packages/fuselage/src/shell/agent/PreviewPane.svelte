<!-- Studio's preview and tests beside the chat: the page this conversation built or captured last. -->
<script lang="ts">
	import { PreviewFrame } from '@norbital-ai/ui';
	import { captionOf } from './preview.ts';
	import { slide, type SidePanel } from './side-panel.svelte.ts';

	let { side, zone, t }: { side: SidePanel; zone: string | undefined; t: (key: string) => string } =
		$props();
	const preview = $derived(side.studio.preview);
</script>

<aside
	bind:this={side.element}
	transition:slide={{ x: 6, duration: 160 }}
	class="absolute inset-2.5 z-30 flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-deep @min-[88rem]:relative @min-[88rem]:inset-auto @min-[88rem]:my-2.5 @min-[88rem]:mr-2.5 @min-[88rem]:w-[56rem] @min-[88rem]:shrink-0"
	aria-label={t('Preview')}
	data-agent-preview={preview?.url ?? 'tests'}
>
	<!-- the bundle is the frame's version: another bundle (or a rebuild) reloads it, the same one never does -->
	<PreviewFrame
		src={preview?.url ?? null}
		tests={side.studio.view?.tests}
		version={preview?.key}
		title={t('Preview')}
		label={preview?.about?.['message']}
		{t}
		on_close={side.close}
	>
		{#snippet details()}
			{#if preview?.about !== undefined}<p data-preview-caption>
					{captionOf(preview.about, zone, t)}
				</p>{:else}<p>{preview?.url ?? t('No preview yet.')}</p>{/if}
		{/snippet}
	</PreviewFrame>
</aside>
