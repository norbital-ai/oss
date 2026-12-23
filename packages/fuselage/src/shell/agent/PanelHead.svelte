<!--
	The panel's header: the mark, the name, the conversations as plain text, then the side panels and a new conversation.
	In the shell's sheet (`in_sheet`) it is the sheet's own header, whose leading slot is a phone's touch target.
-->
<script lang="ts">
	import { AccretionDisc, NorbiusStrip } from '@norbital-ai/ui/brand';
	import { Inline } from '@norbital-ai/ui/layout';
	import type { Chat } from './chat.svelte.ts';
	import ConversationPicker from './ConversationPicker.svelte';
	import IconButton from './IconButton.svelte';
	import type { SidePanel } from './side-panel.svelte.ts';
	import { background, ORB_LABEL } from './view.ts';

	let { chat, side, in_sheet }: { chat: Chat; side: SidePanel; in_sheet: boolean } = $props();
	const { t } = $derived(chat.props);
	const orb = $derived(chat.orb);
	const mark = $derived(t(ORB_LABEL[orb]));
	const running = $derived(background(chat.rows).length);
	const { studio } = $derived(side);
</script>

<Inline gap="sm" class="w-full min-w-0" data-agent-head>
	<!-- while a turn runs the mark is the accretion disc -->
	<span
		class="grid size-5 shrink-0 place-items-center text-foreground {in_sheet
			? 'max-md:size-11'
			: ''}"
	>
		{#if orb === 'working'}<AccretionDisc size={20} label={mark} class="text-muted-foreground" />
		{:else}<span class="shrink-0" title={mark} data-orb={orb}>
				<NorbiusStrip state={orb === 'failed' ? 'error' : orb} size={18} label={mark} />
			</span>{/if}
	</span>
	<span class="shrink-0 text-sm font-semibold max-md:hidden">{t('Norbius')}</span>
	<span class="h-3.5 w-px shrink-0 bg-border max-md:hidden" aria-hidden="true"></span>
	<div class="flex min-w-0 flex-1 items-center">
		<ConversationPicker {chat} narrow={side.narrow} />
	</div>
	{#if studio.available}<IconButton
			bind:ref={side.preview_toggle}
			class="relative shrink-0"
			label={t(studio.preview === null ? 'Tests' : studio.news ? 'New preview' : 'Preview')}
			icon={studio.preview === null ? 'lucide:flask-conical' : 'lucide:eye'}
			icon_class="size-4"
			aria-pressed={studio.showing}
			onclick={() => (studio.showing ? side.close() : side.open_preview())}
			data-open-preview
		>
			{#if studio.news}<span
					class="absolute top-1 right-1 size-1.5 rounded-full bg-primary"
					data-preview-unseen
				></span>{/if}
		</IconButton>{/if}
	<IconButton
		bind:ref={side.session_toggle}
		class="relative shrink-0"
		label={t('Session')}
		icon="lucide:sliders-horizontal"
		icon_class="size-4"
		aria-pressed={side.session !== null}
		onclick={() => (side.session === null ? side.open_session() : side.close())}
		data-rail-toggle
	>
		{#if running > 0}
			<span
				class="pointer-events-none absolute -top-0.5 -right-0.5 grid min-w-4 place-items-center rounded-full bg-brand-muted px-1 font-mono text-[10px] leading-4 font-medium text-brand-text tabular-nums"
				data-rail-count
			>
				{running}
			</span>
		{/if}
	</IconButton>
	<IconButton
		class="shrink-0"
		label={t('New conversation')}
		icon="lucide:plus"
		icon_class="size-4"
		onclick={chat.fresh}
	/>
</Inline>
