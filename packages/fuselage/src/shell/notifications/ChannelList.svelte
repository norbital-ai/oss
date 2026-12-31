<!--
	Where a staff member's notices go beyond the app: one switch per channel. The member's own Notifications settings
	and an administrator's People both show it; only the member links their own chat account (`on_link`).
-->
<script lang="ts">
	import { attach } from '@norbital-ai/ui/effect';
	import { Effect } from 'effect';
	import type { NoticeChannel } from '../../decl/workspace-client.ts';
	import type { NotificationLinkCode } from '../../protocol/schema.ts';
	import { fill_message } from '../i18n.ts';
	import ChannelRow from './ChannelRow.svelte';

	let {
		channels,
		intro,
		busy = null,
		on_toggle,
		on_link,
		link = null,
		on_refresh,
		t
	}: {
		channels: readonly NoticeChannel[];
		intro: string;
		/** The channel whose switch is being saved. */
		busy?: string | null;
		on_toggle: (channel: string, on: boolean) => void;
		on_link?: ((channel: string) => void) | undefined;
		/** The code the member is sending to a connection, shown under its row until their account is linked. */
		link?: (NotificationLinkCode & { readonly channel: string }) | null;
		/** Reads the channels again: asked every few seconds while a code waits to be sent. */
		on_refresh?: (() => void) | undefined;
		t: (key: string) => string;
	} = $props();

	const waiting = Effect.sleep('4 seconds').pipe(
		Effect.andThen(Effect.sync(() => on_refresh?.())),
		Effect.forever
	);
</script>

<section
	class="flex max-w-xl flex-col gap-3.5"
	data-notification-channels
	{@attach attach(() => (link === null ? Effect.void : waiting))}
>
	<p class="text-meta">{intro}</p>
	{#each channels as channel (channel.channel)}
		<ChannelRow
			{channel}
			busy={busy !== null}
			on_toggle={(on) => on_toggle(channel.channel, on)}
			on_link={on_link === undefined ? undefined : () => on_link(channel.channel)}
			{t}
		/>
		{#if channel.kind === 'connection' && link !== null && link.channel === channel.channel && channel.address === null}
			<div
				class="flex flex-col gap-1.5 rounded-control border border-border/60 bg-muted/40 px-3 py-2.5"
				role="status"
				data-notification-link-code
			>
				<p class="text-meta">
					{fill_message(
						t(
							'Send this code to {name} from your own account there, within ten minutes. Your account is linked when it arrives.'
						),
						{ name: channel.name }
					)}
				</p>
				<p class="font-mono text-sm font-semibold tracking-widest text-foreground select-all">
					{link.code}
				</p>
			</div>
		{/if}
	{/each}
</section>
