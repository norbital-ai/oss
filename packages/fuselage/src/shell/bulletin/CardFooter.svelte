<!--
@component
What an administrator does on the open card: comments with `@` mentions and `#` ticket references on the Comments tab,
steers Norbius on the Norbius tab, and performs status actions below.
-->
<script lang="ts">
	import { Button, Icon } from '@norbital-ai/ui';
	import { Cluster, Inline } from '@norbital-ai/ui/layout';
	import type { BulletinMentionsResponse } from '../../protocol/bulletin.ts';
	import {
		canSteer,
		mergeIn,
		type CardPart,
		type Desk,
		type PendingConfirms,
		type Said
	} from './card.ts';
	import Composer from './Composer.svelte';
	import { STATUS } from './labels.ts';

	let {
		api,
		thread,
		said,
		desk = $bindable(),
		confirms,
		mentions = null,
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
		mentions?: BulletinMentionsResponse | null;
		hosted: boolean;
		problem: string | null;
		onNavigate: (href: string) => void;
	} = $props();

	const steering = $derived(canSteer(thread));
	const change = $derived(hosted ? mergeIn(thread, said) : null);
	const steerCopy = $derived.by(() => {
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
			label={t('Comments')}
			placeholder={t('Write a comment… Use @ to mention people or # to link tickets')}
			{mentions}
			{t}
			{busy}
			onSend={(text, mentionedIds) => {
				desk.comment = '';
				act((id) => api.commentImprovement(id, text, mentionedIds));
			}}
		>
			{#snippet children(off)}
				<div class="flex items-center justify-between gap-2">
					<p class="flex min-w-0 flex-1 items-center gap-1.5 text-meta">
						<Icon name="lucide:at-sign" class="size-3 shrink-0" />
						<span class="min-w-0">{t('Notifies creator, @mentioned people and subscribers.')}</span>
					</p>
					<Button type="submit" variant="brand" class="shrink-0" disabled={off}>{t('Add comment')}</Button>
				</div>
			{/snippet}
		</Composer>
	{:else if steering}
		<Composer
			bind:value={desk.steer}
			label={t('Steer agent')}
			placeholder={steerCopy.placeholder}
			{busy}
			onSend={(text) => {
				desk.steer = '';
				act((id) => api.steerImprovement(id, text));
			}}
		>
			{#snippet children(off)}
				<div class="flex flex-wrap items-center justify-between gap-2">
					<Inline gap="xs" class="text-meta">
						<Icon name="lucide:navigation" class="size-3 shrink-0" />
						<span>{t('Sent to Norbius · never shown to reporters')}</span>
					</Inline>
					<Button type="submit" class="ml-auto" disabled={off}>{steerCopy.send}</Button>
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
	{:else}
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
