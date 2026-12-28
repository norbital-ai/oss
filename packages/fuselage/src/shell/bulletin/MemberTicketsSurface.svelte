<!--
@component
The Bulletin of a workspace member: strictly tickets they created or were @-mentioned into, with shared public
comments, @mentions, #ticket references, and subscription controls. Norbius threads and admin actions stay hidden.
-->
<script lang="ts">
	import {
		Badge,
		Button,
		Dialog,
		EmptyState,
		Icon,
		initials,
		Spinner,
		TableSkeleton,
		Textarea
	} from '@norbital-ai/ui';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { fork } from '@norbital-ai/ui/effect';
	import { Bound, Cluster, Inline, Stack } from '@norbital-ai/ui/layout';
	import { Effect } from 'effect';
	import type { Snippet } from 'svelte';
	import {
		cardPath,
		type BulletinMentionsResponse,
		type MemberTicketDetail,
		type MemberTicketSummary
	} from '../../protocol/bulletin.ts';
	import type { BulletinApi } from './api.ts';
	import { Cards, Write } from './cards.svelte.ts';
	import CardSheet from './CardSheet.svelte';
	import CommentText from './CommentText.svelte';
	import Composer from './Composer.svelte';
	import { age, KIND, STATUS, TICKET_STATUS } from './labels.ts';
	import Segments from './Segments.svelte';
	import Waiting from './Waiting.svelte';

	let {
		api,
		header,
		t,
		path,
		onNavigate,
		eventsUrl
	}: {
		api: BulletinApi;
		header: Snippet<[description: string, actions?: Snippet]>;
		t: (key: string) => string;
		path: string;
		onNavigate: (href: string) => void;
		eventsUrl: string | undefined;
	} = $props();

	const segments = $derived(path.split('/').filter(Boolean));
	const openId = $derived(
		segments.length === 0 || segments[0] === 'tickets' ? null : (segments[0] ?? null)
	);
	const cards = new Cards<readonly MemberTicketSummary[], MemberTicketDetail>({
		list: () => api.tickets().pipe(Effect.map(({ tickets }) => tickets)),
		card: (id) => api.ticket(id),
		open: () => openId
	});
	const byTab = $derived(
		Object.groupBy(cards.list.status === 'ready' ? cards.list.data : [], ({ status }) =>
			TICKET_STATUS[status].closed ? 'closed' : 'open'
		)
	);
	let localTab = $state<'open' | 'closed'>('open');
	const tab = $derived<'open' | 'closed'>(
		segments[0] === 'tickets'
			? segments[1] === 'closed'
				? 'closed'
				: 'open'
			: localTab
	);
	const chooseTab = (next: 'open' | 'closed') => {
		localTab = next;
		onNavigate(`/workspace/bulletin/tickets/${next}`);
	};
	const opened = $derived(cards.sheet.status === 'ready' ? cards.sheet.data : null);

	let mentions = $state.raw<BulletinMentionsResponse | null>(null);
	watch(
		() => openId,
		(id) => {
			if (id === null) return;
			fork(
				api.ticketMentions().pipe(
					Effect.tap((data) =>
						Effect.sync(() => {
							mentions = data;
						})
					),
					Effect.tapError((error) => Effect.logWarning('Failed to load mention targets', error)),
					Effect.ignore
				)
			);
		}
	);

	const write = new Write();
	let draft = $state('');
	watch(
		() => openId,
		() => {
			draft = '';
			write.clear();
		}
	);
	const sendComment = (id: string, text: string, mentionedIds: readonly string[]) =>
		write.run(api.commentTicket(id, text, mentionedIds), (ticket) => {
			if (openId === id) draft = '';
			cards.show(id, ticket);
			return cards.readList;
		});
	const toggleSubscription = (id: string, subscribed: boolean) =>
		write.run(api.subscribeTicket(id, subscribed), (ticket) => {
			cards.show(id, ticket);
			return Effect.void;
		});

	// `?new=1&draft=…`: the Tour and the shell open a request already begun
	const begun = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
	const create = new Write();
	let creating = $state(begun.get('new') === '1');
	let request = $state(begun.get('draft') ?? '');
	const sendRequest = (text: string) =>
		create.run(api.createTicket({ text }), ({ id }) => {
			creating = false;
			localTab = 'open';
			return Effect.andThen(
				cards.readList,
				Effect.sync(() => onNavigate(cardPath(id)))
			);
		});
</script>

<span hidden {@attach cards.live(eventsUrl, Effect.void)}></span>

<Stack
	gap="none"
	size="fill"
	class="h-full min-h-0 flex-1 bg-background text-foreground"
	data-member-bulletin
