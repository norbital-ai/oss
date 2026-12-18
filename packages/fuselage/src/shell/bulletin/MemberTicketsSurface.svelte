<!--
	Member-scoped Bulletin surface (`/improvements` for non-admin workspace members):
	shows only tickets raised by this member (directly or via Norbius), their plain progress status,
	and a two-way public reply thread with workspace administrators. New tickets are auto-classified
	where supported; no steering, internal comments, or system issues are ever exposed here.
-->
<script lang="ts">
	import { attach, fork } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { Effect, Stream } from 'effect';
	import { studio_events } from '@norbital-ai/host-api';
	import {
		Badge,
		Button,
		Dialog,
		EmptyState,
		Icon,
		Sheet,
		Spinner,
		TableSkeleton,
		Textarea,
		type BadgeVariant
	} from '@norbital-ai/ui';
	import { AppHeader, Bound, Cluster, Inline, Stack } from '@norbital-ai/ui/layout';
	import { MediaQuery } from 'svelte/reactivity';
	import {
		cardPath,
		type MemberTicketDetail,
		type MemberTicketStatus,
		type MemberTicketSummary
	} from '../../protocol/bulletin.ts';
	import type { BulletinApi } from './api.ts';
	import { ageText } from './api.ts';
	import studioBanner from '../assets/banners/command-center.jpg';

	let {
		api,
		t,
		path,
		onNavigate,
		eventsUrl
	}: {
		api: BulletinApi;
		t: (key: string) => string;
		path: string;
		onNavigate: (href: string) => void;
		eventsUrl?: string | undefined;
	} = $props();

	type ListState =
		| { readonly status: 'loading' }
		| { readonly status: 'error'; readonly message: string }
		| { readonly status: 'ready'; readonly tickets: readonly MemberTicketSummary[] };

	type SheetState =
		| { readonly status: 'closed' }
		| { readonly status: 'loading'; readonly id: string }
		| { readonly status: 'error'; readonly id: string; readonly message: string }
		| { readonly status: 'ready'; readonly id: string; readonly detail: MemberTicketDetail };

	type SubmitState =
		| { readonly kind: 'idle' }
		| { readonly kind: 'sending' }
		| { readonly kind: 'error'; readonly message: string };

	let listState = $state<ListState>({ status: 'loading' });
	let sheet = $state<SheetState>({ status: 'closed' });
	let tab = $state<'open' | 'closed'>('open');
	let replyDraft = $state('');
	let replySubmit = $state<SubmitState>({ kind: 'idle' });
	let createOpen = $state(false);
	let createDraft = $state('');
	let createSubmit = $state<SubmitState>({ kind: 'idle' });

	const narrow = new MediaQuery('max-width: 47.999rem');
	const phone = $derived(narrow.current);
	const openTicketId = $derived.by(() => {
		const trimmed = path.replace(/^\/+|\/+$/g, '');
		if (trimmed === '') return null;
		return trimmed;
	});

	const STATUS_META: {
		readonly [k in MemberTicketStatus]: { readonly label: string; readonly variant: BadgeVariant };
	} = {
		received: { label: 'Received', variant: 'outline' },
		working: { label: 'In progress', variant: 'info' },
		answered: { label: 'Answered', variant: 'warning' },
		done: { label: 'Done', variant: 'success' },
		closed: { label: 'Closed', variant: 'outline' },
		platform: { label: 'Passed to the platform', variant: 'outline' }
	};

	const isClosedStatus = (status: MemberTicketStatus): boolean =>
		status === 'done' || status === 'closed' || status === 'platform';

	const tickets = $derived(listState.status === 'ready' ? listState.tickets : []);
	const openTickets = $derived(tickets.filter((item) => !isClosedStatus(item.status)));
	const closedTickets = $derived(tickets.filter((item) => isClosedStatus(item.status)));
	const shownTickets = $derived(tab === 'open' ? openTickets : closedTickets);
	const detail = $derived(sheet.status === 'ready' ? sheet.detail : null);
	const canReply = $derived(detail !== null && !isClosedStatus(detail.ticket.status));

	const loadList = () =>
		api.tickets().pipe(
			Effect.tap((next) =>
				Effect.sync(() => {
					listState = { status: 'ready', tickets: next.tickets };
				})
			),
			Effect.catch((cause) =>
				Effect.sync(() => {
					if (listState.status !== 'ready') listState = { status: 'error', message: cause.message };
				})
			)
		);

	const loadDetail = (id: string) =>
		Effect.gen(function* () {
			if (sheet.status !== 'ready' || sheet.id !== id) sheet = { status: 'loading', id };
			const res = yield* Effect.result(api.ticket(id));
			if (openTicketId !== id) return;
			sheet =
				res._tag === 'Success'
					? { status: 'ready', id, detail: res.success }
					: { status: 'error', id, message: res.failure.message };
		});

	const observe = attach(() =>
		loadList().pipe(
			Effect.andThen(
				eventsUrl === undefined || typeof EventSource === 'undefined'
					? Effect.void
					: studio_events(eventsUrl).pipe(
							Stream.runForEach((frame) => {
								if (frame.kind !== 'host' || frame.topic !== 'improvement') return Effect.void;
								return loadList().pipe(
									Effect.andThen(
										openTicketId !== null && (frame.id === undefined || frame.id === openTicketId)
											? loadDetail(openTicketId)
											: Effect.void
									)
								);
							})
						)
			),
			Effect.tapCause(Effect.logWarning),
			Effect.catch(() => Effect.void)
		)
	);

	// Support `/improvements?new=1&draft=...` deep link from Tour or shell triggers
	const checkQueryOpen = attach(() =>
		Effect.sync(() => {
			if (typeof location === 'undefined') return;
			const params = new URLSearchParams(location.search);
			if (params.get('new') === '1') {
				createDraft = params.get('draft') ?? '';
				createSubmit = { kind: 'idle' };
				createOpen = true;
			}
		})
	);

	watch(
		() => openTicketId,
		(id) => {
			replyDraft = '';
			replySubmit = { kind: 'idle' };
			if (id === null) {
				sheet = { status: 'closed' };
				return;
			}
			fork(loadDetail(id));
		}
	);

	function openCreate(): void {
		createDraft = '';
		createSubmit = { kind: 'idle' };
		createOpen = true;
	}

	function openTicket(id: string): void {
		onNavigate(cardPath(id));
	}

	function closeTicket(): void {
		if (openTicketId !== null) onNavigate('/improvements');
	}

	const sendReply = Effect.fn('MemberTickets.reply')(function* () {
		const id = openTicketId;
		const text = replyDraft.trim();
		if (id === null || text === '' || replySubmit.kind === 'sending') return;
		replySubmit = { kind: 'sending' };
		const res = yield* Effect.result(api.replyTicket(id, text));
		if (res._tag === 'Failure') {
			replySubmit = { kind: 'error', message: res.failure.message };
			return;
		}
		replyDraft = '';
		replySubmit = { kind: 'idle' };
		if (openTicketId === id) sheet = { status: 'ready', id, detail: res.success };
		yield* loadList();
	});

	const submitCreate = Effect.fn('MemberTickets.create')(function* () {
		const text = createDraft.trim();
		if (text === '' || createSubmit.kind === 'sending') return;
		createSubmit = { kind: 'sending' };
		const res = yield* Effect.result(api.createTicket({ text }));
		if (res._tag === 'Failure') {
			createSubmit = { kind: 'error', message: res.failure.message };
			return;
		}
		createOpen = false;
		createDraft = '';
		createSubmit = { kind: 'idle' };
		tab = 'open';
		yield* loadList();
		openTicket(res.success.id);
	});
