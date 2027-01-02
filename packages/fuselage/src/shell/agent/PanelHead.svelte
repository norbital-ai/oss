<!--
	The panel's header: the mark, the name, the conversations (or standalone Live Voice view identity),
	then the top-level Live Voice view toggle, side panels, and a new conversation.
	In the shell's sheet (`in_sheet`) it is the sheet's own header, whose leading slot is a phone's touch target.
-->
<script lang="ts">
	import { Button, Icon, Popover } from '@norbital-ai/ui';
	import { AccretionDisc, NorbiusStrip } from '@norbital-ai/ui/brand';
	import { Inline } from '@norbital-ai/ui/layout';
	import type { Chat } from './chat.svelte.ts';
	import ConversationPicker from './ConversationPicker.svelte';
	import IconButton from './IconButton.svelte';
	import type { SidePanel } from './side-panel.svelte.ts';
	import { background, ORB_LABEL } from './view.ts';
	import type { VoiceSession } from './voice.svelte.ts';

	let {
		chat,
		side,
		voice,
		in_sheet: _in_sheet
	}: { chat: Chat; side: SidePanel; voice: VoiceSession; in_sheet: boolean } = $props();
	const { t } = $derived(chat.props);
	const orb = $derived(chat.orb);
	const mark = $derived(t(ORB_LABEL[orb]));
	const running = $derived(background(chat.rows).length);
	const { studio } = $derived(side);
	const voice_phase = $derived(voice.phase);
	const in_voice = $derived(voice.in_voice_view);
	let moreOpen = $state(false);
	/** On narrow sheets, fold secondary Live Voice + Preview triggers into one overflow menu so the picker stays >= 130px wide. */
	const foldSecondary = $derived(
		side.narrow && studio.available && voice.supported && !voice.active && !in_voice
	);
</script>

