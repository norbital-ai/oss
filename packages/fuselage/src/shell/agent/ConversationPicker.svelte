<!--
	The conversations a reader may open, searched across every view at once. The footer's dots switch views: the member's
	own, one per envoy, and the archived ones; Cmd/Ctrl+Right Arrow advances while the search is focused.
-->
<script lang="ts">
	import { create_toggle_group, matches_shortcut } from '@norbital-ai/ui/behaviors';
	import { Combobox, Icon, RowMenu, Spinner } from '@norbital-ai/ui';
	import type { AgentConversation } from '../../protocol/wire.ts';
	import { BRIEF_TIMESTAMP, date_time } from '../i18n.ts';
	import { shortcutLabel } from '../keyboard.ts';
	import type { Chat } from './chat.svelte.ts';
	import { envoy_name, name_of, view_of } from './conversations.ts';

	let { chat, narrow }: { chat: Chat; narrow: boolean } = $props();
	const { ctx, t } = $derived(chat.props);

	let query = $state(''),
		view = $state('web');
	const current = $derived(chat.open.current);
	// an automation's inference transcript opens here from the command center, never from this list
	const listed = $derived(chat.open.list.filter((one) => one.run == null));
	const matches = $derived.by(() => {
		const q = query.trim().toLowerCase();
		return listed.filter((one) =>
			`${name_of(one, chat.props)} ${one.thread ?? ''} ${one.peer ?? ''}`.toLowerCase().includes(q)
		);
	});
	/**
	 * Web UI always, then each envoy by name, then Archived: the server lists only the envoy threads this member may read,
	 * so a view is here exactly when it has rows to show.
	 */
	const views = $derived.by(() => {
		const titles = new Map([['web', t('Web UI')]]);
		const envoys = listed
			.filter((one) => view_of(one).startsWith('envoy:'))
			.map((one) => ({ name: view_of(one), title: envoy_name(one, chat.props) }))
			.sort((a, b) => a.title.localeCompare(b.title));
		for (const { name, title } of envoys) titles.set(name, title);
		if (listed.some((one) => one.archived === true)) titles.set('archived', t('Archived'));
		return [...titles].map(([name, title]) => ({
			name,
			title,
			count: matches.filter((one) => view_of(one) === name).length
		}));
	});
	const shown = $derived(views.find((one) => one.name === view) ?? views[0]);
	const read_only = $derived(shown?.name.startsWith('envoy:') === true);
	const toggle = create_toggle_group({
		items: () => views.map((one) => one.name),
		mode: 'single',
		value: () => (shown === undefined ? [] : [shown.name]),
		on_change: ([next]) => {
			if (next !== undefined) view = next;
		}
	});
	function next_view(event: KeyboardEvent): void {
		if (
			!(event.target instanceof HTMLInputElement) ||
			event.target !== document.activeElement ||
			event.isComposing ||
			!matches_shortcut(event, 'mod+ArrowRight', { strict_platform: true })
		)
			return;
		event.preventDefault();
		event.stopPropagation();
		const at = views.findIndex((one) => one.name === shown?.name);
		view = views[(at + 1) % views.length]?.name ?? view;
	}
	const group_of = (one: AgentConversation) =>
		one.kind === 'group' ? `${t('Group')}: ${one.title ?? one.thread ?? ''}` : t('Direct messages');
	const status_of = (
		one: AgentConversation
	): 'running' | 'question' | 'approval' | 'error' | 'done' | 'stopped' | 'idle' => {
		if (one.status === 'running') return 'running';
		if (one.indicator === 'approval') return 'approval';
		if (one.indicator === 'question') return 'question';
		if (one.indicator === 'error') return 'error';
		if (one.status === 'stopped') return 'stopped';
		if (one.indicator === 'done') return 'done';
		return 'idle';
	};
	const status_label = (kind: ReturnType<typeof status_of>): string => {
		switch (kind) {
			case 'running':
				return t('Running');
			case 'question':
				return t('Question');
			case 'approval':
				return t('Approval');
			case 'error':
				return t('Error');
			case 'done':
				return t('Done');
			case 'stopped':
				return t('Stopped');
			case 'idle':
				return t('Idle');
		}
	};
	/** The shown view's matches; in an envoy's its direct messages first, then each group chat under its name. */
	const options = $derived(
		matches
			.filter((one) => view_of(one) === shown?.name)
			.sort(
				(a, b) =>
					Number(a.kind === 'group') - Number(b.kind === 'group') ||
					group_of(a).localeCompare(group_of(b))
			)
			.map((one) => {
				const state = status_of(one);
				return {
					value: one.id,
					label: name_of(one, chat.props),
					description: `${date_time(one.at, undefined, BRIEF_TIMESTAMP)} · ${status_label(state)}`,
					...(read_only ? { icon: 'lucide:lock' } : {}),
					...(one.integration === null ? {} : { group: group_of(one) })
				};
			})
	);
</script>

