<script lang="ts">
	import { Button, Icon, cn } from '@norbital-ai/ui';
	import { create_radio_group, create_switch, watch } from '@norbital-ai/ui/behaviors';
	import type { SoundStatus } from '../sounds.ts';

	type NotificationPreferencesProps = {
		readonly channel: 'email' | 'sms';
		readonly approvals: boolean;
		/** An administrator's alone. */
		readonly alerts?: boolean;
		readonly bulletin: boolean;
		readonly email: string | null;
		readonly phone: string | null;
		readonly sms_available: boolean;
		readonly saving?: boolean;
		readonly on_channel: (channel: 'email' | 'sms') => void;
		readonly on_approvals: (approvals: boolean) => void;
		readonly on_alerts: (alerts: boolean) => void;
		readonly on_bulletin: (bulletin: boolean) => void;
	};

	let {
		enabled,
		status,
		on_change,
		on_test,
		notifications,
		section = 'all',
		t
	}: {
		enabled: boolean;
		status: SoundStatus;
		on_change: (enabled: boolean) => void;
		on_test: () => void;
		notifications?: NotificationPreferencesProps | undefined;
		section?: 'all' | 'preferences' | 'notifications';
		t: (key: string) => string;
	} = $props();

	const soundSwitch = create_switch({
		checked: () => enabled,
		on_change: (next) => on_change(next)
	});
	const approvalsSwitch = create_switch({
		checked: () => notifications?.approvals === true,
		on_change: (next) => notifications?.on_approvals(next)
	});
	const alertsSwitch = create_switch({
		checked: () => notifications?.alerts === true,
		on_change: (next) => notifications?.on_alerts(next)
	});
	const bulletinSwitch = create_switch({
		checked: () => notifications?.bulletin === true,
		on_change: (next) => notifications?.on_bulletin(next)
	});
	const CHANNELS = ['email', 'sms'] as const;
	let optimisticChannel = $state<'email' | 'sms' | null>(null);
	watch(
		() => [notifications?.channel, notifications?.saving] as const,
		([, saving]) => {
			if (saving !== true) optimisticChannel = null;
		}
	);
	const activeChannel = $derived(optimisticChannel ?? notifications?.channel ?? 'email');
	const channelDisabled = (ch: 'email' | 'sms'): boolean => {
		if (notifications === undefined || notifications.saving === true) return true;
		return ch === 'email'
			? notifications.email === null
			: !notifications.sms_available || notifications.phone === null;
	};
	const channelRadio = create_radio_group({
		items: () => CHANNELS,
		value: () => activeChannel,
		orientation: 'vertical',
		disabled: (ch) => (ch === 'email' || ch === 'sms' ? channelDisabled(ch) : true),
		on_change: (next) => {
			if (
				(next === 'email' || next === 'sms') &&
				!channelDisabled(next) &&
				next !== activeChannel
			) {
				optimisticChannel = next;
				notifications?.on_channel(next);
			}
		}
	});
	const hasAnyDestination = $derived(
		notifications !== undefined &&
			(notifications.email !== null ||
				(notifications.sms_available && notifications.phone !== null))
	);
</script>

