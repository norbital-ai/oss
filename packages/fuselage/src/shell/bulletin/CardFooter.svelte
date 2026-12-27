<!--
@component
What an administrator does on the open card: writes to its agent or whoever asked, or a comment for the team, then the
moves its status allows.
-->
<script lang="ts">
	import { Button, Icon } from '@norbital-ai/ui';
	import { Cluster, Inline } from '@norbital-ai/ui/layout';
	import {
		channelsOf,
		mergeIn,
		type CardPart,
		type Desk,
		type PendingConfirms,
		type Said
	} from './card.ts';
	import Composer from './Composer.svelte';
	import { STATUS } from './labels.ts';
	import Segments from './Segments.svelte';

	let {
		api,
		thread,
		said,
		desk = $bindable(),
		confirms,
		hosted,
		busy,
		problem,
		act,
		onNavigate,
		t
	}: CardPart & {
		said: readonly Said[];
		desk: Desk;
		confirms: PendingConfirms;
		hosted: boolean;
		problem: string | null;
		onNavigate: (href: string) => void;
	} = $props();

	const channels = $derived(channelsOf(thread));
	const channel = $derived(channels.find((open) => open === desk.channel) ?? channels[0] ?? null);
	const change = $derived(hosted ? mergeIn(thread, said) : null);
	const words = $derived.by(() => {
		if (channel === 'reply')
			return {
				placeholder: t('Reply to whoever asked; they are notified…'),
				send: t('Send reply')
			};
		if (thread.status === 'working')
			return {
				placeholder: t('Interject & steer the running agent (delivered on its next step)…'),
				send: t('Interject now')
			};
		return change === null
			? {
					placeholder: t('Answer the agent’s question to resume work…'),
					send: t('Answer & resume')
				}
			: {
					placeholder: t('Request changes on this fix and wake the agent…'),
					send: t('Request changes')
				};
	});
</script>

<div class="flex w-full flex-col gap-2">
	{#if problem !== null}<p role="alert" class="text-sm text-destructive">{problem}</p>{/if}
	{#if desk.tab === 'comments'}
		<Composer
			bind:value={desk.comment}
			label={t('Team comments')}
			placeholder={t('Write an internal team comment…')}
			{busy}
			onSend={(text) => {
				desk.comment = '';
				act((id) => api.commentImprovement(id, text));
			}}
		>
			{#snippet children(off)}
				<div class="flex items-center justify-between gap-2">
					<Inline gap="xs" class="text-meta">
						<Icon name="lucide:lock" class="size-3 shrink-0" />
						<span>{t('Internal only · Never sent to Norbius or reporters.')}</span>
					</Inline>
					<Button type="submit" variant="secondary" disabled={off}>{t('Add comment')}</Button>
				</div>
			{/snippet}
		</Composer>
	{:else if channel !== null}
		<Composer
			bind:value={desk[channel]}
			label={channel === 'reply' ? t('Reply to requester') : t('Steer agent')}
			placeholder={words.placeholder}
			{busy}
			onSend={(text) => {
				desk[channel] = '';
				act((id) =>
					channel === 'reply' ? api.replyImprovement(id, text) : api.steerImprovement(id, text)
				);
			}}
		>
			{#snippet children(off)}
				<div class="flex flex-wrap items-center justify-between gap-2">
					{#if channels.length > 1}
						<Segments
							small
							options={[
								{
									label: thread.status === 'working' ? t('Interject & steer') : t('Steer agent'),
									icon: 'lucide:navigation',
									chosen: channel === 'steer',
									choose: () => (desk.channel = 'steer')
								},
								{
									label: t('Reply to requester'),
									icon: 'lucide:reply',
									chosen: channel === 'reply',
									choose: () => (desk.channel = 'reply')
								}
							]}
						/>
					{:else}
						<Inline gap="xs" class="text-meta">
							<Icon
								name={channel === 'reply' ? 'lucide:reply' : 'lucide:navigation'}
								class="size-3 shrink-0"
							/>
							<span>
								{channel === 'reply'
									? t('Visible to requester · sends a notification')
									: t('Sent to Norbius · never shown to reporters')}
							</span>
						</Inline>
					{/if}
					<Button type="submit" class="ml-auto" disabled={off}>{words.send}</Button>
				</div>
			{/snippet}
		</Composer>
	{/if}
	{#if STATUS[thread.status].lane === 'closed'}
		<div class="flex w-full items-center justify-end">
			<Button variant="outline" disabled={busy} onclick={() => act(api.reopenImprovement)}>
				<Icon name="lucide:rotate-ccw" class="size-3.5" />{t('Reopen')}
			</Button>
		</div>
	{:else if desk.tab === 'thread'}
		<Cluster gap="xs" class="w-full">
			<Button variant="ghost" disabled={busy} onclick={() => act(api.dismissImprovement)}>
				{t('Dismiss')}
			</Button>
			{#if thread.status === 'working'}
				<Button variant="outline" disabled={busy} onclick={() => act(api.pauseImprovement)}>
					{t('Pause')}
				</Button>
			{:else}
				{#if confirms.status === 'idle' || (confirms.status === 'ready' && confirms.items.length === 0)}
					<Button variant="outline" disabled={busy} onclick={() => act(api.doneImprovement)}>
						<Icon name="lucide:check" class="size-3.5" />{t('Mark as done')}
					</Button>
				{/if}
				{#if thread.status === 'open'}
					<Button variant="brand" disabled={busy} onclick={() => act(api.assignImprovement)}>
						<Icon name="lucide:bot" class="size-3.5" />{t('Assign to Norbius')}
					</Button>
				{:else if change !== null}
					<Button
						variant="brand"
						disabled={busy}
						onclick={() => onNavigate(`/workspace/foundry/changes/${encodeURIComponent(change)}`)}
					>
						<Icon name="lucide:git-merge" class="size-3.5" />{t('Open in Foundry')} !{change}
					</Button>
				{/if}
			{/if}
		</Cluster>
	{/if}
</div>