<Inline gap="sm" class="@container w-full min-w-0 max-sm:gap-1" data-agent-head>
	<!-- while a turn runs the mark is the accretion disc -->
	<span class="grid size-5 shrink-0 place-items-center text-foreground">
		{#if orb === 'working' || (voice_phase.kind === 'live' && voice_phase.worker === 'working')}<AccretionDisc
				size={20}
				label={mark}
				class="text-muted-foreground"
			/>
		{:else}<span class="shrink-0" title={mark} data-orb={orb}>
				<NorbiusStrip state={orb === 'failed' ? 'error' : orb} size={18} label={mark} />
			</span>{/if}
	</span>
	<span class="shrink-0 text-sm font-semibold max-md:hidden">{t('Norbius')}</span>
	<span class="h-3.5 w-px shrink-0 bg-border max-md:hidden" aria-hidden="true"></span>
	<div class="flex min-w-0 flex-1 items-center">
		{#if in_voice}
			<span
				class="inline-flex items-center gap-1.5 truncate text-xs font-medium text-muted-foreground"
			>
				<Icon name="lucide:audio-lines" class="size-3.5 shrink-0 text-brand-text" />
				<span class="truncate">{t('Live voice')}</span>
			</span>
		{:else}
			<ConversationPicker {chat} narrow={side.narrow} />
		{/if}
	</div>

	{#if foldSecondary}
		<Popover.Root bind:open={moreOpen}>
			<Popover.Trigger>
				{#snippet child({ props })}
					<IconButton
						{...props}
						bind:ref={side.preview_toggle}
						class="relative shrink-0"
						label={t('More actions')}
						icon="lucide:ellipsis"
						icon_class="size-4"
						data-agent-more
					>
						{#if studio.news}<span
								class="absolute top-1 right-1 size-1.5 rounded-full bg-primary"
								data-preview-unseen
							></span>{/if}
					</IconButton>
				{/snippet}
			</Popover.Trigger>
			<Popover.Content align="end" class="flex w-48 flex-col gap-0.5 p-1">
				<Button
					variant="ghost"
					class="h-9 w-full justify-start gap-2 px-2 text-xs font-normal"
					disabled={chat.props.unconfigured === true}
					data-live-voice-toggle
					onclick={() => {
						moreOpen = false;
						void voice.start();
					}}
				>
					<Icon name="lucide:audio-lines" class="size-3.5 shrink-0" />
					<span class="truncate">{t('Live voice')}</span>
				</Button>
				<Button
					variant="ghost"
					class="relative h-9 w-full justify-start gap-2 px-2 text-xs font-normal"
					aria-pressed={studio.showing}
					data-open-preview
					onclick={() => {
						moreOpen = false;
						if (studio.showing) side.close();
						else side.open_preview();
					}}
				>
					<Icon
						name={studio.preview === null ? 'lucide:flask-conical' : 'lucide:eye'}
						class="size-3.5 shrink-0"
					/>
					<span class="truncate"
						>{t(studio.preview === null ? 'Tests' : studio.news ? 'New preview' : 'Preview')}</span
					>
					{#if studio.news}<span class="ml-auto size-1.5 rounded-full bg-primary"></span>{/if}
				</Button>
			</Popover.Content>
		</Popover.Root>
	{:else}
		{#if voice.supported}
			{#if voice.active && !in_voice}
				<!-- Active live voice running across sessions while viewing chat/ConfirmCards: one click returns to Voice view -->
				<div
					class="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-brand/35 bg-brand-muted/60 p-0.5"
				>
					<button
						type="button"
						class="hit-expand inline-flex h-6 items-center gap-1.5 rounded-full px-1.5 text-xs font-medium text-brand-text transition-colors hover:bg-brand-muted @sm:px-2"
						aria-label={t('Live voice')}
						title={t('Live voice')}
						onclick={() => voice.set_view('voice')}
						data-live-voice-return
					>
						<span
							class="size-1.5 rounded-full {voice_phase.kind === 'live' && voice_phase.standby
								? 'bg-muted-foreground'
								: 'animate-pulse bg-emerald-500'}"
						></span>
						<Icon name="lucide:audio-lines" class="size-3.5 shrink-0 @sm:hidden" />
						<span class="hidden @sm:inline">{t('Live voice')}</span>
					</button>
					{#if voice_phase.kind === 'live'}
						<button
							type="button"
							class="hit-expand hidden size-6 place-items-center rounded-full text-brand-text/80 transition-colors hover:bg-brand-muted hover:text-brand-text @sm:grid"
							aria-label={voice_phase.muted || voice_phase.standby
								? t('Unmute microphone')
								: t('Mute microphone')}
							onclick={() => voice.toggle_mute()}
							data-live-voice-mute
						>
							<Icon
								name={voice_phase.muted || voice_phase.standby ? 'lucide:mic-off' : 'lucide:mic'}
								class="size-3.5"
							/>
						</button>
					{/if}
					<button
						type="button"
						class="hit-expand grid size-6 place-items-center rounded-full text-destructive/80 transition-colors hover:bg-destructive/15 hover:text-destructive"
						aria-label={t('End live voice')}
						onclick={() => void voice.stop()}
						data-live-voice-stop
					>
						<Icon name="lucide:x" class="size-3.5" />
					</button>
				</div>
			{:else}
				<IconButton
					class="shrink-0 {in_voice ? 'bg-brand-muted text-brand-text' : ''}"
					label={in_voice ? t('Chat') : t('Live voice')}
					icon={in_voice ? 'lucide:message-square-text' : 'lucide:audio-lines'}
					icon_class="size-4"
					aria-pressed={in_voice}
					disabled={!in_voice && chat.props.unconfigured === true}
					onclick={() =>
						in_voice
							? voice.set_view('chat')
							: voice.active
								? voice.set_view('voice')
								: void voice.start()}
					data-live-voice-toggle
				/>
			{/if}
		{/if}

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
	{/if}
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
	{#if !in_voice}
		<IconButton
			class="shrink-0"
			label={t('New conversation')}
			icon="lucide:plus"
			icon_class="size-4"
			onclick={chat.fresh}
		/>
	{/if}
</Inline>