>
	{@render header(t('Track your requests and feedback, and collaborate in comments.'))}
	<Bound size="fill" inset class="flex flex-col gap-4 overflow-y-auto">
		<div class="flex w-full max-w-4xl flex-wrap items-center justify-between gap-3">
			<Segments
				tabs
				label={t('Ticket status')}
				options={[
					{
						label: t('Open'),
						count: byTab.open?.length ?? 0,
						chosen: tab === 'open',
						choose: () => chooseTab('open')
					},
					{
						label: t('Closed'),
						count: byTab.closed?.length ?? 0,
						chosen: tab === 'closed',
						choose: () => chooseTab('closed')
					}
				]}
			/>
			<Button
				variant="brand"
				onclick={() => {
					request = '';
					create.clear();
					creating = true;
				}}
			>
				<Icon name="lucide:plus" class="size-3.5" />{t('New request')}
			</Button>
		</div>
		{#if cards.list.status === 'ready'}
			{@const shown = byTab[tab] ?? []}
			{#if shown.length === 0}
				<EmptyState
					icon="inbox"
					title={tab === 'open' ? t('No open tickets') : t('No closed tickets')}
					hint={tab === 'open'
						? t('Tickets you create or are @mentioned on appear here.')
						: t('Completed or closed tickets appear here.')}
					size="fill"
				/>
			{:else}
				<ul class="flex w-full max-w-4xl flex-col gap-2" aria-label={t('Your tickets')}>
					{#each shown as ticket (ticket.id)}
						{@const status = TICKET_STATUS[ticket.status]}
						<li>
							<button
								type="button"
								data-member-ticket={ticket.id}
								onclick={() => onNavigate(cardPath(ticket.id))}
								class={[
									'group flex w-full flex-col gap-2 rounded-md border bg-card px-4 py-3.5 text-left transition-colors hover:border-foreground/20 hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
									ticket.status === 'answered' ? 'border-warning/50' : 'border-border'
								]}
							>
								<div class="flex flex-wrap items-start justify-between gap-2">
									<p
										class="min-w-0 flex-1 text-sm font-medium text-foreground group-hover:text-foreground"
									>
										<span class="mr-1.5 font-mono text-xs text-muted-foreground tabular-nums"
											>#{ticket.number}</span
										>
										<span>{ticket.title}</span>
									</p>
									<Cluster gap="xs" class="shrink-0">
										<Badge variant={status.variant}>{t(status.label)}</Badge>
										<span class="text-meta tabular-nums">{age(ticket.updated_at, t)}</span>
									</Cluster>
								</div>
								{#if ticket.last_reply !== null}
									<p class="line-clamp-2 text-xs text-muted-foreground">
										<span class="font-medium text-foreground">
											{ticket.last_reply.author ??
												t(ticket.last_reply.by === 'administrator' ? 'Administrator' : 'You')}:
										</span>
										{ticket.last_reply.text}
									</p>
								{:else if ticket.text !== ticket.title}
									<p class="line-clamp-2 text-xs text-muted-foreground">{ticket.text}</p>
								{/if}
							</button>
						</li>
					{/each}
				</ul>
			{/if}
		{:else}
			<Waiting of={cards.list} fill {t}>
				<div class="w-full max-w-4xl"><TableSkeleton /></div>
			</Waiting>
		{/if}
	</Bound>
</Stack>

<CardSheet
	sheet={cards.sheet}
	memory="workspace-member-ticket-sheet"
	title={opened ? `#${opened.ticket.number} ${opened.ticket.title}` : t('Ticket details')}
	marks={opened === null ? [] : [KIND[opened.ticket.kind], TICKET_STATUS[opened.ticket.status]]}
	onClose={() => onNavigate(`/workspace/bulletin/tickets/${tab}`)}
	{t}
>
	{#snippet actions()}
		{#if opened !== null}
			{@const { ticket, subscribed } = opened}
			<Button
				variant={subscribed ? 'secondary' : 'ghost'}
				class="h-7 px-2 text-xs"
				disabled={write.busy}
				aria-pressed={subscribed}
				aria-label={t(subscribed ? 'Unsubscribe from updates' : 'Subscribe to updates')}
				hint={t(subscribed ? 'Subscribed · click to mute updates' : 'Subscribe to updates')}
				onclick={() => toggleSubscription(ticket.id, !subscribed)}
			>
				<Icon name={subscribed ? 'lucide:bell-ring' : 'lucide:bell-off'} class="size-3.5" />
				<span class="hidden sm:inline">{t(subscribed ? 'Subscribed' : 'Subscribe')}</span>
			</Button>
		{/if}
	{/snippet}
	{#snippet footer()}
		{#if opened !== null}
			{@const { ticket } = opened}
			{#if TICKET_STATUS[ticket.status].closed}
				<p class="text-xs text-muted-foreground">{t('This ticket is closed.')}</p>
			{:else}
				<Composer
					bind:value={draft}
					label={t('Comments')}
					placeholder={t('Write a comment… Use @ to mention people or # to link tickets')}
					{mentions}
					{t}
					busy={write.busy}
					onSend={(text, mentionedIds) => sendComment(ticket.id, text, mentionedIds)}
				>
					{#snippet children(off)}
						{#if write.problem !== null}
							<p role="alert" class="text-xs text-destructive">{write.problem}</p>
						{/if}
						<div class="flex items-center justify-between gap-2">
							<Inline gap="xs" class="text-meta">
								<Icon name="lucide:at-sign" class="size-3 shrink-0" />
								<span>{t('Notifies creator, @mentioned people and subscribers.')}</span>
							</Inline>
							<Button type="submit" variant="brand" disabled={off}>
								{#if write.busy}<Spinner class="size-3.5" />{/if}
								{t('Add comment')}
							</Button>
						</div>
					{/snippet}
				</Composer>
			{/if}
		{/if}
	{/snippet}
	{#snippet children()}
		{#if opened !== null}
			{@const { ticket, reports, messages, links } = opened}
			<Stack gap="md">
				<Stack gap="xs">
					<h2 class="text-heading break-words text-foreground">
						<span class="mr-1.5 font-mono text-sm font-medium text-muted-foreground tabular-nums"
							>#{ticket.number}</span
						>
						<span>{ticket.title}</span>
					</h2>
					{#if reports.length > 0}
						<Stack gap="xs">
							{#each reports as report (report.id)}
								<div class="rounded-md border border-border bg-muted/20 p-3 text-sm">
									<div class="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
										<span class="font-medium text-foreground">{report.by ?? t('Member')}</span>
										<span class="tabular-nums">{age(report.created_at, t)}</span>
									</div>
									<p class="break-words whitespace-pre-wrap text-foreground">{report.text}</p>
								</div>
							{/each}
						</Stack>
					{/if}
					{#if links.length > 0}
						<Cluster gap="xs" class="pt-0.5">
							{#each links as link (`${link.kind}:${link.direction}:${link.id}`)}
								{@const st = STATUS[link.status]}
								<button
									type="button"
									onclick={() => onNavigate(cardPath(link.id))}
									class="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-xs text-foreground transition-colors hover:border-foreground/30 hover:bg-accent"
								>
									<Icon
										name={link.kind === 'solved_by' ? 'lucide:corner-down-right' : 'lucide:link-2'}
										class="size-3 shrink-0 text-muted-foreground"
									/>
									<span class="shrink-0 font-mono font-medium">#{link.number}</span>
									<span class="max-w-44 truncate">{link.title}</span>
									<Badge variant={st.variant} class="shrink-0">{t(st.label)}</Badge>
								</button>
							{/each}
						</Cluster>
					{/if}
					{#if ticket.status === 'working'}
						<p class="rounded-md border border-info/40 bg-info/5 px-3 py-2 text-xs text-foreground">
							{t('This ticket is being worked on. You will be notified when there is an update.')}
						</p>
					{/if}
				</Stack>
				<Stack gap="xs">
					<h3 class="text-xs font-medium text-muted-foreground">{t('Comments')}</h3>
					{#if messages.length === 0}
						<p class="rounded-md border border-dashed border-border py-5 text-center text-meta">
							{t('No comments yet. Mention someone with @ or reference a ticket with #.')}
						</p>
					{:else}
						<ol class="flex flex-col gap-2.5" aria-label={t('Comments')}>
							{#each messages as { id, by, author, at, text, mentions: mRefs, refs: tRefs } (id)}
								{@const label = author ?? t(by === 'administrator' ? 'Administrator' : 'You')}
								<li class="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3">
									<div class="flex items-center justify-between gap-2 text-xs">
										<Inline gap="xs" class="min-w-0 font-medium text-foreground">
											<span
												class="grid size-5 shrink-0 place-items-center rounded-full border border-border bg-background text-tiny font-medium text-muted-foreground"
												aria-hidden="true"
											>
												{initials(label, 1) || '?'}
											</span>
											<span class="truncate">{label}</span>
										</Inline>
										<span class="shrink-0 text-meta tabular-nums">{age(at, t)}</span>
									</div>
									<CommentText
										class="pl-7"
										{text}
										mentions={mRefs ?? []}
										refs={tRefs ?? []}
										{onNavigate}
									/>
								</li>
							{/each}
						</ol>
					{/if}
				</Stack>
			</Stack>
		{/if}
	{/snippet}
</CardSheet>

<Dialog.Root bind:open={creating}>
	<Dialog.Content class="max-w-md">
		<Dialog.Header>
			<Dialog.Title>{t('New request')}</Dialog.Title>
			<Dialog.Description>
				{t(
					"Describe what you need or what could be better. It goes straight to your workspace's administrators."
				)}
			</Dialog.Description>
		</Dialog.Header>
		<form
			onsubmit={(event) => {
				event.preventDefault();
				const text = request.trim();
				if (text !== '') sendRequest(text);
			}}
		>
			<Stack gap="md">
				<Textarea
					rows={5}
					aria-label={t('Message')}
					placeholder={t('What do you need help with, or what could be better?')}
					bind:value={request}
				/>
				{#if create.problem !== null}
					<p role="alert" class="text-sm text-destructive">{create.problem}</p>
				{/if}
				<Dialog.Footer>
					<Button type="button" variant="ghost" onclick={() => (creating = false)}>
						{t('Cancel')}
					</Button>
					<Button type="submit" variant="brand" disabled={create.busy || request.trim() === ''}>
						{#if create.busy}<Spinner class="size-3.5" />{/if}
						{t('Send')}
					</Button>
				</Dialog.Footer>
			</Stack>
		</form>
	</Dialog.Content>
</Dialog.Root>
