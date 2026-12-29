<!--
	Floating Action Button / compact live dock rendered in the workspace shell whenever a Live Voice session
	is running or paused in standby while the Norbius side sheet is closed. Keeps listening, waking on
	"Hey Norbius", and reporting background task completions until the user hangs up.
-->
<script lang="ts">
	import { Icon } from '@norbital-ai/ui';
	import { AccretionDisc } from '@norbital-ai/ui/brand';
	import type { VoiceSession } from './voice.svelte.ts';

	let {
		voice,
		visible,
		t
	}: {
		voice: VoiceSession;
		visible: boolean;
		t: (key: string) => string;
	} = $props();

	const phase = $derived(voice.phase);
	const show = $derived(visible && phase.kind !== 'idle');

	const level = $derived.by(() => {
		if (phase.kind !== 'live' || !phase.ready || phase.standby) return 0;
		if (phase.turn === 'speaking') return phase.out_level;
		if (phase.muted) return 0;
		return phase.level;
	});

	const label = $derived.by(() => {
		if (phase.kind === 'connecting') return t('Connecting…');
		if (phase.kind === 'error') return t('Live voice error');
		if (phase.kind !== 'live') return '';
		if (!phase.ready) return t('Starting session…');
		if (phase.standby) return t('Paused');
		if (phase.turn === 'speaking') return t('Speaking…');
		if (phase.turn === 'user_speaking' || phase.holding_to_talk) return t('Hearing you…');
		if (phase.muted) return t('Microphone muted');
		if (phase.worker === 'working') return t('Norbius working…');
		return t('Listening');
	});

	const sublabel = $derived.by(() => {
		if (phase.kind !== 'live' || !phase.ready) return '';
		if (phase.standby) return '“Hey Norbius”';
		if (phase.worker === 'working') return phase.worker_detail;
		return '';
	});

	const barTone = $derived.by(() => {
		if (phase.kind !== 'live') return 'bg-muted-foreground';
		if (phase.turn === 'speaking') return 'bg-brand';
		if (phase.turn === 'user_speaking' || phase.holding_to_talk) return 'bg-emerald-500';
		if (phase.muted || phase.standby) return 'bg-muted-foreground/50';
		return 'bg-foreground/80';
	});
</script>

