<!--
	The right-hand sheet of an Improvement card:
	- Header summary with inline-editable title and clamped, expandable description.
	- Top tab strip switching cleanly between the main Norbius conversation thread (`Norbius thread`)
	  and the internal `Team comments` section (chronological, oldest first).
	- Pinned sheet footer holding the active tab's composer and the card's lifecycle actions.
	  Team comments never enter Norbius's thread or notify reporters.
-->
<script lang="ts">
	import {
		Badge,
		Button,
		Combobox,
		Icon,
		Popover,
		Sheet,
		Spinner,
		StructuredData,
		TabStrip,
		Textarea,
		type BadgeVariant,
		type UiContext
	} from '@norbital-ai/ui';
	import { create_inline_edit, watch } from '@norbital-ai/ui/behaviors';
	import { Cluster, Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import type {
		Entry,
		Outcome,
		SignalKind,
		Status,
		ThreadSummary
	} from '../../protocol/bulletin.ts';
	import { ageText, type PendingConfirmsState, type ThreadSheetState } from './api.ts';
	import StructuredQuestions from './StructuredQuestions.svelte';

	let {
		ctx,
		sheet,
		error = null,
		pendingConfirms = { status: 'idle' },
		busy,
		hosted,
		otherThreads,
		onClose,
		onRename,
		onSteer,
		onReply,
		onComment,
		onAssign,
		onConfirm,
		onDone,
		onPause,
		onDismiss,
		onReopen,
		onSplit,
		onMergeInto,
		onFoundry,
		onConversation,
		t
	}: {
		ctx?: UiContext | undefined;
		sheet: ThreadSheetState;
		error?: string | null;
		pendingConfirms?: PendingConfirmsState;
		busy: boolean;
		hosted: boolean;
		otherThreads: readonly ThreadSummary[];
		onClose: () => void;
		onRename: (title: string) => void;
		onSteer: (text: string) => void;
		onReply: (text: string) => void;
		onComment: (text: string) => void;
		onAssign: () => void;
		onConfirm: (messageId: string, approve: boolean) => void;
		onDone: () => void;
		onPause: () => void;
		onDismiss: () => void;
		onReopen: () => void;
		onSplit: (reportId: string) => void;
		onMergeInto: (targetId: string) => void;
		onFoundry: (changeId: string) => void;
		onConversation: ((id: string) => void) | null;
		t: (key: string) => string;
	} = $props();

	type SheetTab = 'thread' | 'comments';
	type ThreadChannel = 'reply' | 'steer';

	let activeTab = $state<SheetTab>('thread');
	const drafts = $state({ reply: '', steer: '' });
	let commentDraft = $state('');
	let chosenChannel = $state<ThreadChannel | null>(null);
	let mergeTarget = $state('');
	let merging = $state(false);
	let reportsOpen = $state(false);
	let descriptionExpanded = $state(false);

	const open = $derived(sheet.status !== 'closed');
	const activeThreadId = $derived(sheet.status === 'closed' ? null : sheet.id);
	const detail = $derived(sheet.status === 'ready' ? sheet.detail : null);
	watch(
		() => activeThreadId,
		() => {
			activeTab = 'thread';
			drafts.reply = '';
			drafts.steer = '';
			commentDraft = '';
			chosenChannel = null;
			mergeTarget = '';
			merging = false;
			reportsOpen = false;
			descriptionExpanded = false;
		}
	);

	const thread = $derived(detail?.thread ?? null);
	const reports = $derived(detail?.reports ?? []);
	const timeline = $derived(detail?.timeline ?? []);
	/** Main conversation thread: Norbius work, steering, requester replies, and lifecycle — never team comments. */
	const conversation = $derived(
		timeline.filter((ev) => ev.entry._tag !== 'Signal' && ev.entry._tag !== 'Comment')
	);
	/** Internal admin discussion in chronological order (oldest first); strictly isolated from the main thread. */
	const comments = $derived(
		timeline
			.filter((ev) => ev.entry._tag === 'Comment')
			.toSorted((a, b) => a.at.localeCompare(b.at))
	);

	const closed = $derived(
		thread !== null &&
			(thread.status === 'merged' ||
				thread.status === 'done' ||
				thread.status === 'dismissed' ||
				thread.status === 'platform')
	);
	const isTicket = $derived(thread !== null && thread.origin === 'ticket');
	const canReply = $derived(!closed && isTicket && thread !== null && thread.reporters > 0);
	const canSteer = $derived(!closed && thread !== null && thread.status !== 'open');
	const defaultChannel = $derived<ThreadChannel | null>(
		canSteer ? 'steer' : canReply ? 'reply' : null
	);
	const lastReport = $derived(conversation.findLast((ev) => ev.entry._tag === 'Report')?.entry);
	const mergeRequested = $derived(
		hosted &&
			thread?.status === 'blocked' &&
			thread.change_id !== null &&
			lastReport?._tag === 'Report' &&
			lastReport.outcome === 'merge'
	);
	const activeChannel = $derived<ThreadChannel | null>(
		chosenChannel === 'reply' && canReply
			? 'reply'
			: chosenChannel === 'steer' && canSteer
				? 'steer'
				: defaultChannel
	);

	const confirmItems = $derived(pendingConfirms.status === 'ready' ? pendingConfirms.items : []);
	const confirmError = $derived(
		pendingConfirms.status === 'error' ? pendingConfirms.message : null
	);
	const structuredCtx = $derived<UiContext>(ctx ?? { ui: { kinds: {} } });

	const tabs = $derived([
		{
			name: 'thread',
			title: t('Norbius thread'),
			icon: 'lucide:bot',
			...(confirmItems.length > 0 ? { icon_class: 'text-warning' } : {}),
			...(conversation.length + confirmItems.length > 0
				? { count: conversation.length + confirmItems.length }
				: {})
		},
		{
			name: 'comments',
			title: t('Team comments'),
			icon: 'lucide:lock',
			...(comments.length > 0 ? { count: comments.length } : {})
		}
	]);

	const STATUS_META: { readonly [k in Status]: { label: string; variant: BadgeVariant } } = {
		open: { label: 'Open', variant: 'outline' },
		working: { label: 'Agent working', variant: 'info' },
		blocked: { label: 'Needs you', variant: 'warning' },
		merged: { label: 'Merged', variant: 'brand' },
		done: { label: 'Done', variant: 'success' },
		platform: { label: 'Platform fault', variant: 'outline' },
		dismissed: { label: 'Dismissed', variant: 'outline' }
	};
	const KIND_LABEL: { readonly [k in SignalKind]: string } = {
		feedback: 'Feedback',
		request: 'Request',
		failure: 'Failure',
		upgrade: 'Fuselage update'
	};

	const titleEdit = create_inline_edit({
		value: () => thread?.title ?? '',
		disabled: () => busy || thread === null,
		commit: (_id, text) => {
			const next = text.trim();
			if (thread !== null && next !== '' && next !== thread.title) onRename(next);
		}
	});

	const ENTRY_ICON: { readonly [k in Exclude<Entry['_tag'], 'Signal' | 'Comment'>]: string } = {
		Note: 'lucide:reply',
		MemberReply: 'lucide:message-circle',
		Steer: 'lucide:navigation',
		Report: 'lucide:bot',
		Lifecycle: 'lucide:activity'
	};
	const OUTCOME_LABEL: { readonly [k in Outcome]: string } = {
		merge: 'Merge requested',
		done: 'Done',
		question: 'Question',
		platform: 'Platform fault',
		no_fault: 'No fault found'
	};
	const initialOf = (actor: string): string => actor.trim().charAt(0).toUpperCase() || '?';

	const threadPlaceholder = $derived(
		activeChannel === 'reply'
			? t('Reply to whoever asked; they are notified…')
			: thread?.status === 'working'
				? t('Interject & steer the running agent (delivered on its next step)…')
				: mergeRequested
					? t('Request changes on this fix and wake the agent…')
					: t('Answer the agent’s question to resume work…')
	);
	const threadSubmitLabel = $derived(
		activeChannel === 'reply'
			? t('Send reply')
			: thread?.status === 'working'
				? t('Interject now')
				: mergeRequested
					? t('Request changes')
					: t('Answer & resume')
	);

	const activeQuestionEventId = $derived.by(() => {
		if (!thread || thread.status !== 'blocked') return null;
		for (let i = conversation.length - 1; i >= 0; i--) {
			const ev = conversation[i];
			if (!ev) continue;
			if (ev.entry._tag === 'Steer') return null;
			if (
				ev.entry._tag === 'Report' &&
				ev.entry.outcome === 'question' &&
				ev.entry.questions &&
				ev.entry.questions.length > 0
			) {
				return ev.id;
			}
		}
		return null;
	});

	const hasFooter = $derived(thread !== null);
	const emptyConversation = $derived(conversation.length === 0 && confirmItems.length === 0);

	function submitThread(event: SubmitEvent): void {
		event.preventDefault();
		if (busy || activeChannel === null) return;
		const text = drafts[activeChannel].trim();
		if (!text) return;
		drafts[activeChannel] = '';
		if (activeChannel === 'reply') onReply(text);
		else onSteer(text);
	}

	function submitComment(event: SubmitEvent): void {
		event.preventDefault();
		const text = commentDraft.trim();
		if (text === '' || busy) return;
		onComment(text);
		commentDraft = '';
	}

	const mergeOptions = $derived(
		(hosted ? otherThreads : [])
			.filter((o) => o.id !== thread?.id && o.status !== 'dismissed')
			.map((o) => ({
				value: o.id,
				label: `${o.title} (${t(STATUS_META[o.status]?.label ?? o.status)})`
			}))
	);
</script>

{#snippet groupedReports()}
	<Inline justify="between" gap="sm" class="border-b border-border px-3 py-2">
		<h3 class="text-sm font-medium text-foreground">{t('Grouped reports')}</h3>
		{#if mergeOptions.length > 0 && !closed}
			<Button variant="ghost" onclick={() => (merging = !merging)}>
				<Icon name="lucide:git-merge" class="size-3.5" />{t('Merge into…')}
			</Button>
		{/if}
	</Inline>
	{#if merging}
		<Inline gap="sm" class="border-b border-border px-3 py-2">
			<Combobox
				class="min-w-0 flex-1"
				aria-label={t('Merge into cluster')}
				searchable
				placeholder={t('Pick target cluster…')}
				options={mergeOptions}
				value={mergeTarget}
				on_change={(v) => (mergeTarget = v ?? '')}
			/>
			<Button
				disabled={busy || mergeTarget === ''}
				onclick={() => {
					onMergeInto(mergeTarget);
					merging = false;
					mergeTarget = '';
				}}
			>
				{t('Merge')}
			</Button>
		</Inline>
	{/if}
	<Scroll name={t('Grouped reports')} max="standard">
		<ul class="divide-y divide-border">
			{#each reports as rep (rep.id)}
				<li class="flex flex-col gap-1 px-3 py-2">
					<div class="flex min-h-6 items-center justify-between gap-2">
						<span class="min-w-0 truncate text-meta">
							<span class="font-medium text-foreground">{rep.by ?? t('System')}</span>
							{#if rep.route !== null}
								· <code class="font-mono">{rep.route}</code>
							{/if}
							· {ageText(rep.created_at, Date.now(), t)}
						</span>
						{#if reports.length > 1 && !closed}
							<Button
								variant="ghost"
								class="h-6 px-2"
								disabled={busy}
								onclick={() => onSplit(rep.id)}
							>
								{t('Split')}
							</Button>
						{/if}
					</div>
					<p class="text-sm break-words whitespace-pre-wrap text-foreground">{rep.text}</p>
					{#if rep.files.length > 0}
						<span class="text-meta">
							<Icon name="lucide:paperclip" class="mr-1 inline size-3" />
							{rep.files.length}
							{t(rep.files.length === 1 ? 'attachment' : 'attachments')}
						</span>
					{/if}
				</li>
			{:else}
				<li class="px-3 py-2 text-meta">{t('No individual reports recorded.')}</li>
			{/each}
		</ul>
	</Scroll>
{/snippet}

{#snippet sheetFooter()}
	{#if thread !== null}
		<div class="flex w-full flex-col gap-2">
			{#if error}<p role="alert" class="text-sm text-destructive">{error}</p>{/if}
			{#if activeTab === 'comments'}
				<form class="flex w-full flex-col gap-2" onsubmit={submitComment}>
					<Textarea
						bind:value={commentDraft}
						rows={2}
						aria-label={t('Team comments')}
						placeholder={t('Write an internal team comment…')}
						disabled={busy}
						onkeydown={(e) => {
							if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
								e.preventDefault();
								e.currentTarget.form?.requestSubmit();
							}
						}}
					/>
					<div class="flex items-center justify-between gap-2">
						<Inline gap="xs" class="text-meta">
							<Icon name="lucide:lock" class="size-3 shrink-0" />
							<span>{t('Internal only · Never sent to Norbius or reporters.')}</span>
						</Inline>
						<Button type="submit" variant="secondary" disabled={busy || commentDraft.trim() === ''}>
							{t('Add comment')}
						</Button>
					</div>
				</form>
			{:else if activeChannel !== null}
				<form class="flex w-full flex-col gap-2" onsubmit={submitThread}>
					<Textarea
						bind:value={drafts[activeChannel]}
						rows={2}
						aria-label={activeChannel === 'reply' ? t('Reply to requester') : t('Steer agent')}
						placeholder={threadPlaceholder}
						disabled={busy}
						onkeydown={(e) => {
							if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
								e.preventDefault();
								e.currentTarget.form?.requestSubmit();
							}
						}}
					/>
					<div class="flex flex-wrap items-center justify-between gap-2">
						{#if canSteer && canReply}
							<div
								class="flex items-center gap-1 rounded-md border border-border bg-muted/40 p-0.5 text-xs"
							>
								<button
									type="button"
									class="rounded-badge px-2 py-1 font-medium transition-colors {activeChannel ===
									'steer'
										? 'bg-background text-foreground'
										: 'text-muted-foreground hover:text-foreground'}"
									onclick={() => (chosenChannel = 'steer')}
								>
									<Icon name="lucide:navigation" class="mr-1 inline size-3" />{thread.status ===
									'working'
										? t('Interject & steer')
										: t('Steer agent')}
								</button>
								<button
									type="button"
									class="rounded-badge px-2 py-1 font-medium transition-colors {activeChannel ===
									'reply'
										? 'bg-background text-foreground'
										: 'text-muted-foreground hover:text-foreground'}"
									onclick={() => (chosenChannel = 'reply')}
								>
									<Icon name="lucide:reply" class="mr-1 inline size-3" />{t('Reply to requester')}
								</button>
							</div>
						{:else}
							<Inline gap="xs" class="text-meta">
								<Icon
									name={activeChannel === 'reply' ? 'lucide:reply' : 'lucide:navigation'}
									class="size-3 shrink-0"
								/>
								<span>
									{activeChannel === 'reply'
										? t('Visible to requester · sends a notification')
										: t('Sent to Norbius · never shown to reporters')}
								</span>
							</Inline>
						{/if}
						<Button
							type="submit"
							class="ml-auto"
							disabled={busy || drafts[activeChannel].trim() === ''}
						>
							{threadSubmitLabel}
						</Button>
					</div>
				</form>
			{/if}
			{#if activeTab === 'thread' && !closed}
				<Cluster gap="xs" class="w-full">
					<Button type="button" variant="ghost" disabled={busy} onclick={onDismiss}>
						{t('Dismiss')}
					</Button>
					{#if thread.status === 'working'}
						<Button type="button" variant="outline" disabled={busy} onclick={onPause}>
							{t('Pause')}
						</Button>
					{:else}
						{#if confirmItems.length === 0 && confirmError === null}
							<Button type="button" variant="outline" disabled={busy} onclick={onDone}>
								<Icon name="lucide:check" class="size-3.5" />{t('Mark as done')}
							</Button>
						{/if}
						{#if thread.status === 'open'}
							<Button type="button" variant="brand" disabled={busy} onclick={onAssign}>
								<Icon name="lucide:bot" class="size-3.5" />{t('Assign to Norbius')}
							</Button>
						{:else if mergeRequested && thread.change_id !== null}
							<Button
								type="button"
								variant="brand"
								disabled={busy}
								onclick={() => thread.change_id && onFoundry(thread.change_id)}
							>
								<Icon name="lucide:git-merge" class="size-3.5" />{t('Open in Foundry')} !{thread.change_id}
							</Button>
						{/if}
					{/if}
				</Cluster>
			{:else if closed}
				<div class="flex w-full items-center justify-end">
					<Button type="button" variant="outline" disabled={busy} onclick={onReopen}>
						<Icon name="lucide:rotate-ccw" class="size-3.5" />{t('Reopen')}
					</Button>
				</div>
			{/if}
		</div>
	{/if}
{/snippet}

<Sheet
	{open}
	on_open_change={(next) => {
		if (!next) onClose();
	}}
	side="right"
	memory="workspace-improvement-sheet"
	title={thread?.title ?? t('Improvement details')}
	footer={hasFooter ? sheetFooter : undefined}
>
	{#snippet header()}
		{#if thread !== null}
			{@const meta = STATUS_META[thread.status]}
			<Cluster gap="xs">
				<Badge variant="outline">{t(KIND_LABEL[thread.kind])}</Badge>
				<Badge variant={meta.variant}>{t(meta.label)}</Badge>
			</Cluster>
		{/if}
	{/snippet}

	{#snippet actions()}
		{#if thread !== null}
			{#if thread.conversation !== null && onConversation !== null}
				<Button
					variant="ghost"
					size="icon"
					class="text-muted-foreground hover:text-foreground"
					aria-label={t('Full transcript')}
					hint={t('Full transcript')}
					onclick={() => thread.conversation && onConversation?.(thread.conversation)}
				>
					<Icon name="lucide:scroll-text" class="size-4" />
				</Button>
			{/if}
			<Popover.Root bind:open={reportsOpen}>
				<Popover.Trigger>
					{#snippet child({ props })}
						<Button
							{...props}
							variant="ghost"
							class="px-2 text-muted-foreground hover:text-foreground"
							aria-label={`${t('Grouped reports')} (${reports.length})`}
							title={t('Grouped reports')}
						>
							<Icon name="lucide:layers" class="size-4" />
							<span class="tabular-nums">{reports.length}</span>
						</Button>
					{/snippet}
				</Popover.Trigger>
				<Popover.Content align="end" class="w-96 max-w-[calc(100vw-2rem)] p-0">
					{@render groupedReports()}
				</Popover.Content>
			</Popover.Root>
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
	{:else if thread !== null}
		{@const words = reports[0]?.text.trim() ?? ''}
		{@const descriptionLong = words.length > 140 || words.includes('\n')}
		<Stack gap="md">
			<Stack gap="xs">
				{#if titleEdit.is_editing(thread.id)}
					<input
						{@attach titleEdit.input}
						{...titleEdit.input_attrs()}
						class="-mx-1 min-w-0 rounded-sm bg-muted px-1 text-heading text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
						aria-label={t('Cluster title')}
						maxlength={120}
					/>
				{:else}
					<div class="group flex min-w-0 items-start gap-1.5">
						<h2 class="min-w-0 text-heading break-words text-foreground">{thread.title}</h2>
						<button
							type="button"
							class="grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:opacity-100"
							aria-label={t('Rename cluster')}
							title={t('Rename cluster')}
							disabled={busy}
							onclick={() => titleEdit.begin(thread.id, 'imperative')}
						>
							<Icon name="lucide:pencil" class="size-3.5" />
						</button>
					</div>
				{/if}
				{#if words !== '' && words.replace(/\s+/g, ' ') !== thread.title}
					<div class="flex flex-col items-start gap-1">
						<p
							class={[
								'text-sm break-words whitespace-pre-wrap text-muted-foreground',
								!descriptionExpanded && 'line-clamp-2 max-h-12 overflow-hidden'
							]}
						>
							{words}
						</p>
						{#if descriptionLong}
							<button
								type="button"
								class="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
								aria-expanded={descriptionExpanded}
								onclick={() => (descriptionExpanded = !descriptionExpanded)}
							>
								<Icon
									name={descriptionExpanded ? 'lucide:chevron-up' : 'lucide:chevron-down'}
									class="size-3"
								/>
								{descriptionExpanded ? t('Show less') : t('Show full description')}
							</button>
						{/if}
					</div>
				{/if}
				<p class="text-meta">
					{#if thread.route !== null}
						<code class="font-mono">{thread.route}</code> ·{' '}
					{/if}
					{thread.report_count}
					{t(thread.report_count === 1 ? 'report' : 'reports')}
					{#if thread.reporters > 0}
						· {thread.reporters} {t(thread.reporters === 1 ? 'person' : 'people')}
					{/if}
					· {ageText(thread.updated_at, Date.now(), t)}
				</p>
			</Stack>

			<div class="flex items-center justify-between gap-2 border-b border-border">
				<TabStrip
					items={tabs}
					value={activeTab}
					on_value_change={(name) => {
						if (name === 'thread' || name === 'comments') activeTab = name;
					}}
					label={t('Thread views')}
					level={2}
					class="border-b-0"
				/>
				{#if activeTab === 'thread' && thread.conversation !== null && onConversation !== null}
					<Button
						variant="ghost"
						class="h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
						onclick={() => thread.conversation && onConversation?.(thread.conversation)}
					>
						<Icon name="lucide:scroll-text" class="size-3.5" />{t('Full transcript')}
					</Button>
				{/if}
			</div>

			{#if activeTab === 'thread'}
				<section
					aria-label={t('Conversation thread')}
					data-section="conversation"
					class="flex min-w-0 flex-col gap-2.5"
				>
					{#if thread.held !== null}
						<p
							class="flex items-center gap-2 rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs text-foreground"
						>
							<Icon name="lucide:info" class="size-3.5 shrink-0 text-warning" />
							<span>{thread.held}</span>
						</p>
					{/if}
					{#if confirmError !== null && thread.status === 'blocked'}
						<p
							role="alert"
							class="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
						>
							{confirmError}
						</p>
					{/if}
					{#if emptyConversation}
						<div
							class="flex flex-col items-center justify-center gap-1 rounded-md border border-dashed border-border px-4 py-8 text-center"
						>
							{#if thread.status === 'working'}
								<Spinner class="mb-1 size-5 text-info" />
								<p class="text-sm font-medium text-foreground">
									{t('Norbius is working on this…')}
								</p>
								<p class="max-w-sm text-meta">
									{t('Progress and any tenant writes needing your approval will appear here.')}
								</p>
							{:else}
								<Icon name="lucide:messages-square" class="mb-1 size-5 text-muted-foreground" />
								<p class="text-sm font-medium text-foreground">{t('No conversation yet')}</p>
							{/if}
						</div>
					{:else}
						{#if conversation.length > 0}
							<ol class="flex flex-col gap-2.5" aria-label={t('Conversation thread')}>
								{#each conversation as ev (ev.id)}
									{#if ev.entry._tag === 'Lifecycle'}
										<li class="flex items-center justify-between gap-2 px-1 py-0.5 text-meta">
											<Inline gap="xs" class="min-w-0">
												<Icon
													name="lucide:activity"
													class="size-3 shrink-0 text-muted-foreground"
												/>
												<span class="min-w-0 break-words">{t(ev.entry.text)}</span>
											</Inline>
											<span class="shrink-0 tabular-nums">{ageText(ev.at, Date.now(), t)}</span>
										</li>
									{:else if ev.entry._tag === 'Report' || ev.entry._tag === 'Steer' || ev.entry._tag === 'Note' || ev.entry._tag === 'MemberReply'}
										<li
											class={[
												'flex flex-col gap-1.5 rounded-md border px-3 py-2.5',
												ev.entry._tag === 'Steer'
													? 'border-info/30 bg-info/5'
													: ev.entry._tag === 'Report'
														? 'border-border bg-card/70'
														: 'border-border bg-muted/20'
											]}
										>
											<div class="flex items-center justify-between gap-2">
												<Inline gap="xs" class="min-w-0">
													<span
														class={[
															'grid size-5 shrink-0 place-items-center rounded-full border',
															ev.entry._tag === 'Steer'
																? 'border-info/40 bg-info/10 text-info'
																: ev.entry._tag === 'Report'
																	? 'border-border bg-background text-foreground'
																	: 'border-border bg-background text-muted-foreground'
														]}
														aria-hidden="true"
													>
														<Icon name={ENTRY_ICON[ev.entry._tag]} class="size-3" />
													</span>
													<span class="truncate text-xs font-medium text-foreground">
														{ev.actor === 'agent'
															? 'Norbius'
															: ev.actor === 'system'
																? t('System')
																: ev.actor}
													</span>
													{#if ev.entry._tag === 'Steer'}
														<Badge variant="info">
															{ev.entry.delivered ? t('Steered') : t('Queued guidance')}
														</Badge>
													{:else if ev.entry._tag === 'Report'}
														<Badge
															variant={ev.entry.outcome === 'merge' || ev.entry.outcome === 'done'
																? 'success'
																: ev.entry.outcome === 'question'
																	? 'warning'
																	: 'outline'}
														>
															{t(OUTCOME_LABEL[ev.entry.outcome])}
														</Badge>
													{:else if ev.entry._tag === 'Note'}
														<Badge variant="outline">{t('Public reply')}</Badge>
													{:else if ev.entry._tag === 'MemberReply'}
														<Badge variant="info">{t('Requester')}</Badge>
													{/if}
												</Inline>
												<span class="shrink-0 text-meta tabular-nums">
													{ageText(ev.at, Date.now(), t)}
												</span>
											</div>
											<p class="text-sm break-words whitespace-pre-wrap text-foreground">
												{ev.entry.text}
											</p>
											{#if ev.entry._tag === 'Report' && ev.entry.questions && ev.entry.questions.length > 0}
												<StructuredQuestions
													id={ev.id}
													questions={ev.entry.questions}
													active={activeQuestionEventId === ev.id}
													{busy}
													onSubmit={(answer) => onSteer(answer)}
													{t}
												/>
											{/if}
										</li>
									{/if}
								{/each}
							</ol>
						{/if}
						{#each confirmItems as item (item.id)}
							<div
								data-pending-confirm={item.id}
								class="overflow-hidden rounded-md border border-warning/40 bg-warning/5"
							>
								<div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
									<Inline gap="xs" class="min-w-0">
										<Icon name="lucide:shield-alert" class="size-3.5 shrink-0 text-warning" />
										<span class="text-xs font-medium text-foreground">
											{t('Allow Norbius to do this?')}
										</span>
										<Badge variant="outline" class="font-mono text-micro">{item.call.name}</Badge>
									</Inline>
									<Inline gap="xs">
										{#if item.state === 'confirm'}
											<Button
												type="button"
												variant="ghost"
												class="h-7 px-2 text-xs"
												disabled={busy}
												onclick={() => onConfirm(item.id, false)}
											>
												{t('Decline')}
											</Button>
											<Button
												type="button"
												class="h-7 px-2.5 text-xs"
												disabled={busy}
												onclick={() => onConfirm(item.id, true)}
											>
												{t('Approve')}
											</Button>
										{:else}
											<span
												class="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
												role="status"
											>
												<Spinner class="size-3" />{t('Applying…')}
											</span>
										{/if}
									</Inline>
								</div>
								<div
									class="max-h-56 overflow-auto border-t border-warning/20 bg-background/70 px-3 py-2"
								>
									<StructuredData
										ctx={structuredCtx}
										value={item.call.input}
										name={item.call.name}
										frame={false}
									/>
								</div>
							</div>
						{/each}
					{/if}
				</section>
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
							{#each comments as ev (ev.id)}
								{#if ev.entry._tag === 'Comment'}
									<li class="flex flex-col gap-1 py-2.5 first:pt-0 last:pb-0">
										<div class="flex items-center justify-between gap-2">
											<Inline gap="xs" class="min-w-0">
												<span
													class="grid size-5 shrink-0 place-items-center rounded-full border border-border bg-background text-tiny font-medium text-muted-foreground"
													aria-hidden="true"
												>
													{initialOf(ev.actor)}
												</span>
												<span class="truncate text-xs font-medium text-foreground">{ev.actor}</span>
											</Inline>
											<span class="shrink-0 text-meta tabular-nums">
												{ageText(ev.at, Date.now(), t)}
											</span>
										</div>
										<p class="pl-7 text-sm break-words whitespace-pre-wrap text-foreground">
											{ev.entry.text}
										</p>
									</li>
								{/if}
							{/each}
						</ol>
					{/if}
				</section>
			{/if}
		</Stack>
	{/if}
</Sheet>