{#snippet footer()}
	<div
		class="flex min-w-0 items-center gap-2 border-t border-border px-2 py-1 text-tiny text-muted-foreground"
		data-agent-views
	>
		<span class="shrink-0 whitespace-nowrap pointer-coarse:hidden" title={t('Switch views')}>
			{shortcutLabel('→')}
		</span>
		<div
			{...toggle.root_attrs()}
			class="flex min-w-0 max-w-[40%] items-center overflow-x-auto"
			aria-label={t('Conversation views')}
		>
			{#each views as { name, title, count } (name)}
				<button
					{...toggle.item_attrs(name)}
					{@attach toggle.item(name)}
					class="hit-expand grid size-6 shrink-0 place-items-center rounded-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
					aria-label={t('Switch to {view}').replace('{view}', title)}
					title={`${title} · ${count}`}
				>
					<span
						class="rounded-full {name === shown?.name
							? 'size-1.5 bg-muted-foreground'
							: 'size-1 bg-muted-foreground/40'}"
					></span>
				</button>
			{/each}
		</div>
		<div
			class="ml-auto flex min-w-0 max-w-[35%] items-center justify-end gap-1.5 whitespace-nowrap"
			aria-live="polite"
			data-agent-view
		>
			{#if read_only}<span class="flex shrink-0 items-center" data-agent-tab-read-only>
					<Icon name="lucide:lock" class="size-3" /><span class="sr-only">{t('Read only')}</span>
				</span>{/if}
			<span class="truncate">{shown?.title}</span><span class="sr-only">{shown?.count}</span>
		</div>
	</div>
{/snippet}
{#snippet empty()}
	{@const searched = query.trim() !== ''}
	<div
		class="flex min-h-20 items-center justify-center gap-3 px-3 py-4 text-muted-foreground"
		role="status"
		data-agent-empty
	>
		<Icon name="lucide:message-square" class="size-5 shrink-0 opacity-60" />
		<div class="space-y-1">
			<p class="text-xs">
				{searched ? t('No conversations found') : t('No conversations yet')}
			</p>
			<p class="text-tiny">
				{searched ? t('Try another search.') : t('Start a conversation to see it here.')}
			</p>
		</div>
	</div>
{/snippet}
{#snippet trail({ value: id }: { value: string })}
	{@const one = listed.find((row) => row.id === id)}
	{#if one !== undefined}
		{@const state = status_of(one)}
		{#if state === 'running'}
			<span
				class="grid size-4 place-items-center text-brand-text"
				title={t('Running')}
				data-session-state="running"
			>
				<Spinner class="size-3.5" />
			</span>
		{:else if state === 'question'}
			<span
				class="grid size-4 place-items-center text-warning"
				title={t('Waiting for your answer')}
				data-session-state="question"
			>
				<Icon name="lucide:message-circle-question" class="size-3.5" />
			</span>
		{:else if state === 'approval'}
			<span
				class="grid size-4 place-items-center text-warning"
				title={t('Waiting for your approval')}
				data-session-state="approval"
			>
				<Icon name="lucide:shield-alert" class="size-3.5" />
			</span>
		{:else if state === 'error'}
			<span
				class="grid size-4 place-items-center text-destructive"
				title={t('Error')}
				data-session-state="error"
			>
				<Icon name="lucide:circle-alert" class="size-3.5" />
			</span>
		{:else if state === 'done'}
			<span class="grid size-4 place-items-center" title={t('Done')} data-session-state="done">
				<span class="size-2 rounded-full bg-emerald-500"></span>
			</span>
		{:else if state === 'stopped'}
			<span
				class="grid size-4 place-items-center"
				title={t('Stopped')}
				data-session-state="stopped"
			>
				<span class="size-2 rounded-full bg-muted-foreground/50"></span>
			</span>
		{/if}
	{/if}
{/snippet}
{#snippet actions({ value: id }: { value: string })}
	{@const one = listed.find((row) => row.id === id)}
	{#if one?.integration === null}
		{@const archived = one.archived === true}
		<RowMenu
			{ctx}
			actions={[
				{
					label: archived ? t('Unarchive') : t('Archive'),
					run: () => chat.manage(archived ? 'unarchive' : 'archive', id)
				},
				{
					label: t('Delete conversation'),
					run: () => (chat.asking = { kind: 'delete', id })
				}
			]}
		/>
	{/if}
{/snippet}

<Combobox
	variant="ghost"
	searchable
	class="w-auto min-w-0 max-w-full gap-1.5 text-sm font-medium text-foreground max-md:px-1"
	{options}
	value={chat.open.id}
	{...current === undefined ? {} : { display: name_of(current, chat.props) }}
	placeholder={narrow ? t('Chats') : t('Conversations')}
	aria-label={t('Conversations')}
	on_search={(q) => (query = q)}
	on_open_change={(open) => {
		if (open) view = current === undefined ? 'web' : view_of(current);
	}}
	{footer}
	{empty}
	{trail}
	{actions}
	onkeydown={next_view}
	on_change={(id) => (id === null ? chat.fresh() : chat.select(id))}
/>