</script>

<span hidden {@attach observe}></span>
<span hidden {@attach checkQueryOpen}></span>

<Stack
	gap="none"
	size="fill"
	class="h-full min-h-0 flex-1 bg-background text-foreground"
	data-member-bulletin
>
	{#if !phone}
		<AppHeader
			src={studioBanner}
			icon="lucide:message-square-text"
			title={t('Bulletin')}
			description={t('Track your requests and feedback, and reply to workspace administrators.')}
			class="md:h-24"
		/>
	{/if}

	<Bound size="fill" inset class="flex flex-col gap-4 overflow-y-auto">
		<div class="flex w-full max-w-4xl flex-wrap items-center justify-between gap-3">
			<div
				class="inline-flex h-8 items-center gap-0.5 rounded-md border border-border bg-muted/40 p-0.5 text-xs"
				role="tablist"
				aria-label={t('Ticket status')}
			>
				<button
					type="button"
					role="tab"
					aria-selected={tab === 'open'}
					class="inline-flex h-full items-center gap-1.5 rounded-badge px-2.5 font-medium transition-colors {tab ===
					'open'
						? 'bg-background text-foreground shadow-xs'
						: 'text-muted-foreground hover:text-foreground'}"
					onclick={() => (tab = 'open')}
				>
					<span>{t('Open')}</span>
					<span class="text-micro tabular-nums opacity-70">{openTickets.length}</span>
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={tab === 'closed'}
					class="inline-flex h-full items-center gap-1.5 rounded-badge px-2.5 font-medium transition-colors {tab ===
					'closed'
						? 'bg-background text-foreground shadow-xs'
						: 'text-muted-foreground hover:text-foreground'}"
					onclick={() => (tab = 'closed')}
				>
					<span>{t('Closed')}</span>
					<span class="text-micro tabular-nums opacity-70">{closedTickets.length}</span>
				</button>
			</div>

			<Button variant="brand" onclick={openCreate}>
				<Icon name="lucide:plus" class="size-3.5" />{t('New request')}
			</Button>
		</div>

		{#if listState.status === 'loading'}
			<div class="w-full max-w-4xl">
				<TableSkeleton />
			</div>
		{:else if listState.status === 'error'}
			<Stack gap="sm" align="center" justify="center" size="fill" class="p-6 text-center">
				<p role="alert" class="text-sm text-destructive">{listState.message}</p>
			</Stack>
		{:else if shownTickets.length === 0}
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
				{#each shownTickets as item (item.id)}
					{@const meta = STATUS_META[item.status]}
					<li>
						<button
							type="button"
							data-member-ticket={item.id}
							onclick={() => openTicket(item.id)}
							class="group flex w-full flex-col gap-2 rounded-md border bg-card px-4 py-3.5 text-left transition-colors hover:border-foreground/20 hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none {item.status ===
							'answered'
								? 'border-warning/50'
								: 'border-border'}"
						>
							<div class="flex flex-wrap items-start justify-between gap-2">
								<p
									class="min-w-0 flex-1 text-sm font-medium text-foreground group-hover:text-foreground"
								>
									{item.title}
								</p>
								<Cluster gap="xs" class="shrink-0">
									<Badge variant={meta.variant}>{t(meta.label)}</Badge>
									<span class="text-meta tabular-nums">{ageText(item.updated_at, Date.now(), t)}</span>
								</Cluster>
							</div>
							{#if item.last_reply !== null}
								<p class="line-clamp-2 text-xs text-muted-foreground">
									<span class="font-medium text-foreground">
										{t(item.last_reply.by === 'administrator' ? 'Administrator' : 'You')}:
									</span>
									{item.last_reply.text}
								</p>
							{:else if item.text !== item.title}
								<p class="line-clamp-2 text-xs text-muted-foreground">{item.text}</p>
							{/if}
						</button>
					</li>
				{/each}
			</ul>
		{/if}
	</Bound>
</Stack>

<Sheet
	open={sheet.status !== 'closed'}
	on_open_change={(next) => {
		if (!next) closeTicket();
	}}
	side="right"
	memory="workspace-member-ticket-sheet"
	title={detail?.ticket.title ?? t('Ticket details')}
>
	{#snippet header()}
		{#if detail !== null}
			{@const meta = STATUS_META[detail.ticket.status]}
			<Cluster gap="xs">
				<Badge variant="outline">
					{t(detail.ticket.kind === 'request' ? 'Request' : 'Feedback')}
				</Badge>
				<Badge variant={meta.variant}>{t(meta.label)}</Badge>
			</Cluster>
		{/if}
	{/snippet}

	{#snippet footer()}
		{#if canReply}
			<form
				class="flex w-full flex-col gap-2"
				onsubmit={(e) => {
					e.preventDefault();
					fork(sendReply());
				}}
			>
				<Textarea
					bind:value={replyDraft}
					rows={2}
					placeholder={t('Reply to the administrators…')}
					disabled={replySubmit.kind === 'sending'}
					onkeydown={(e) => {
						if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
							e.preventDefault();
							e.currentTarget.form?.requestSubmit();
						}
					}}
				/>
				{#if replySubmit.kind === 'error'}
					<p role="alert" class="text-xs text-destructive">{replySubmit.message}</p>
				{/if}
				<Inline justify="end" gap="xs">
					<Button
						type="submit"
						variant="brand"
						disabled={replySubmit.kind === 'sending' || replyDraft.trim() === ''}
					>
						{#if replySubmit.kind === 'sending'}<Spinner class="size-3.5" />{/if}
						{t('Send reply')}
					</Button>
				</Inline>
			</form>
		{:else if detail !== null}
			<p class="text-xs text-muted-foreground">{t('This ticket is closed.')}</p>
		{/if}
	{/snippet}

	{#if sheet.status === 'loading'}
		<Stack gap="sm" align="center" justify="center" class="py-12 text-muted-foreground">
			<Spinner class="size-5" />
			<p class="text-xs">{t('Loading…')}</p>
		</Stack>
	{:else if sheet.status === 'error'}
		<Stack gap="sm" align="center" justify="center" class="p-6 text-center">
			<p role="alert" class="text-sm text-destructive">{sheet.message}</p>
		</Stack>
	{:else if detail !== null}
		<Stack gap="md">
			<Stack gap="xs">
				<h2 class="text-heading break-words text-foreground">{detail.ticket.title}</h2>
				{#if detail.ticket.status === 'answered'}
					<p
						class="rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs text-foreground"
					>
						{t('An administrator replied. You can reply below if you need to add more.')}
					</p>
				{:else if detail.ticket.status === 'working'}
					<p class="rounded-md border border-info/40 bg-info/5 px-3 py-2 text-xs text-foreground">
						{t('This ticket is being worked on. You will be notified when there is an update.')}
					</p>
				{/if}
			</Stack>
			<ol class="flex flex-col gap-3" aria-label={t('Messages')}>
				{#each detail.messages as msg (msg.id)}
					<li
						class="flex flex-col gap-1.5 rounded-md border p-3.5 {msg.by === 'administrator'
							? 'border-info/40 bg-info/5'
							: 'border-border bg-muted/20'}"
					>
						<div class="flex items-center justify-between gap-2 text-xs">
							<Inline gap="xs" class="font-medium text-foreground">
								<Icon
									name={msg.by === 'administrator' ? 'lucide:shield-check' : 'lucide:user-round'}
									class="size-3.5 text-muted-foreground"
								/>
								<span>{t(msg.by === 'administrator' ? 'Administrator' : 'You')}</span>
							</Inline>
							<span class="text-meta tabular-nums">{ageText(msg.at, Date.now(), t)}</span>
						</div>
						<p class="text-sm break-words whitespace-pre-wrap text-foreground">{msg.text}</p>
					</li>
				{/each}
			</ol>
		</Stack>
	{/if}
</Sheet>

<Dialog.Root
	open={createOpen}
	on_open_change={(next) => {
		if (!next) createOpen = false;
	}}
>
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
			onsubmit={(e) => {
				e.preventDefault();
				fork(submitCreate());
			}}
		>
			<Stack gap="md">
				<Textarea
					rows={5}
					aria-label={t('Message')}
					placeholder={t('What do you need help with, or what could be better?')}
					bind:value={createDraft}
				/>
				{#if createSubmit.kind === 'error'}
					<p role="alert" class="text-sm text-destructive">{createSubmit.message}</p>
				{/if}
				<Dialog.Footer>
					<Button type="button" variant="ghost" onclick={() => (createOpen = false)}>
						{t('Cancel')}
					</Button>
					<Button
						type="submit"
						variant="brand"
						disabled={createSubmit.kind === 'sending' || createDraft.trim() === ''}
					>
						{#if createSubmit.kind === 'sending'}<Spinner class="size-3.5" />{/if}
						{t('Send')}
					</Button>
				</Dialog.Footer>
			</Stack>
		</form>
	</Dialog.Content>
</Dialog.Root>
