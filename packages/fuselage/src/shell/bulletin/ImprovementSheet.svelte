<!--
@component
An administrator's sheet of the open card: what it is about across all grouped reports, its Comments discussion (with
@mentions, #ticket references and participant notifications), and its Norbius agent thread.
-->
<script lang="ts">
	import { Badge, Button, Icon, initials, TabStrip, type UiContext } from '@norbital-ai/ui';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { Inline, Stack } from '@norbital-ai/ui/layout';
	import {
		cardPath,
		type BulletinMentionsResponse,
		type ImprovementDetailResponse,
		type ThreadSummary
	} from '../../protocol/bulletin.ts';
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
	import CommentText from './CommentText.svelte';
	import Conversation from './Conversation.svelte';
	import { age, KIND, STATUS } from './labels.ts';

	let {
		ctx,
		api,
		sheet,
		initialTab = undefined,
		confirms,
		mentions = null,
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
		initialTab?: 'thread' | 'comments' | undefined;
		confirms: PendingConfirms;
		mentions?: BulletinMentionsResponse | null;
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

	const cleared = (tab: Desk['tab'] = 'thread'): Desk => ({
		tab,
		steer: '',
		comment: ''
	});
	// svelte-ignore state_referenced_locally
	let desk = $state(cleared(initialTab ?? 'thread'));
	let initializedFor = $state<string | null>(null);
	watch(
		() => [sheet.status === 'closed' ? null : sheet.id, initialTab] as const,
		([id, tab], prev) => {
			if (prev === undefined || id !== prev[0]) {
				desk = cleared(tab ?? 'thread');
				initializedFor = tab === undefined ? null : id;
			} else if (tab !== undefined && desk.tab !== tab) {
				desk.tab = tab;
				initializedFor = id;
			}
		}
	);
	const card = $derived(sheet.status === 'ready' ? sheet.data : null);
	watch(
		() =>
			card === null
				? null
				: { id: card.thread.id, origin: card.thread.origin, status: card.thread.status },
		(ready) => {
			if (ready === null || initialTab !== undefined || initializedFor === ready.id) return;
			initializedFor = ready.id;
			// Open human tickets with no active Norbius run default to Comments; active/blocked/system cards default to Norbius thread.
			desk.tab = ready.origin === 'ticket' && ready.status === 'open' ? 'comments' : 'thread';
		}
	);
	const timeline = $derived(card?.timeline ?? []);
	const said = $derived(conversationOf(timeline));
	const comments = $derived(commentsOf(timeline));
	const waiting = $derived(confirms.status === 'ready' ? confirms.items.length : 0);
	const counted = (count: number) => (count > 0 ? { count } : {});
</script>

<CardSheet
	{sheet}
	memory="workspace-improvement-sheet"
	title={card ? `#${card.thread.number} ${card.thread.title}` : t('Improvement details')}
	marks={card === null ? [] : [KIND[card.thread.kind], STATUS[card.thread.status]]}
	onClose={() => onNavigate('/workspace/bulletin')}
	{t}
>
	{#snippet actions()}
		{#if card !== null}
			{@const { thread, reports, subscribed } = card}
			<Button
				variant={subscribed ? 'secondary' : 'ghost'}
				class="h-7 px-2 text-xs"
				disabled={busy}
				aria-pressed={subscribed}
				aria-label={t(subscribed ? 'Unsubscribe from updates' : 'Subscribe to updates')}
				hint={t(subscribed ? 'Subscribed · click to mute updates' : 'Subscribe to updates')}
				onclick={() => act((id) => api.subscribeImprovement(id, !subscribed))}
			>
				<Icon name={subscribed ? 'lucide:bell-ring' : 'lucide:bell-off'} class="size-3.5" />
				<span class="hidden sm:inline">{t(subscribed ? 'Subscribed' : 'Subscribe')}</span>
			</Button>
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
				{others}
				{hosted}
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
				{mentions}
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
			{@const { thread, reports, links } = card}
			<Stack gap="md">
				<CardHeading {api} {thread} {reports} {links} {busy} {act} {onNavigate} {t} />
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
								title: t('Comments'),
								icon: 'lucide:message-square',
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
						aria-label={t('Comments')}
						data-section="comments"
						class="flex min-w-0 flex-col gap-3"
					>
						{#if comments.length === 0}
							<p class="rounded-lg border border-dashed border-border py-6 text-center text-meta">
								{t('No comments yet. Mention someone with @ or reference a ticket with #.')}
							</p>
						{:else}
							<ol class="flex flex-col gap-2.5" aria-label={t('Comments')}>
								{#each comments as { id, actor, at, entry } (id)}
									{#if entry._tag === 'Linked'}
										<li
											class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
										>
											<Inline gap="xs" class="min-w-0">
												<Icon
													name={entry.kind === 'solved_by'
														? 'lucide:corner-down-right'
														: 'lucide:link-2'}
													class="size-3.5 shrink-0"
												/>
												<span class="truncate">
													<strong class="font-medium text-foreground">{actor}</strong>
													{t(
														entry.kind === 'solved_by'
															? entry.direction === 'outgoing'
																? 'linked this as solved by'
																: 'marked this as solving'
															: entry.direction === 'outgoing'
																? 'referenced'
																: 'referenced this from'
													)}
												</span>
												<button
													type="button"
													onclick={() => onNavigate(cardPath(entry.ticket))}
													class="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 font-mono text-xs font-medium text-foreground hover:bg-accent"
												>
													#{entry.number}
													<span class="max-w-40 truncate font-sans font-normal text-muted-foreground"
														>{entry.title}</span
													>
												</button>
											</Inline>
											<span class="shrink-0 text-meta tabular-nums">{age(at, t)}</span>
										</li>
									{:else}
										{@const isLegacyInternal =
											entry._tag === 'Comment' && entry.internal === true}
										<li
											class={[
												'flex flex-col gap-1.5 rounded-lg border p-3',
												isLegacyInternal
													? 'border-border/80 bg-muted/40'
													: 'border-border bg-card'
											]}
										>
											<div class="flex items-center justify-between gap-2">
												<Inline gap="xs" class="min-w-0">
													<span
														class="grid size-5 shrink-0 place-items-center rounded-full border border-border bg-background text-tiny font-medium text-muted-foreground"
														aria-hidden="true"
													>
														{initials(actor, 1) || '?'}
													</span>
													<span class="truncate text-xs font-medium text-foreground">{actor}</span>
													{#if isLegacyInternal}
														<Badge variant="outline">
															<Icon name="lucide:lock" class="mr-1 inline size-2.5" />{t(
																'Internal'
															)}
														</Badge>
													{/if}
												</Inline>
												<span class="shrink-0 text-meta tabular-nums">{age(at, t)}</span>
											</div>
											<CommentText
												class="pl-7"
												text={entry.text}
												mentions={entry._tag === 'Comment' ? (entry.mentions ?? []) : []}
												refs={entry._tag === 'Comment' ? (entry.refs ?? []) : []}
												{onNavigate}
											/>
										</li>
									{/if}
								{/each}
							</ol>
						{/if}
					</section>
				{/if}
			</Stack>
		{/if}
	{/snippet}
</CardSheet>
