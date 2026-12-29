<!--
	Focused Live Voice stage rendered inside the Norbius panel as a standalone panel-level view across sessions.
	Uses `NorbiusVoiceWave` (organic multi-strand speech-pattern waveform + Norbius dot-field particles),
	hands-free "Hey Norbius" wake from standby, and floating session/approval controls.
-->
<script lang="ts">
	import { Button, Icon } from '@norbital-ai/ui';
	import { AccretionDisc } from '@norbital-ai/ui/brand';
	import { usd } from '../i18n.ts';
	import NorbiusVoiceWave from './NorbiusVoiceWave.svelte';
	import { VOICE_MODELS } from './voice-format.ts';
	import type { VoiceSession } from './voice.svelte.ts';

	let {
		voice,
		t
	}: {
		voice: VoiceSession;
		t: (key: string) => string;
	} = $props();

	const phase = $derived(voice.phase);
	const showing = $derived(voice.in_voice_view);

	let elapsed_s = $state(0);
	$effect(() => {
		const started = phase.kind === 'live' ? phase.worker_started_at : null;
		if (started === null) {
			elapsed_s = 0;
			return;
		}
		const sync = () => {
			elapsed_s = Math.max(0, Math.floor((Date.now() - started) / 1000));
		};
		sync();
		const timer = setInterval(sync, 1000);
		return () => clearInterval(timer);
	});

	const is_typing_target = (target: EventTarget | null): boolean => {
		if (!(target instanceof HTMLElement)) return false;
		const tag = target.tagName;
		return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
	};

	function handle_keydown(event: KeyboardEvent): void {
		if (!showing || phase.kind !== 'live') return;
		if (event.key === 'Escape') {
			event.preventDefault();
			voice.set_view('chat');
			return;
		}
		if (event.code !== 'Space' || event.repeat || is_typing_target(event.target)) return;
		if (phase.standby) {
			event.preventDefault();
			voice.resume_from_standby();
			return;
		}
		if (phase.turn_mode === 'manual') {
			event.preventDefault();
			voice.hold_talk_start();
		}
	}

	function handle_keyup(event: KeyboardEvent): void {
		if (!showing || phase.kind !== 'live') return;
		if (event.code === 'Space' && phase.turn_mode === 'manual' && phase.holding_to_talk) {
			event.preventDefault();
			void voice.hold_talk_end();
		}
	}

	function handle_blur(): void {
		if (phase.kind === 'live' && phase.holding_to_talk) void voice.hold_talk_end();
	}

	const status_label = $derived.by(() => {
		if (phase.kind === 'connecting') return t('Connecting…');
		if (phase.kind === 'error') return t('Live voice error');
		if (phase.kind !== 'live') return '';
		if (!phase.ready) return t('Starting session…');
		if (phase.standby) return t('Paused');
		if (phase.holding_to_talk) return t('Release to send');
		if (phase.turn === 'speaking') return t('Speaking…');
		if (phase.turn === 'user_speaking') return t('Hearing you…');
		if (phase.turn_mode === 'manual') return t('Hold Space to speak');
		if (phase.muted) return t('Microphone muted');
		return t('Listening');
	});

	const status_hint = $derived.by(() => {
		if (phase.kind !== 'live' || !phase.ready) return '';
		if (phase.standby) {
			return phase.wake_state === 'listening'
				? t('Say “Hey Norbius” or press Space to resume')
				: t('Standby — press Space or tap Resume');
		}
		if (phase.worker === 'working') return t('Keep talking to steer or say stop');
		if (phase.turn_mode === 'manual') return t('Switch to Hold Space for long thinking pauses');
		return t('Hands-free — just speak naturally. Say “pause” anytime and “Hey Norbius” to resume.');
	});
</script>

<svelte:window onkeydown={handle_keydown} onkeyup={handle_keyup} onblur={handle_blur} />

