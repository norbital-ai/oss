<!--
@component
What an administrator does on the open card: comments with `@` mentions and `#` ticket references on the Comments tab,
steers Norbius on the Norbius tab, and keeps secondary status actions inline in a compact action menu.
-->
<script lang="ts">
	import { Button, Icon } from '@norbital-ai/ui';
	import { create_menu, portal, watch } from '@norbital-ai/ui/behaviors';
	import { Inline } from '@norbital-ai/ui/layout';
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

	type CardAction = {
		readonly id: string;
		readonly label: string;
		readonly icon: string;
		readonly run: () => void;
	};

	const closed = $derived(STATUS[thread.status].lane === 'closed');
	const steering = $derived(canSteer(thread));
	const change = $derived(hosted ? mergeIn(thread, said) : null);
	const canMarkDone = $derived(
		!closed &&
			thread.status !== 'working' &&
			(confirms.status === 'idle' || (confirms.status === 'ready' && confirms.items.length === 0))
	);
	const moreActions = $derived.by((): readonly CardAction[] => {
		if (closed) return [];
		const items: CardAction[] = [];
		if (thread.status === 'working') {
			items.push({
				id: 'pause',
				label: t('Pause'),
				icon: 'lucide:pause',
				run: () => act(api.pauseImprovement)
			});
		} else if (canMarkDone) {
			items.push({
				id: 'done',
				label: t('Mark as done'),
				icon: 'lucide:check',
				run: () => act(api.doneImprovement)
			});
		}
		items.push({
			id: 'dismiss',
			label: t('Dismiss'),
			icon: 'lucide:x',
			run: () => act(api.dismissImprovement)
		});
		return items;
	});
	const menu = create_menu({
		items: () =>
			moreActions.map((entry) => ({
				id: entry.id,
				label: entry.label,
				disabled: busy,
				on_select: entry.run
			})),
		side: 'top',
		align: 'end'
	});
	watch(
		() => thread.id,
		() => {
			if (menu.open) menu.close();
		}
	);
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

{#snippet actionMenu()}
	{#if moreActions.length > 0}
		<button
			{...menu.trigger_attrs()}
			{@attach menu.trigger}
			disabled={busy}
			aria-label={t('More actions')}
			title={t('More actions')}
			data-card-actions
			class="inline-flex size-8 shrink-0 items-center justify-center rounded-sm border border-input bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-hidden disabled:pointer-events-none disabled:opacity-50"
		>
			<Icon name="lucide:ellipsis" class="size-4" />
		</button>
	{/if}
{/snippet}

{#snippet reopenButton()}
	<Button variant="outline" disabled={busy} onclick={() => act(api.reopenImprovement)}>
		<Icon name="lucide:rotate-ccw" class="size-3.5" />{t('Reopen')}
	</Button>
{/snippet}

{#snippet assignButton(primary: boolean)}
	<Button
		variant={primary ? 'brand' : 'outline'}
		disabled={busy}
		onclick={() => act(api.assignImprovement)}
	>
		<Icon name="lucide:bot" class="size-3.5" />{t('Assign to Norbius')}
	</Button>
{/snippet}

{#snippet foundryButton(changeId: string, primary: boolean)}
	<Button
		variant={primary ? 'brand' : 'outline'}
		disabled={busy}
		onclick={() => onNavigate(`/workspace/foundry/changes/${encodeURIComponent(changeId)}`)}
	>
		<Icon name="lucide:git-merge" class="size-3.5" />{t('Open in Foundry')} !{changeId}
	</Button>
{/snippet}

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
				<div class="flex flex-wrap items-center justify-between gap-2">
					<p class="flex min-w-0 flex-1 items-center gap-1.5 text-meta">
						<Icon name="lucide:at-sign" class="size-3 shrink-0" />
						<span class="min-w-0">{t('Notifies creator, @mentioned people and subscribers.')}</span>
					</p>
					<div class="ml-auto flex shrink-0 items-center gap-1.5">
						{#if closed}
							{@render reopenButton()}
						{:else}
							{@render actionMenu()}
							{#if thread.status === 'open'}
								{@render assignButton(false)}
							{:else if change !== null}
								{@render foundryButton(change, false)}
							{/if}
						{/if}
						<Button type="submit" variant="brand" class="shrink-0" disabled={off}>
							{t('Add comment')}
						</Button>
					</div>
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
					<div class="ml-auto flex shrink-0 items-center gap-1.5">
						{@render actionMenu()}
						<Button
							type="submit"
							variant={change !== null ? 'outline' : 'default'}
							class="shrink-0"
							disabled={off}
						>
							{steerCopy.send}
						</Button>
						{#if change !== null}
							{@render foundryButton(change, true)}
						{/if}
					</div>
				</div>
			{/snippet}
		</Composer>
	{:else}
		<div class="flex w-full items-center justify-end gap-1.5">
			{#if closed}
				{@render reopenButton()}
			{:else}
				{@render actionMenu()}
				{#if thread.status === 'open'}
					{@render assignButton(true)}
				{:else if change !== null}
					{@render foundryButton(change, true)}
				{/if}
			{/if}
		</div>
	{/if}
</div>

{#if menu.open}
	<div {@attach portal()} class="contents">
		<div
			{...menu.menu_attrs()}
			{@attach menu.content}
			aria-label={t('More actions')}
			data-card-actions-menu
			data-positioned={menu.floating.positioned ? 'true' : undefined}
			class="bg-popover text-popover-foreground shadow-deep rounded-control z-50 flex max-h-[calc(100dvh-1rem)] w-auto min-w-44 max-w-64 origin-[var(--floating-origin-x,50%)_var(--floating-origin-y,50%)] flex-col gap-0.5 overflow-y-auto overscroll-contain border p-1.5 text-xs outline-hidden animation-duration-180 ease-spring motion-reduce:animate-none data-[side=bottom]:slide-in-from-top-[2px] data-[side=left]:slide-in-from-right-[2px] data-[side=right]:slide-in-from-left-[2px] data-[side=top]:slide-in-from-bottom-[2px] data-[positioned=true]:data-[state=open]:animate-in data-[positioned=true]:data-[state=open]:fade-in-0 data-[positioned=true]:data-[state=open]:zoom-in-95"
		>
			{#each moreActions as entry (entry.id)}
				<button
					type="button"
					{...menu.item_attrs(entry.id)}
					{@attach menu.item(entry.id)}
					disabled={busy}
					class="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 text-left font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground disabled:pointer-events-none disabled:opacity-50"
				>
					<Icon name={entry.icon} class="size-3.5 shrink-0 text-muted-foreground" />
					<span class="truncate">{entry.label}</span>
				</button>
			{/each}
		</div>
	</div>
{/if}
