<!-- One channel a member's notices may also go out on: where it reaches them, and its switch. -->
<script lang="ts">
	import { Button, Icon } from '@norbital-ai/ui';
	import { create_switch } from '@norbital-ai/ui/behaviors';
	import type { NoticeChannel } from '../../decl/workspace-client.ts';
	import { connectionLabel, driverIcon } from '../integration/setup.ts';
	import { fill_message } from '../i18n.ts';

	let {
		channel,
		busy = false,
		on_toggle,
		on_link,
		t
	}: {
		channel: NoticeChannel;
		busy?: boolean;
		on_toggle: (on: boolean) => void;
		/** Present where the member can link their own account: their own settings, never an administrator's view. */
		on_link?: (() => void) | undefined;
		t: (key: string) => string;
	} = $props();

	const label = $derived(
		channel.kind === 'email'
			? t('Email')
			: channel.kind === 'sms'
				? t('SMS')
				: `${connectionLabel(channel.integration, undefined, t)} · ${channel.name}`
	);
	const detail = $derived(
		!channel.offered
			? t(
					channel.kind === 'sms'
						? 'SMS not enabled on this host'
						: 'No longer used for notifications'
				)
			: (channel.address ??
					t(
						channel.kind === 'email'
							? 'No deliverable email'
							: channel.kind === 'sms'
								? 'No mobile number'
								: channel.linkable
									? 'Not linked yet'
									: 'No address on this account'
					))
	);
	// a channel that cannot carry a notice is never switched on; one already on can always be switched off
	const blocked = $derived(!channel.on && (channel.address === null || !channel.offered));
	const toggle = create_switch({
		checked: () => channel.on,
		disabled: () => busy || blocked,
		on_change: (next) => on_toggle(next)
	});
</script>

<div
	class="flex flex-wrap items-center justify-between gap-3"
	data-notification-channel={channel.channel}
>
	<div class="flex min-w-0 flex-1 items-center gap-2.5">
		<Icon
			name={channel.kind === 'email'
				? 'lucide:mail'
				: channel.kind === 'sms'
					? 'lucide:message-square'
					: driverIcon(channel.integration)}
			class="size-4 shrink-0 text-muted-foreground"
		/>
		<div class="min-w-0">
			<p class="truncate font-medium text-foreground">{label}</p>
			<p class="truncate text-meta">{detail}</p>
		</div>
	</div>
	<div class="flex shrink-0 items-center gap-3">
		{#if on_link !== undefined && channel.offered && channel.linkable && channel.address === null}
			<Button variant="outline" class="h-7 px-2.5 text-xs" disabled={busy} onclick={on_link}>
				<Icon name="lucide:link" class="size-3" />{t('Link account')}
			</Button>
		{/if}
		<button
			{...toggle.attrs()}
			aria-label={fill_message(t('Notify on {channel}'), { channel: label })}
			class="inline-flex shrink-0 items-center gap-2 rounded-control text-xs font-medium text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
		>
			<span
				class={[
					'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
					channel.on ? 'bg-primary' : 'bg-muted-foreground/30'
				]}
			>
				<span
					class={[
						'inline-block size-3.5 rounded-full bg-background transition-transform',
						channel.on ? 'translate-x-4.5' : 'translate-x-1'
					]}
				></span>
			</span>
			<span class="min-w-[2rem] text-left">{t(channel.on ? 'On' : 'Off')}</span>
		</button>
	</div>
</div>