<div class="flex flex-col gap-5 text-xs">
	{#if notifications !== undefined && (section === 'all' || section === 'notifications')}
		<section class="flex flex-col gap-2">
			<p class="text-overline">{t('Delivery channel')}</p>
			<div
				{...channelRadio.root_attrs()}
				aria-label={t('Delivery channel')}
				class="grid max-w-xl gap-2 sm:grid-cols-2"
				data-notification-channel
			>
				{#each CHANNELS as ch (ch)}
					{@const disabled = channelDisabled(ch)}
					{@const selected = activeChannel === ch}
					{@const destination =
						ch === 'email'
							? (notifications.email ?? t('No deliverable email'))
							: !notifications.sms_available
								? t('SMS not enabled on this host')
								: (notifications.phone ?? t('No mobile number'))}
					<button
						{...channelRadio.item_attrs(ch)}
						{@attach channelRadio.item(ch)}
						type="button"
						{disabled}
						data-channel={ch}
						class={cn(
							'flex w-full items-center gap-2.5 rounded-control border px-3 py-2 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
							selected ? 'border-primary bg-accent/60' : 'border-border hover:bg-accent/40'
						)}
					>
						<Icon
							name={ch === 'email' ? 'lucide:mail' : 'lucide:message-square'}
							class="size-4 shrink-0 text-muted-foreground"
						/>
						<span class="min-w-0 flex-1">
							<span class="block font-medium">{t(ch === 'email' ? 'Email' : 'SMS')}</span>
							<span class="block truncate text-meta">{destination}</span>
						</span>
						{#if selected}
							<Icon name="lucide:check" class="size-3.5 shrink-0 text-primary" />
						{/if}
					</button>
				{/each}
			</div>
			<p class="text-meta">
				{t('Where your approval requests, alerts and Norbius runs reach you outside the app.')}
			</p>
		</section>

		<section class="flex flex-col gap-3.5 border-t border-border/60 pt-4">
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div class="min-w-0 flex-1">
					<p class="font-medium text-foreground">{t('Approval alerts')}</p>
					<p class="mt-0.5 text-meta">
						{t('Send an email or SMS when a workspace approval request needs your decision.')}
					</p>
				</div>
				<button
					{...approvalsSwitch.attrs()}
					disabled={notifications.saving === true || !hasAnyDestination}
					aria-label={t('Notify when approval is needed')}
					data-notification-approvals
					class="inline-flex shrink-0 items-center gap-2 rounded-control text-xs font-medium text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
				>
					<span
						class={[
							'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
							notifications.approvals ? 'bg-primary' : 'bg-muted-foreground/30'
						]}
					>
						<span
							class={[
								'inline-block size-3.5 rounded-full bg-background transition-transform',
								notifications.approvals ? 'translate-x-4.5' : 'translate-x-1'
							]}
						></span>
					</span>
					<span class="min-w-[2rem] text-left">{t(notifications.approvals ? 'On' : 'Off')}</span>
				</button>
			</div>

			{#if notifications.alerts !== undefined}
				<div class="flex flex-wrap items-start justify-between gap-3">
					<div class="min-w-0 flex-1">
						<p class="font-medium text-foreground">{t('Workspace alerts')}</p>
						<p class="mt-0.5 text-meta">
							{t(
								'Send an email or SMS when the workspace needs an administrator. The bell always shows it.'
							)}
						</p>
					</div>
					<button
						{...alertsSwitch.attrs()}
						disabled={notifications.saving === true || !hasAnyDestination}
						aria-label={t('Notify when the workspace needs attention')}
						data-notification-alerts
						class="inline-flex shrink-0 items-center gap-2 rounded-control text-xs font-medium text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
					>
						<span
							class={[
								'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
								notifications.alerts ? 'bg-primary' : 'bg-muted-foreground/30'
							]}
						>
							<span
								class={[
									'inline-block size-3.5 rounded-full bg-background transition-transform',
									notifications.alerts ? 'translate-x-4.5' : 'translate-x-1'
								]}
							></span>
						</span>
						<span class="min-w-[2rem] text-left">{t(notifications.alerts ? 'On' : 'Off')}</span>
					</button>
				</div>
			{/if}

			<div class="flex flex-wrap items-start justify-between gap-3">
				<div class="min-w-0 flex-1">
					<p class="font-medium text-foreground">{t('Bulletin updates')}</p>
					<p class="mt-0.5 text-meta">
						{t(
							'Send an email or SMS for Bulletin comments, @mentions and ticket status changes. The in-app bell always shows them.'
						)}
					</p>
				</div>
				<button
					{...bulletinSwitch.attrs()}
					disabled={notifications.saving === true || !hasAnyDestination}
					aria-label={t('Notify by email or SMS for Bulletin updates')}
					data-notification-bulletin
					class="inline-flex shrink-0 items-center gap-2 rounded-control text-xs font-medium text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
				>
					<span
						class={[
							'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
							notifications.bulletin ? 'bg-primary' : 'bg-muted-foreground/30'
						]}
					>
						<span
							class={[
								'inline-block size-3.5 rounded-full bg-background transition-transform',
								notifications.bulletin ? 'translate-x-4.5' : 'translate-x-1'
							]}
						></span>
					</span>
					<span class="min-w-[2rem] text-left">{t(notifications.bulletin ? 'On' : 'Off')}</span>
				</button>
			</div>
		</section>

		{#if section === 'all'}
			<div class="h-px bg-border/60"></div>
		{/if}
	{/if}

	{#if section === 'all' || section === 'preferences'}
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
	{/if}
</div>
