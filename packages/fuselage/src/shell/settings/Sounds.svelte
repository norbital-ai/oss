<script lang="ts">
	import { Button, Icon } from '@norbital-ai/ui';
	import { create_switch } from '@norbital-ai/ui/behaviors';
	import type { SoundStatus } from '../sounds.ts';

	let {
		enabled,
		status,
		on_change,
		on_test,
		t
	}: {
		enabled: boolean;
		status: SoundStatus;
		on_change: (enabled: boolean) => void;
		on_test: () => void;
		t: (key: string) => string;
	} = $props();

	const soundSwitch = create_switch({
		checked: () => enabled,
		on_change: (next) => on_change(next)
	});
</script>

<div class="flex flex-col gap-5 text-xs">
	<section class="flex flex-col gap-1.5">
		<div class="flex flex-wrap items-center justify-between gap-3">
			<div class="min-w-0 flex-1">
				<p class="font-medium text-foreground">{t('Play sounds')}</p>
				<p class="mt-0.5 text-meta">
					{t(
						'Chimes for notifications, approvals and Norbius completions. Saved for your account in this browser.'
					)}
				</p>
			</div>
			<div class="flex shrink-0 flex-wrap items-center gap-3">
				<Button
					variant="outline"
					class="h-7 px-2.5 text-xs"
					disabled={!enabled || status === 'unavailable'}
					onclick={on_test}
				>
					<Icon name="lucide:play" class="size-3" />{t('Test sound')}
				</Button>
				<button
					{...soundSwitch.attrs()}
					aria-label={t('Play sounds')}
					class="inline-flex shrink-0 items-center gap-2 rounded-control text-xs font-medium text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
				>
					<span
						class={[
							'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
							enabled ? 'bg-primary' : 'bg-muted-foreground/30'
						]}
					>
						<span
							class={[
								'inline-block size-3.5 rounded-full bg-background transition-transform',
								enabled ? 'translate-x-4.5' : 'translate-x-1'
							]}
						></span>
					</span>
					<span class="min-w-[2rem] text-left">{t(enabled ? 'On' : 'Off')}</span>
				</button>
			</div>
		</div>
		<p role="status" class="text-meta">
			{#if !enabled}{t('Sounds are off.')}
			{:else if status === 'unavailable'}{t('This browser does not support sound playback.')}
			{:else if status === 'needs-gesture'}{t(
					'Click Test sound to enable audio in this browser.'
				)}
			{:else if status === 'blocked'}{t(
					'Audio is blocked or paused. Allow sound in your browser’s site settings, then click Test sound.'
				)}
			{:else}{t(
					'Browser audio is ready. If you hear nothing, check the tab’s mute setting and your device volume.'
				)}{/if}
		</p>
	</section>
</div>