{#if show}
	<div
		class="fixed right-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-40 flex max-w-[calc(100vw-2rem)] flex-col items-end gap-2"
		data-live-voice-fab
	>
		{#if phase.kind === 'live' && phase.attention !== null}
			{@const attention = phase.attention}
			<button
				type="button"
				onclick={() => voice.focus_session(attention.session_id)}
				class="flex max-w-xs items-center gap-2 rounded-full border border-warning/50 bg-card/95 px-3 py-1.5 text-left text-xs shadow-md backdrop-blur-md transition-colors hover:bg-accent"
				data-live-voice-fab-attention
			>
				<Icon name="lucide:shield-alert" class="size-3.5 shrink-0 text-warning" />
				<span class="truncate font-medium text-foreground">
					{attention.kind === 'confirm' ? t('Approval needed') : t('Norbius asked a question')}
				</span>
				<span class="shrink-0 font-medium text-brand-text">{t('Review in chat')}</span>
			</button>
		{/if}

		<div
			class="flex items-center gap-1 rounded-full border border-border/80 bg-card/95 p-1.5 pl-3 shadow-lg backdrop-blur-md"
		>
			<button
				type="button"
				onclick={() => voice.open_stage()}
				class="flex min-w-0 items-center gap-2.5 rounded-full pr-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
				aria-label={t('Open live voice')}
				data-live-voice-fab-open
			>
				{#if phase.kind === 'error'}
					<span class="size-2.5 shrink-0 rounded-full bg-destructive"></span>
				{:else if phase.kind === 'connecting' || (phase.kind === 'live' && (!phase.ready || (phase.worker === 'working' && !phase.standby)))}
					<AccretionDisc size={18} {label} class="shrink-0 text-brand-text" />
				{:else if phase.kind === 'live' && phase.standby}
					<span class="relative grid size-4 shrink-0 place-items-center">
						<span class="absolute size-3 animate-ping rounded-full bg-brand/35"></span>
						<span class="size-2 rounded-full bg-brand"></span>
					</span>
				{:else}
					<span
						class="flex h-4 w-4 shrink-0 items-center justify-center gap-0.5"
						aria-hidden="true"
					>
						<span
							class="w-0.5 rounded-full transition-[height] duration-75 {barTone}"
							style:height="{Math.round(5 + level * 9)}px"
						></span>
						<span
							class="w-0.5 rounded-full transition-[height] duration-75 {barTone}"
							style:height="{Math.round(8 + level * 8)}px"
						></span>
						<span
							class="w-0.5 rounded-full transition-[height] duration-75 {barTone}"
							style:height="{Math.round(4 + level * 10)}px"
						></span>
					</span>
				{/if}

				<span class="min-w-0 max-w-44">
					<span class="block truncate text-xs font-semibold text-foreground">{label}</span>
					{#if sublabel !== ''}
						<span class="block truncate text-[10px] leading-tight text-muted-foreground">
							{sublabel}
						</span>
					{/if}
				</span>
			</button>

			{#if phase.kind === 'live'}
				{#if phase.standby}
					<button
						type="button"
						onclick={() => voice.resume_from_standby()}
						class="grid size-8 shrink-0 place-items-center rounded-full bg-brand text-brand-foreground transition-opacity hover:opacity-90"
						aria-label={t('Resume listening')}
						title={t('Resume listening')}
						data-live-voice-fab-resume
					>
						<Icon name="lucide:play" class="size-3.5 fill-current" />
					</button>
				{:else}
					<button
						type="button"
						onclick={() => voice.toggle_mute()}
						class="grid size-8 shrink-0 place-items-center rounded-full transition-colors {phase.muted
							? 'bg-destructive/15 text-destructive hover:bg-destructive/25'
							: 'text-muted-foreground hover:bg-accent hover:text-foreground'}"
						aria-label={phase.muted ? t('Unmute microphone') : t('Mute microphone')}
						title={phase.muted ? t('Unmute microphone') : t('Mute microphone')}
						data-live-voice-fab-mute
					>
						<Icon name={phase.muted ? 'lucide:mic-off' : 'lucide:mic'} class="size-3.5" />
					</button>

					{#if phase.turn === 'speaking'}
						<button
							type="button"
							onclick={() => voice.interrupt()}
							class="grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							aria-label={t('Interrupt response')}
							title={t('Interrupt response')}
							data-live-voice-fab-interrupt
						>
							<Icon name="lucide:hand" class="size-3.5" />
						</button>
					{:else}
						<button
							type="button"
							onclick={() => voice.enter_standby()}
							class="grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							aria-label={t('Pause listening')}
							title={t('Pause listening')}
							data-live-voice-fab-pause
						>
							<Icon name="lucide:pause" class="size-3.5" />
						</button>
					{/if}
				{/if}
			{:else if phase.kind === 'error'}
				<button
					type="button"
					onclick={() => void voice.start()}
					class="grid size-8 shrink-0 place-items-center rounded-full bg-brand text-brand-foreground transition-opacity hover:opacity-90"
					aria-label={t('Retry')}
					title={t('Retry')}
					data-live-voice-fab-retry
				>
					<Icon name="lucide:rotate-cw" class="size-3.5" />
				</button>
			{/if}

			<button
				type="button"
				onclick={() => void voice.stop()}
				class="grid size-8 shrink-0 place-items-center rounded-full bg-destructive text-destructive-foreground transition-opacity hover:opacity-90"
				aria-label={t('End live voice')}
				title={t('End live voice')}
				data-live-voice-fab-stop
			>
				<Icon name="lucide:x" class="size-3.5" />
			</button>
		</div>
	</div>
{/if}
