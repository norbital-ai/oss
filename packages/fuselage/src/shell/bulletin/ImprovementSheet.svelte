<!--
@component
An administrator's sheet of the open card: what it is about across all grouped reports, its Comments discussion (with
@mentions, #ticket references and participant notifications), and its Norbius agent thread.
-->
<script lang="ts">
	import { Badge, Button, Icon, initials, TabStrip, type UiContext } from '@norbital-ai/ui';
	import { create_inline_edit, watch } from '@norbital-ai/ui/behaviors';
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
	const edit = create_inline_edit({
		value: () => card?.thread.title ?? '',
		disabled: () => busy || card === null,
		commit: (_id, text) => {
			const title = text.trim();
			if (card !== null && title !== '' && title !== card.thread.title)
				act((id) => api.renameImprovement(id, title));
		}
	});
</script>

<CardSheet
	{sheet}
	memory="workspace-improvement-sheet"
	title={card ? `#${card.thread.number} ${card.thread.title}` : t('Improvement details')}
	route={card?.thread.route ?? null}
	marks={card === null ? [] : [KIND[card.thread.kind], STATUS[card.thread.status]]}
	onClose={() => onNavigate('/workspace/bulletin')}
	{t}
>
	{#snippet heading()}
		{#if card !== null}
			{@const { thread } = card}
			{#if edit.is_editing(thread.id)}
				<input
					{@attach edit.input}
					{...edit.input_attrs()}
					onpointerdown={(event) => event.stopPropagation()}
					class="-mx-1 min-w-0 rounded-sm bg-muted px-1 text-heading text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
					aria-label={t('Cluster title')}
					maxlength={120}
				/>
			{:else}
				<div class="group flex min-w-0 items-start gap-1.5">
					<h2
						class="line-clamp-2 min-w-0 text-base leading-snug font-medium break-words text-foreground md:text-heading"
						title={thread.title}
					>
						<span class="mr-1.5 font-mono text-sm font-medium text-muted-foreground tabular-nums"
							>#{thread.number}</span
						><span>{thread.title}</span>
					</h2>
					<button
						type="button"
						class="grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:opacity-100"
						aria-label={t('Rename cluster')}
						title={t('Rename cluster')}
						disabled={busy}
						onclick={() => edit.begin(thread.id, 'imperative')}
					>
						<Icon name="lucide:pencil" class="size-3.5" />
					</button>
				</div>
			{/if}
		{/if}
	{/snippet}
	{#snippet actions()}
		{#if card !== null}
			{@const { thread, reports, subscribed } = card}
			<Button
				variant={subscribed ? 'secondary' : 'ghost'}
				class="h-8 px-2 text-xs"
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
				<CardHeading {thread} {reports} {links} {onNavigate} {t} />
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
				/>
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
											class="flex flex-wrap items-center justify-between gap-2 px-1 py-0.5 text-meta"
										>
											<Inline gap="xs" class="min-w-0">
												<Icon
													name={entry.kind === 'solved_by'
														? 'lucide:corner-down-right'
														: 'lucide:link-2'}
													class="size-3 shrink-0 text-muted-foreground"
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
													class="inline-flex cursor-pointer items-center gap-1 rounded border border-border/80 bg-muted/40 px-1.5 py-0.5 font-mono text-xs font-medium text-foreground hover:bg-accent"
												>
													#{entry.number}
													<span class="max-w-40 truncate font-sans font-normal text-muted-foreground"
														>{entry.title}</span
													>
												</button>
											</Inline>
											<span class="shrink-0 tabular-nums">{age(at, t)}</span>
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
