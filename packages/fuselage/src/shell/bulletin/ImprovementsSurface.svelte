<!--
@component
The Bulletin of an administrator: every card on the board, and the open one in its sheet.
-->
<script lang="ts">
	import { Icon, ScopeBar, TableSkeleton, type UiContext } from '@norbital-ai/ui';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { fork } from '@norbital-ai/ui/effect';
	import { Bound, Inline, Stack } from '@norbital-ai/ui/layout';
	import { Effect, Stream } from 'effect';
	import type { Snippet } from 'svelte';
	import {
		cardPath,
		type BulletinMentionsResponse,
		type ImprovementConfig,
		type ImprovementDetailResponse,
		type ImprovementsBoardResponse,
		type TicketOrigin
	} from '../../protocol/bulletin.ts';
	import type { BulletinApi } from './api.ts';
	import AutoFix from './AutoFix.svelte';
	import type { ActOnCard, PendingConfirms } from './card.ts';
	import { Cards, Write } from './cards.svelte.ts';
	import ImprovementBoard from './ImprovementBoard.svelte';
	import ImprovementSheet from './ImprovementSheet.svelte';
	import Segments from './Segments.svelte';
	import Waiting from './Waiting.svelte';

	let {
		ctx,
		api,
		header,
		t,
		path,
		onNavigate,
		eventsUrl,
		onConversation
	}: {
		ctx: UiContext;
		api: BulletinApi;
		header: Snippet<[description: string, actions?: Snippet]>;
		t: (key: string) => string;
		path: string;
		onNavigate: (href: string) => void;
		eventsUrl: string | undefined;
		onConversation: ((id: string) => void) | null;
	} = $props();

	const segments = $derived(path.split('/').filter(Boolean));
	const openId = $derived(
		segments.length === 0 || segments[0] === 'board' ? null : (segments[0] ?? null)
	);
	const initialTab = $derived<'thread' | 'comments' | undefined>(
		segments[1] === 'comments' ? 'comments' : segments[1] === 'thread' ? 'thread' : undefined
	);
	const cards = new Cards<ImprovementsBoardResponse, ImprovementDetailResponse>({
		list: () => api.improvements(),
		card: (id) => api.improvement(id),
		open: () => openId
	});
	const write = new Write();
	const board = $derived(cards.list.status === 'ready' ? cards.list.data : null);
	const problem = $derived(write.problem ?? cards.problem);
	let origin = $state<TicketOrigin | 'all'>('all');

	/** A workspace no host tells of changes is read again while an agent works, or the open card waits. */
	const poll = Stream.runForEach(Stream.tick('4 seconds'), () =>
		Effect.gen(function* () {
			const moving = board?.threads.some(
				({ id, status }) => status === 'working' || (status === 'blocked' && id === openId)
			);
			if (write.busy || !moving) return;
			yield* cards.readList;
			if (!write.busy) yield* cards.readOpen();
		})
	);

	const act: ActOnCard = (work) => {
		const id = openId;
		if (id === null) return;
		write.run(work(id), (card) => {
			if (card !== null) cards.show(id, card);
			return cards.readList;
		});
	};
	const save = (patch: Partial<ImprovementConfig>, saved?: () => void) =>
		write.run(api.setImprovementConfig(patch), (config) => {
			if (board !== null) cards.list = { status: 'ready', data: { ...board, config } };
			saved?.();
			return cards.readList;
		});

	const thread = $derived(cards.sheet.status === 'ready' ? cards.sheet.data.thread : null);
	let mentions = $state.raw<BulletinMentionsResponse>({ people: [], tickets: [] });
	watch(
		() => openId,
		(id) => {
			if (id === null) return;
			fork(
				api.improvementMentions().pipe(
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
	let confirms = $state.raw<PendingConfirms>({ status: 'idle' });
	const readConfirms = Effect.fn('Bulletin.readConfirms')(function* (conversation: string) {
		const read = yield* Effect.result(api.readPendingConfirms(conversation));
		if (read._tag === 'Failure')
			yield* Effect.logWarning('Failed to load pending confirmations', read.failure);
		if (thread?.conversation !== conversation) return;
		confirms =
			read._tag === 'Success'
				? { status: 'ready', items: read.success }
				: { status: 'error', message: read.failure.message };
	});
	// each time the open card is read, so are the writes its agent waits to be allowed
	watch(
		() => thread,
		(now, before) => {
			const conversation = now?.conversation ?? null;
			if (conversation === null || now?.id !== before?.id) confirms = { status: 'idle' };
			if (conversation !== null) fork(readConfirms(conversation));
		}
	);
</script>

<span hidden {@attach cards.live(eventsUrl, poll)}></span>

{#snippet alert()}
	{#if problem !== null}
		<Inline
			role="alert"
			gap="xs"
			class="max-w-[24rem] rounded-md border border-destructive/40 bg-background/90 px-2.5 py-1 text-xs text-destructive"
		>
			<Icon name="lucide:circle-alert" class="size-3.5 shrink-0" />
			<span class="min-w-0 truncate" title={problem}>{problem}</span>
		</Inline>
	{/if}
{/snippet}

{#snippet originSegments()}
	<Segments
		label={t('Filter by source')}
		options={(
			[
				['all', 'All'],
				['ticket', 'Tickets'],
				['system', 'System']
			] as const
		).map(([from, label]) => ({
			label: t(label),
			chosen: origin === from,
			choose: () => (origin = from)
		}))}
	/>
{/snippet}

{#snippet controls()}
	{#if board?.config && eventsUrl !== undefined}
		<div class="flex min-w-0 flex-1 flex-nowrap items-center justify-end gap-1.5">
			<ScopeBar
				label={t('Filter by source')}
				items={[
					{
						key: 'origin',
						label: t('Filter by source'),
						active: origin !== 'all',
						snippet: originSegments
					}
				]}
			/>
			<AutoFix {board} config={board.config} busy={write.busy} {save} {t} />
		</div>
	{/if}
{/snippet}

<Stack gap="none" size="fill" class="bg-background">
	{@render header(t('Track feedback and requests from your workspace.'), alert)}
	<Bound size="fill" inset data-improvement-board>
		{#if cards.list.status === 'ready'}
			<ImprovementBoard
				{ctx}
				threads={cards.list.data.threads.filter(
					(card) => origin === 'all' || card.origin === origin
				)}
				trailing={controls}
				onOpen={(id) => onNavigate(cardPath(id))}
				{t}
			/>
		{:else}
			<Waiting of={cards.list} fill {t}><TableSkeleton /></Waiting>
		{/if}
	</Bound>
</Stack>

<ImprovementSheet
	{ctx}
	{api}
	sheet={cards.sheet}
	{initialTab}
	{confirms}
	{mentions}
	hosted={eventsUrl !== undefined}
	others={board?.threads ?? []}
	busy={write.busy}
	{problem}
	{act}
	{onNavigate}
	{onConversation}
	{t}
/>
