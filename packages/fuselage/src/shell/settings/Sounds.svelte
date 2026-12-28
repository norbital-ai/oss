<script lang="ts">
	import { Button, Icon, cn } from '@norbital-ai/ui';
	import { create_radio_group, create_switch, watch } from '@norbital-ai/ui/behaviors';
	import { Stack, Inline } from '@norbital-ai/ui/layout';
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
			if ((next === 'email' || next === 'sms') && !channelDisabled(next) && next !== activeChannel) {
				optimisticChannel = next;
				notifications?.on_channel(next);
			}
		}
	});
	const hasAnyDestination = $derived(
		notifications !== undefined &&
			(notifications.email !== null || (notifications.sms_available && notifications.phone !== null))
	);
</script>

<Stack gap="lg">
	{#if notifications !== undefined && (section === 'all' || section === 'notifications')}
		<Stack gap="sm">
			<p class="text-xs font-medium text-foreground">{t('Delivery channel')}</p>
			<div
				{...channelRadio.root_attrs()}
				aria-label={t('Delivery channel')}
				class="grid gap-2"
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
							'flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
							selected ? 'border-primary bg-accent/60' : 'border-border hover:bg-accent/40'
						)}
					>
						<Icon
							name={ch === 'email' ? 'lucide:mail' : 'lucide:message-square'}
							class="size-4 shrink-0 text-muted-foreground"
						/>
						<span class="min-w-0 flex-1">
							<span class="block text-sm font-medium">{t(ch === 'email' ? 'Email' : 'SMS')}</span>
							<span class="block truncate text-xs text-muted-foreground">{destination}</span>
						</span>
						{#if selected}
							<Icon name="lucide:check" class="size-4 shrink-0 text-primary" />
						{/if}
					</button>
				{/each}
			</div>
			<p class="text-xs text-muted-foreground">
				{t('Where your approval requests, alerts and Norbius runs reach you outside the app.')}
			</p>
		</Stack>

		<Stack gap="sm">
			<Button
				variant="outline"
				{...approvalsSwitch.attrs()}
				disabled={notifications.saving === true || !hasAnyDestination}
				aria-label={t('Notify when approval is needed')}
				data-notification-approvals
				class="w-full justify-start"
			>
				<Icon name="lucide:shield-check" class="size-4" />
				<span>{t('Approval alerts')}</span>
				<span class="ml-auto text-muted-foreground"
					>{t(notifications.approvals ? 'On' : 'Off')}</span
				>
			</Button>
			<p class="text-xs text-muted-foreground">
				{t('Send an email or SMS when a workspace approval request needs your decision.')}
			</p>
		</Stack>

		{#if notifications.alerts !== undefined}
			<Stack gap="sm">
				<Button
					variant="outline"
					{...alertsSwitch.attrs()}
					disabled={notifications.saving === true || !hasAnyDestination}
					aria-label={t('Notify when the workspace needs attention')}
					data-notification-alerts
					class="w-full justify-start"
				>
					<Icon name="lucide:bell-ring" class="size-4" />
					<span>{t('Workspace alerts')}</span>
					<span class="ml-auto text-muted-foreground">{t(notifications.alerts ? 'On' : 'Off')}</span>
				</Button>
				<p class="text-xs text-muted-foreground">
					{t('Send an email or SMS when the workspace needs an administrator. The bell always shows it.')}
				</p>
			</Stack>
		{/if}

		<Stack gap="sm">
			<Button
				variant="outline"
				{...bulletinSwitch.attrs()}
				disabled={notifications.saving === true || !hasAnyDestination}
				aria-label={t('Notify by email or SMS for Bulletin updates')}
				data-notification-bulletin
				class="w-full justify-start"
			>
				<Icon name="lucide:message-square-text" class="size-4" />
				<span>{t('Bulletin updates')}</span>
				<span class="ml-auto text-muted-foreground"
					>{t(notifications.bulletin ? 'On' : 'Off')}</span
				>
			</Button>
			<p class="text-xs text-muted-foreground">
				{t(
					'Opt in to email or SMS for Bulletin comments, @mentions and ticket status changes. The in-app bell always shows them.'
				)}
			</p>
		</Stack>

		{#if section === 'all'}
			<div class="h-px bg-border"></div>
		{/if}
	{/if}

	{#if section === 'all' || section === 'preferences'}
	<Stack gap="sm">
		<Button
			variant="outline"
			{...soundSwitch.attrs()}
			aria-label={t('Play sounds')}
			class="w-full justify-start"
		>
			<Icon name={enabled ? 'lucide:volume-1' : 'lucide:volume-x'} class="size-4" />
			<span>{t('Play sounds')}</span><span class="ml-auto">{t(enabled ? 'On' : 'Off')}</span>
		</Button>
		<p class="text-sm text-muted-foreground">
			{t(
				'Chimes for notifications, approvals and Norbius completions. Saved for your account in this browser.'
			)}
		</p>
	</Stack>
	<Stack gap="sm">
		<Inline
			><Button variant="outline" disabled={!enabled || status === 'unavailable'} onclick={on_test}>
				<Icon name="lucide:play" class="size-4" />{t('Test sound')}
			</Button></Inline
		>
		<p role="status" class="text-sm text-muted-foreground">
			{#if !enabled}{t('Sounds are off.')}
			{:else if status === 'unavailable'}{t('This browser does not support sound playback.')}
			{:else if status === 'needs-gesture'}{t('Click Test sound to enable audio in this browser.')}
			{:else if status === 'blocked'}{t(
					'Audio is blocked or paused. Allow sound in your browser’s site settings, then click Test sound.'
				)}
			{:else}{t(
					'Browser audio is ready. If you hear nothing, check the tab’s mute setting and your device volume.'
				)}{/if}
		</p>
	</Stack>
	{/if}
</Stack>
