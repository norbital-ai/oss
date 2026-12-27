<!--
@component
The Bulletin of a member: the tickets they sent, or Norbius sent for them, how far each is, and the public replies
between them and the workspace's administrators. What administrators say to each other or to an agent is never here.
-->
<script lang="ts">
	import {
		Badge,
		Button,
		Dialog,
		EmptyState,
		Icon,
		Spinner,
		TableSkeleton,
		Textarea
	} from '@norbital-ai/ui';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { Bound, Cluster, Inline, Stack } from '@norbital-ai/ui/layout';
	import { Effect } from 'effect';
	import type { Snippet } from 'svelte';
	import {
		cardPath,
		type MemberTicketDetail,
		type MemberTicketSummary
	} from '../../protocol/bulletin.ts';
	import type { BulletinApi } from './api.ts';
	import { Cards, Write } from './cards.svelte.ts';
	import CardSheet from './CardSheet.svelte';
	import Composer from './Composer.svelte';
	import { age, KIND, TICKET_STATUS } from './labels.ts';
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

	const reply = new Write();
	let answer = $state('');
	watch(
		() => openId,
		() => {
			answer = '';
			reply.clear();
		}
	);
	const sendReply = (id: string, text: string) =>
		reply.run(api.replyTicket(id, text), (ticket) => {
			if (openId === id) answer = '';
			cards.show(id, ticket);
			return cards.readList;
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
	{@render header(t('Track your requests and feedback, and reply to workspace administrators.'))}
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
						? t('Requests and feedback you send — or that Norbius raises for you — appear here.')
						: t('Completed or closed requests appear here.')}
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
										{ticket.title}
									</p>
									<Cluster gap="xs" class="shrink-0">
										<Badge variant={status.variant}>{t(status.label)}</Badge>
										<span class="text-meta tabular-nums">{age(ticket.updated_at, t)}</span>
									</Cluster>
								</div>
								{#if ticket.last_reply !== null}
									<p class="line-clamp-2 text-xs text-muted-foreground">
										<span class="font-medium text-foreground">
											{t(ticket.last_reply.by === 'administrator' ? 'Administrator' : 'You')}:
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
	title={opened?.ticket.title ?? t('Ticket details')}
	marks={opened === null ? [] : [KIND[opened.ticket.kind], TICKET_STATUS[opened.ticket.status]]}
	onClose={() => onNavigate(`/workspace/bulletin/tickets/${tab}`)}
	{t}
>
	{#snippet footer()}
		{#if opened !== null}
			{@const { ticket } = opened}
			{#if TICKET_STATUS[ticket.status].closed}
				<p class="text-xs text-muted-foreground">{t('This ticket is closed.')}</p>
			{:else}
				<Composer
					bind:value={answer}
					placeholder={t('Reply to the administrators…')}
					busy={reply.busy}
					onSend={(text) => sendReply(ticket.id, text)}
				>
					{#snippet children(off)}
						{#if reply.problem !== null}
							<p role="alert" class="text-xs text-destructive">{reply.problem}</p>
						{/if}
						<Inline justify="end" gap="xs">
							<Button type="submit" variant="brand" disabled={off}>
								{#if reply.busy}<Spinner class="size-3.5" />{/if}
								{t('Send reply')}
							</Button>
						</Inline>
					{/snippet}
				</Composer>
			{/if}
		{/if}
	{/snippet}
	{#snippet children()}
		{#if opened !== null}
			{@const { ticket, messages } = opened}
			<Stack gap="md">
				<Stack gap="xs">
					<h2 class="text-heading break-words text-foreground">{ticket.title}</h2>
					{#if ticket.status === 'answered'}
						<p
							class="rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs text-foreground"
						>
							{t('An administrator replied. You can reply below if you need to add more.')}
						</p>
					{:else if ticket.status === 'working'}
						<p class="rounded-md border border-info/40 bg-info/5 px-3 py-2 text-xs text-foreground">
							{t('This ticket is being worked on. You will be notified when there is an update.')}
						</p>
					{/if}
				</Stack>
				<ol class="flex flex-col gap-3" aria-label={t('Messages')}>
					{#each messages as { id, by, at, text } (id)}
						{@const administrator = by === 'administrator'}
						<li
							class={[
								'flex flex-col gap-1.5 rounded-md border p-3.5',
								administrator ? 'border-info/40 bg-info/5' : 'border-border bg-muted/20'
							]}
						>
							<div class="flex items-center justify-between gap-2 text-xs">
								<Inline gap="xs" class="font-medium text-foreground">
									<Icon
										name={administrator ? 'lucide:shield-check' : 'lucide:user-round'}
										class="size-3.5 text-muted-foreground"
									/>
									<span>{t(administrator ? 'Administrator' : 'You')}</span>
								</Inline>
								<span class="text-meta tabular-nums">{age(at, t)}</span>
							</div>
							<p class="text-sm break-words whitespace-pre-wrap text-foreground">{text}</p>
						</li>
					{/each}
				</ol>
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