{#if showing}
	<div
		class="absolute inset-0 z-30 flex flex-col justify-between bg-card/98 px-4 pt-3 pb-[max(1.5rem,env(safe-area-inset-bottom))] backdrop-blur-sm"
		data-live-voice-stage={phase.kind}
	>
		<!-- Top controls: model, turn mode (Auto vs Hold Space), live cost, collapse to transcript -->
		<div class="mx-auto flex w-full max-w-2xl flex-wrap items-center gap-2">
			<select
				aria-label={t('Voice model')}
				value={phase.model}
				onchange={(event) => {
					const picked = VOICE_MODELS.find((entry) => entry.id === event.currentTarget.value)?.id;
					if (picked !== undefined) voice.select_model(picked);
				}}
				class="h-8 rounded-full border border-input bg-background/80 px-3 text-xs text-foreground outline-none focus:border-muted-foreground"
				data-live-voice-model
			>
				{#each VOICE_MODELS as option (option.id)}
					<option value={option.id}>{option.label} · {option.note}</option>
				{/each}
			</select>

			<div
				class="inline-flex h-8 items-center rounded-full border border-input bg-background/80 p-0.5 text-xs"
				role="group"
				aria-label={t('Turn detection')}
			>
				<button
					type="button"
					class="h-full rounded-full px-2.5 font-medium transition-colors {phase.turn_mode ===
					'auto'
						? 'bg-foreground text-background'
						: 'text-muted-foreground hover:text-foreground'}"
					title={t('Automatic turn detection (patient)')}
					onclick={() => voice.select_turn_mode('auto')}
					data-voice-turn-mode="auto"
				>
					{t('Auto')}
				</button>
				<button
					type="button"
					class="h-full rounded-full px-2.5 font-medium transition-colors {phase.turn_mode ===
					'manual'
						? 'bg-foreground text-background'
						: 'text-muted-foreground hover:text-foreground'}"
					title={t('Switch to Hold Space for long thinking pauses')}
					onclick={() => voice.select_turn_mode('manual')}
					data-voice-turn-mode="manual"
				>
					{t('Hold Space')}
				</button>
			</div>

			{#if phase.kind === 'live' && phase.cost_usd > 0}
				<span class="font-mono text-[11px] text-muted-foreground tabular-nums">
					{usd(phase.cost_usd, 4)}
				</span>
			{/if}

			<span class="flex-1"></span>

			<Button
				variant="ghost"
				class="h-8 gap-1.5 rounded-full px-3 text-xs text-muted-foreground hover:text-foreground"
				onclick={() => voice.set_view('chat')}
				data-live-voice-to-chat
			>
				<Icon name="lucide:message-square-text" class="size-3.5" />
				{t('Chat')}
			</Button>
		</div>

		<!-- Centered organic Norbius speech-pattern voice string & captions -->
		<div
			class="mx-auto flex min-h-0 w-full max-w-lg flex-1 flex-col items-center justify-center gap-4 py-4 text-center"
		>
			<NorbiusVoiceWave {voice} label={status_label} />

			<div class="flex flex-col items-center gap-2">
				<p class="text-base font-semibold tracking-tight text-foreground" role="status">
					{status_label}
				</p>

				{#if phase.kind === 'live' && phase.standby && phase.wake_state === 'listening'}
					<div
						class="inline-flex items-center gap-2 rounded-full border border-border/70 bg-background/70 px-3 py-1 text-xs text-muted-foreground"
						data-live-voice-wake
					>
						<span class="size-1.5 shrink-0 animate-pulse rounded-full bg-brand"></span>
						<span>{t('Listening for “Hey Norbius”…')}</span>
					</div>
				{/if}

				{#if phase.kind === 'live' && phase.worker === 'working'}
					<div
						class="inline-flex max-w-full items-center gap-2 rounded-full border border-brand/30 bg-brand-muted/50 px-3 py-1 text-xs text-brand-text"
					>
						<AccretionDisc
							size={14}
							label={t('Norbius working…')}
							class="shrink-0 text-brand-text"
						/>
						<span class="truncate">{phase.worker_detail}</span>
						{#if elapsed_s > 0}
							<span class="shrink-0 font-mono text-[11px] opacity-80 tabular-nums"
								>{elapsed_s}s</span
							>
						{/if}
					</div>
				{/if}

				{#if phase.kind === 'error'}
					<p role="alert" class="max-w-md text-xs text-destructive [overflow-wrap:anywhere]">
						{phase.message}
					</p>
				{:else if phase.kind === 'live'}
					{#if phase.user_caption !== '' || phase.agent_caption !== ''}
						<div class="mt-1 flex max-w-md flex-col gap-1 text-sm leading-relaxed">
							{#if phase.user_caption !== ''}
								<p class="line-clamp-2 text-xs text-muted-foreground">
									“{phase.user_caption}”
								</p>
							{/if}
							{#if phase.agent_caption !== ''}
								<p class="line-clamp-3 text-foreground/95">
									{phase.agent_caption}
								</p>
							{/if}
						</div>
					{:else if status_hint !== ''}
						<p class="max-w-sm text-xs text-muted-foreground">
							{status_hint}
						</p>
					{/if}
				{/if}
			</div>
		</div>

		<!-- Floating approval / question callout so ConfirmCards are never hidden behind voice mode -->
		{#if phase.kind === 'live' && phase.attention !== null}
			{@const attention = phase.attention}
			<div
				class="mx-auto mb-4 flex w-full max-w-md items-center gap-3 rounded-2xl border border-warning/50 bg-warning/10 px-3.5 py-2.5 text-left"
			>
				<Icon name="lucide:shield-alert" class="size-4 shrink-0 text-warning" />
				<div class="min-w-0 flex-1">
					<p class="text-xs font-semibold text-foreground">
						{attention.kind === 'confirm' ? t('Approval needed') : t('Norbius asked a question')}
					</p>
					<p class="truncate text-xs text-muted-foreground">{attention.summary}</p>
				</div>
				<Button
					variant="brand"
					class="h-8 shrink-0 rounded-full px-3 text-xs"
					onclick={() => voice.focus_session(attention.session_id)}
					data-live-voice-review
				>
					{t('Review in chat')}
				</Button>
			</div>
		{/if}

		<!-- Bottom ChatGPT-style circular controls -->
		<div class="mx-auto flex w-full max-w-md items-center justify-center gap-4">
			{#if phase.kind === 'live'}
				{#if phase.turn_mode === 'manual'}
					<button
						type="button"
						class="grid size-13 shrink-0 place-items-center rounded-full border border-input bg-popover text-foreground transition-colors hover:bg-accent disabled:opacity-40"
						aria-label={phase.turn === 'speaking' ? t('Interrupt response') : t('Pause listening')}
						onclick={() => (phase.turn === 'speaking' ? voice.interrupt() : voice.enter_standby())}
					>
						<Icon
							name={phase.turn === 'speaking' ? 'lucide:hand' : 'lucide:pause'}
							class="size-5"
						/>
					</button>

					<button
						type="button"
						disabled={!phase.ready}
						class="flex h-13 min-w-44 items-center justify-center gap-2 rounded-full px-5 text-sm font-medium transition-[transform,background-color,color] select-none {phase.holding_to_talk
							? 'scale-105 bg-brand text-brand-foreground shadow-md'
							: 'border border-input bg-popover text-foreground hover:bg-accent'} disabled:opacity-40"
						onpointerdown={(event) => {
							event.currentTarget.setPointerCapture(event.pointerId);
							voice.hold_talk_start();
						}}
						onpointerup={() => void voice.hold_talk_end()}
						onpointercancel={() => void voice.hold_talk_end()}
						data-live-voice-hold
					>
						<Icon name="lucide:mic" class="size-4" />
						{phase.holding_to_talk ? t('Release to send') : t('Hold to speak')}
					</button>
				{:else}
					<button
						type="button"
						class="grid size-13 shrink-0 place-items-center rounded-full border transition-colors {phase.muted ||
						phase.standby
							? 'border-destructive/40 bg-destructive/15 text-destructive'
							: 'border-input bg-popover text-foreground hover:bg-accent'}"
						aria-label={phase.muted || phase.standby
							? t('Unmute microphone')
							: t('Mute microphone')}
						aria-pressed={phase.muted || phase.standby}
						onclick={() => voice.toggle_mute()}
						data-live-voice-mute
					>
						<Icon
							name={phase.muted || phase.standby ? 'lucide:mic-off' : 'lucide:mic'}
							class="size-5"
						/>
					</button>

					{#if phase.turn === 'speaking'}
						<button
							type="button"
							class="grid size-13 shrink-0 place-items-center rounded-full border border-input bg-popover text-foreground transition-colors hover:bg-accent"
							aria-label={t('Interrupt response')}
							onclick={() => voice.interrupt()}
							data-live-voice-interrupt
						>
							<Icon name="lucide:hand" class="size-5" />
						</button>
					{:else if phase.standby}
						<button
							type="button"
							class="flex h-13 items-center gap-2 rounded-full bg-brand px-5 text-sm font-medium text-brand-foreground transition-colors hover:opacity-90"
							onclick={() => voice.resume_from_standby()}
							data-live-voice-resume
						>
							<Icon name="lucide:play" class="size-4 fill-current" />
							{t('Resume listening')}
						</button>
					{:else}
						<button
							type="button"
							class="grid size-13 shrink-0 place-items-center rounded-full border border-input bg-popover text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							aria-label={t('Pause listening')}
							title={t('Pause listening')}
							onclick={() => voice.enter_standby()}
							data-live-voice-standby
						>
							<Icon name="lucide:pause" class="size-5" />
						</button>
					{/if}
				{/if}
			{:else if phase.kind === 'error'}
				<Button
					variant="brand"
					class="h-12 rounded-full px-6 text-sm"
					onclick={() => void voice.start()}
				>
					{t('Retry')}
				</Button>
			{/if}

			<button
				type="button"
				class="grid size-13 shrink-0 place-items-center rounded-full bg-destructive text-destructive-foreground shadow-sm transition-opacity hover:opacity-90"
				aria-label={t('End live voice')}
				onclick={() => void voice.stop()}
				data-live-voice-stop
			>
				<Icon name="lucide:x" class="size-5" />
			</button>
		</div>

		{#if phase.kind === 'live' && phase.tracked.length > 0}
			<div class="mx-auto mt-3 flex max-w-xl flex-wrap items-center justify-center gap-1.5">
				{#each phase.tracked as item (item.id)}
					<button
						type="button"
						onclick={() => voice.focus_session(item.id)}
						class="inline-flex max-w-56 items-center gap-1.5 rounded-full border border-input bg-popover/80 px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:border-muted-foreground/60 hover:text-foreground"
						data-live-voice-session={item.id}
					>
						<span
							class="size-1.5 shrink-0 rounded-full {item.state === 'working'
								? 'animate-pulse bg-brand'
								: item.state === 'needs_confirmation' || item.state === 'needs_answer'
									? 'bg-warning'
									: 'bg-emerald-500'}"
						></span>
						<span class="truncate">{item.title}</span>
					</button>
				{/each}
			</div>
		{/if}
	</div>
{/if}
