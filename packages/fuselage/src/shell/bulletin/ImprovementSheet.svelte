<!--
@component
An administrator's sheet of the open card: what it is about, then its conversation with Norbius and whoever asked, or
the team's own comments, which neither of them ever reads.
-->
<script lang="ts">
	import { Button, Icon, initials, TabStrip, type UiContext } from '@norbital-ai/ui';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { Inline, Stack } from '@norbital-ai/ui/layout';
	import type { ImprovementDetailResponse, ThreadSummary } from '../../protocol/bulletin.ts';
	import type { BulletinApi } from './api.ts';
	import {
		commentsOf,
		conversationOf,
		type ActOnCard,
		type Desk,
		type PendingConfirms
	} from './card.ts';
	import CardFooter from './CardFooter.svelte';
	import CardHeading from './CardHeading.svelte';
	import CardReports from './CardReports.svelte';
	import type { Opened } from './cards.svelte.ts';
	import CardSheet from './CardSheet.svelte';
	import Conversation from './Conversation.svelte';
	import { age, KIND, STATUS } from './labels.ts';

	let {
		ctx,
		api,
		sheet,
		initialTab = 'thread',
		confirms,
		hosted,
		others,
		busy,
		problem,
		act,
		onNavigate,
		onConversation,
		t
	}: {
		ctx: UiContext;
		api: BulletinApi;
		sheet: Opened<ImprovementDetailResponse>;
		initialTab?: 'thread' | 'comments';
		confirms: PendingConfirms;
		hosted: boolean;
		/** Every card on the board. */
		others: readonly ThreadSummary[];
		busy: boolean;
		/** Why the last thing asked did not happen. */
		problem: string | null;
		act: ActOnCard;
		onNavigate: (href: string) => void;
		onConversation: ((id: string) => void) | null;
		t: (key: string) => string;
	} = $props();

	const cleared = (tab: 'thread' | 'comments' = 'thread'): Desk => ({
		tab,
		channel: null,
		steer: '',
		reply: '',
		comment: ''
	});
	let desk = $state(cleared());
	watch(
		() => [sheet.status === 'closed' ? null : sheet.id, initialTab] as const,
		([id, tab], prev) => {
			if (prev === undefined || id !== prev[0]) desk = cleared(tab);
			else if (desk.tab !== tab) desk.tab = tab;
		}
	);
	const card = $derived(sheet.status === 'ready' ? sheet.data : null);
	const timeline = $derived(card?.timeline ?? []);
	const said = $derived(conversationOf(timeline));
	const comments = $derived(commentsOf(timeline));
	const waiting = $derived(confirms.status === 'ready' ? confirms.items.length : 0);
	const counted = (count: number) => (count > 0 ? { count } : {});
</script>

<CardSheet
	{sheet}
	memory="workspace-improvement-sheet"
	title={card?.thread.title ?? t('Improvement details')}
	marks={card === null ? [] : [KIND[card.thread.kind], STATUS[card.thread.status]]}
	onClose={() => onNavigate('/workspace/bulletin')}
	{t}
>
	{#snippet actions()}
		{#if card !== null}
			{@const { thread, reports } = card}
			{#if thread.conversation !== null && onConversation !== null}
				{@const conversation = thread.conversation}
				<Button
					variant="ghost"
					size="icon"
					class="text-muted-foreground hover:text-foreground"
					aria-label={t('Full transcript')}
					hint={t('Full transcript')}
					onclick={() => onConversation(conversation)}
				>
					<Icon name="lucide:scroll-text" class="size-4" />
				</Button>
			{/if}
			<CardReports
				{api}
				{thread}
				{reports}
				others={hosted ? others : []}
				{busy}
				{act}
				{onNavigate}
				{t}
			/>
		{/if}
	{/snippet}
	{#snippet footer()}
		{#if card !== null}
			{@const { thread } = card}
			<CardFooter
				{api}
				{thread}
				{said}
				bind:desk
				{confirms}
				{hosted}
				{busy}
				{problem}
				{act}
				{onNavigate}
				{t}
			/>
		{/if}
	{/snippet}
	{#snippet children()}
		{#if card !== null}
			{@const { thread, reports } = card}
			<Stack gap="md">
				<CardHeading {api} {thread} words={reports[0]?.text.trim() ?? ''} {busy} {act} {t} />
				<div class="flex items-center justify-between gap-2 border-b border-border">
					<TabStrip
						items={[
							{
								name: 'thread',
								title: t('Norbius thread'),
								icon: 'lucide:bot',
								...(waiting > 0 ? { icon_class: 'text-warning' } : {}),
								...counted(said.length + waiting)
							},
							{
								name: 'comments',
								title: t('Team comments'),
								icon: 'lucide:lock',
								...counted(comments.length)
							}
						]}
						value={desk.tab}
						on_value_change={(name) => {
							if (name === 'thread' || name === 'comments') {
								desk.tab = name;
								onNavigate(`/workspace/bulletin/${encodeURIComponent(thread.id)}/${name}`);
							}
						}}
						label={t('Thread views')}
						level={2}
						class="border-b-0"
					/>
					{#if desk.tab === 'thread' && thread.conversation !== null && onConversation !== null}
						{@const conversation = thread.conversation}
						<Button
							variant="ghost"
							class="h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
							onclick={() => onConversation(conversation)}
						>
							<Icon name="lucide:scroll-text" class="size-3.5" />{t('Full transcript')}
						</Button>
					{/if}
				</div>
				{#if desk.tab === 'thread'}
					<Conversation {ctx} {api} {thread} {said} {confirms} {busy} {act} {t} />
				{:else}
					<section
						aria-label={t('Team comments')}
						data-section="comments"
						class="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-muted/30 p-3.5"
					>
						<Inline gap="xs" class="border-b border-border/70 pb-2 text-meta">
							<Icon name="lucide:lock" class="size-3.5 shrink-0" />
							<span>{t('Internal only · Never sent to Norbius or reporters.')}</span>
						</Inline>
						{#if comments.length === 0}
							<p class="py-3 text-center text-meta">{t('No team comments yet.')}</p>
						{:else}
							<ol class="flex flex-col divide-y divide-border/70" aria-label={t('Team comments')}>
								{#each comments as { id, actor, at, entry } (id)}
									<li class="flex flex-col gap-1 py-2.5 first:pt-0 last:pb-0">
										<div class="flex items-center justify-between gap-2">
											<Inline gap="xs" class="min-w-0">
												<span
													class="grid size-5 shrink-0 place-items-center rounded-full border border-border bg-background text-tiny font-medium text-muted-foreground"
													aria-hidden="true"
												>
													{initials(actor, 1) || '?'}
												</span>
												<span class="truncate text-xs font-medium text-foreground">{actor}</span>
											</Inline>
											<span class="shrink-0 text-meta tabular-nums">{age(at, t)}</span>
										</div>
										<p class="pl-7 text-sm break-words whitespace-pre-wrap text-foreground">
											{entry.text}
										</p>
									</li>
								{/each}
							</ol>
						{/if}
					</section>
				{/if}
			</Stack>
		{/if}
	{/snippet}
</CardSheet>
