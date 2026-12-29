<!--
	Norbius's notes of one owner: rendered inside a standard LogViewer-style integrated `<Table>` with
	inline search, Active/Retired status filter, and a `<Sheet>` editor for adding, editing, restoring,
	or removing notes.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { Effect } from 'effect';
	import {
		Badge,
		Button,
		confirm_action,
		EmptyState,
		Icon,
		Input,
		Popover,
		Sheet,
		Spinner,
		Table,
		TableSkeleton,
		Textarea,
		type UiContext
	} from '@norbital-ai/ui';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { Inline, Stack } from '@norbital-ai/ui/layout';
	import type { MemoryNote, MemoryScope } from '../../protocol/shell-schemas.ts';
	import type { ShellApi } from '../api-types.ts';
	import { problem_of, type Act } from './acts.svelte.ts';

	let {
		ctx,
		api,
		load,
		create,
		about,
		controls = undefined,
		trailing = undefined,
		strip = undefined,
		on_change = () => {},
		selected = null,
		on_select,
		locale,
		t
	}: {
		ctx?: UiContext | undefined;
		api: {
			readonly agent: Pick<ShellApi['agent'], 'save_memory' | 'forget_memory' | 'restore_memory'>;
		};
		/** The notes the list shows. */
		load: () => ReturnType<ShellApi['agent']['memory']>;
		/** The kind of note Add makes; null: none is added here. */
		create: MemoryScope | null;
		/** What these notes are: a catalogue key shown behind the toolbar info icon and in empty hints. */
		about: string;
		/** Optional leading controls in the integrated toolbar (e.g. owner switcher). */
		controls?: Snippet | undefined;
		/** Optional trailing controls in the integrated toolbar (e.g. Tidy memory switch). */
		trailing?: Snippet | undefined;
		/** Optional slim sub-header strip inside the card directly under the toolbar. */
		strip?: Snippet | undefined;
		/** After a change lands, for a view that counts the notes. */
		on_change?: () => void;
		/** Note id deep-linked from `/personal/settings/memory/<id>`. */
		selected?: string | null;
		on_select?: (id: string | null) => void;
		locale: string;
		t: (key: string) => string;
	} = $props();

	const tableCtx = $derived<UiContext>(ctx ?? { ui: { kinds: { locale } } });

	const RETIRED: { readonly [status in Exclude<MemoryNote['status'], 'current'>]: string } = {
		superseded: 'Superseded',
		obsolete: 'No longer relevant'
	};
	const read = observe_once(() => load());
	/** A note opened, or a new one of a kind. */
	type Target =
		| { readonly kind: 'note'; readonly note: MemoryNote }
		| { readonly kind: 'new'; readonly scope: MemoryScope };
	let view = $state<
		{ readonly kind: 'list' } | { readonly kind: 'open' | 'saving'; readonly target: Target }
	>({
		kind: 'list'
	});
	type StatusFilter = 'all' | 'current' | 'retired';
	let statusFilter = $state<StatusFilter>('all');
	let title = $state('');
	let text = $state('');
	let find = $state('');
	let error = $state<string | null>(null);

	const notes = $derived(read.current?.notes ?? []);
	const retiredCount = $derived(notes.filter((n) => n.status !== 'current').length);
	const activeCount = $derived(notes.length - retiredCount);
	const found = $derived.by(() => {
		const words = find.trim().toLowerCase().split(/\s+/).filter(Boolean);
		return notes.filter((note) => {
			if (statusFilter === 'current' && note.status !== 'current') return false;
			if (statusFilter === 'retired' && note.status === 'current') return false;
			if (words.length === 0) return true;
			const all =
				`${note.title} ${note.text} ${note.concepts.join(' ')} ${note.saved_by ?? ''}`.toLowerCase();
			return words.every((word) => all.includes(word));
		});
	});
	const day = $derived(new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }));

	const tableRows = $derived(
		found.map((note) => ({
			id: note.id,
			title: note.title,
			text: note.text,
			concepts: note.concepts,
			status: note.status,
			status_label: note.status === 'current' ? t('Active') : t(RETIRED[note.status]),
			updated: `${day.format(new Date(note.at))}${note.saved_by === null ? '' : ` · ${note.saved_by}`}`,
			note
		}))
	);
	type MemoryRow = (typeof tableRows)[number];

	const open = (target: Target, syncUrl = true) => {
		view = { kind: 'open', target };
		title = target.kind === 'note' ? target.note.title : '';
		text = target.kind === 'note' ? target.note.text : '';
		error = null;
		if (syncUrl && target.kind === 'note') on_select?.(target.note.id);
	};
	const closeView = () => {
		view = { kind: 'list' };
		on_select?.(null);
	};
	watch([() => selected, () => notes], ([id, list]) => {
		if (id === null) {
			if (view.kind === 'open' && view.target.kind === 'note') view = { kind: 'list' };
			return;
		}
		if (view.kind !== 'list' && view.target.kind === 'note' && view.target.note.id === id) return;
		const match = list.find((n) => n.id === id);
		if (match !== undefined) open({ kind: 'note', note: match }, false);
	});
	const settle = Effect.fn('Memory.settle')(function* (target: Target, act: Act) {
		view = { kind: 'saving', target };
		error = yield* problem_of(act);
		if (error !== null) {
			view = { kind: 'open', target };
			return;
		}
		yield* read.refetch();
		closeView();
		on_change();
	});
	const remove = Effect.fn('Memory.remove')(function* (note: MemoryNote) {
		const confirmed = yield* confirm_action({
			title: t('Remove “{title}”?').replace('{title}', note.title),
			body: t('Norbius stops using it at once. Past replies stay as they are.'),
			confirm_label: t('Remove'),
			cancel_label: t('Cancel'),
			destructive: true
		});
		if (confirmed) yield* settle({ kind: 'note', note }, api.agent.forget_memory(note.id));
	});
</script>

{#snippet noteCell({ row }: { row: MemoryRow; value: unknown })}
	<span
		class="flex w-full min-w-0 items-baseline gap-2 text-left"
		data-memory-note={row.id}
		data-memory-status={row.status}
	>
		<span
			class="shrink-0 font-medium {row.status === 'current'
				? 'text-foreground'
				: 'text-muted-foreground'}"
		>
			{row.title}
		</span>
		<span class="min-w-0 flex-1 truncate text-muted-foreground" title={row.text}>
			{row.text}
		</span>
	</span>
{/snippet}

{#snippet conceptsCell({ row }: { row: MemoryRow; value: unknown })}
	{#if row.concepts.length === 0}
		<span class="text-muted-foreground">—</span>
	{:else}
		<div class="flex items-center gap-1 overflow-hidden">
			{#each row.concepts.slice(0, 3) as concept (concept)}
				<Badge variant="outline" class="h-5 px-1.5 py-0 text-micro font-normal">{concept}</Badge>
			{/each}
			{#if row.concepts.length > 3}
				<span class="text-micro text-muted-foreground tabular-nums">+{row.concepts.length - 3}</span
				>
			{/if}
		</div>
	{/if}
{/snippet}

{#snippet statusCell({ row }: { row: MemoryRow; value: unknown })}
	{#if row.status === 'current'}
		<span class="text-tone-success-text font-medium">{row.status_label}</span>
	{:else}
		<Badge variant="outline" class="h-5 px-1.5 py-0 text-micro">{row.status_label}</Badge>
	{/if}
{/snippet}

{#snippet updatedCell({ row }: { row: MemoryRow; value: unknown })}
	<span class="text-muted-foreground tabular-nums">{row.updated}</span>
{/snippet}

{#snippet memoryHeader()}
	<div class="flex flex-col">
		<div
			class="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-card px-2 py-1.5"
		>
			{#if controls !== undefined}
				<div class="flex shrink-0 items-center gap-1.5">{@render controls()}</div>
			{/if}
			{#if retiredCount > 0}
				<div
					class="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-sm bg-surface-track p-0.5 text-xs"
					role="group"
					aria-label={t('Filter notes')}
				>
					{#each [{ id: 'all', label: t('All'), count: notes.length }, { id: 'current', label: t('Active'), count: activeCount }, { id: 'retired', label: t('Retired'), count: retiredCount }] as const as item (item.id)}
						<button
							type="button"
							aria-pressed={statusFilter === item.id}
							onclick={() => (statusFilter = item.id)}
							class="inline-flex h-full items-center rounded-[3px] px-2 font-medium tabular-nums transition-colors {statusFilter ===
							item.id
								? 'bg-surface-active text-foreground inset-ring-1 inset-ring-border-active shadow-active'
								: 'text-content-secondary hover:text-foreground'}"
						>
							{item.label} ({item.count})
						</button>
					{/each}
				</div>
			{/if}
			<div
				class="flex h-8 min-w-36 flex-1 items-center gap-1.5 rounded-sm border border-border-control bg-surface-input px-2 focus-within:border-ring/70"
			>
				<Icon name="lucide:search" class="size-3.5 shrink-0 text-muted-foreground" />
				<input
					type="search"
					bind:value={find}
					placeholder={t('Find a note')}
					aria-label={t('Find a note')}
					class="h-full min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground [@media(pointer:coarse)]:text-base"
				/>
				{#if find !== ''}
					<button
						type="button"
						class="grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
						aria-label={t('Clear')}
						onclick={() => (find = '')}
					>
						<Icon name="lucide:x" class="size-3" />
					</button>
				{/if}
			</div>
			<Popover.Root>
				<Popover.Trigger
					class="grid size-8 shrink-0 place-items-center rounded-sm border border-border bg-card text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
					aria-label={t('About these notes')}
					title={t(about)}
				>
					<Icon name="lucide:info" class="size-3.5" />
				</Popover.Trigger>
				<Popover.Content
					align="end"
					class="w-[min(22rem,calc(100vw-1rem))] p-3 text-xs leading-relaxed"
				>
					{t(about)}
				</Popover.Content>
			</Popover.Root>
			{#if trailing !== undefined}
				<div class="flex shrink-0 items-center gap-1.5">{@render trailing()}</div>
			{/if}
			{#if create !== null}
				<Button class="h-8 px-2.5 text-xs" onclick={() => open({ kind: 'new', scope: create })}>
					<Icon name="lucide:plus" class="size-3.5" />{t('Add a note')}
				</Button>
			{/if}
		</div>
		{#if strip !== undefined}
			{@render strip()}
		{/if}
	</div>
{/snippet}

<div class="flex h-full min-h-0 flex-1 flex-col" data-memory>
	{#if read.error}
		<EmptyState
			variant="inset"
			tone="danger"
			icon="inbox"
			title={t('The memory could not be read.')}
			hint={read.error.message}
		/>
	{:else if read.current === undefined}
		<div role="status" aria-busy="true" aria-label={t('Loading…')}>
			<TableSkeleton />
		</div>
	{:else}
		<Table
			ctx={tableCtx}
			of={tableRows}
			key="agent-memory"
			chrome="integrated"
			toolbar={false}
			header={memoryHeader}
			controlled
			on_open={(row) => open({ kind: 'note', note: row.note })}
			columns={[
				{ field: 'title', label: t('Note'), cell: noteCell },
				{ field: 'concepts', label: t('Concepts'), cell: conceptsCell, width: 200 },
				{ field: 'status', label: t('Status'), cell: statusCell, width: 120 },
				{ field: 'updated', label: t('Updated'), align: 'end', cell: updatedCell, width: 230 }
			]}
		>
			{#snippet empty()}
				<EmptyState
					variant="inset"
					icon="inbox"
					title={t(notes.length === 0 ? 'Nothing is remembered yet' : 'No note matches')}
					hint={notes.length === 0
						? create === 'personal'
							? t('Add a note, or tell Norbius “remember that…” in a chat.')
							: t(about)
						: t('Try clearing the search or switching the filter.')}
				/>
			{/snippet}
		</Table>
	{/if}
</div>

<Sheet
	open={view.kind !== 'list'}
	on_open_change={(next) => {
		if (!next && view.kind !== 'saving') closeView();
	}}
	title={view.kind !== 'list'
		? view.target.kind === 'new'
			? t('Add a note')
			: view.target.note.title
		: t('Note')}
	memory="memory-note-editor"
>
	{#if view.kind !== 'list'}
		{@const target = view.target}
		{@const note = target.kind === 'note' ? target.note : null}
		{@const saving = view.kind === 'saving'}
		<form
			class="flex min-h-0 flex-1 flex-col gap-3"
			onsubmit={(event) => {
				event.preventDefault();
				fork(
					settle(
						target,
						api.agent.save_memory(
							target.kind === 'new'
								? { scope: target.scope, title, text }
								: { id: target.note.id, revision: target.note.revision, title, text }
						)
					)
				);
			}}
		>
			<Stack gap="md">
				{#if note !== null && note.status !== 'current'}
					<p class="text-sm text-muted-foreground" data-memory-retired>
						{note.status === 'superseded'
							? note.superseded_by === null
								? t('Superseded: Norbius no longer uses it.')
								: t('Superseded by “{title}”: Norbius no longer uses it.').replace(
										'{title}',
										note.superseded_by.title
									)
							: t('No longer relevant: Norbius no longer uses it.')}
					</p>
				{/if}
				<label class="flex flex-col gap-1 text-sm">
					<span class="text-muted-foreground">{t('What it is about')}</span>
					<Input
						required
						maxlength={120}
						placeholder={t('A term, a customer, a habit')}
						bind:value={title}
					/>
				</label>
				<label class="flex flex-col gap-1 text-sm">
					<span class="text-muted-foreground">{t('What Norbius should know')}</span>
					<Textarea class="min-h-32" required rows={6} maxlength={2000} bind:value={text} />
				</label>
				{#if note !== null && note.concepts.length > 0}
					<div class="flex flex-col gap-1 text-sm">
						<span class="text-muted-foreground">{t('Concepts')}</span>
						<div class="flex flex-wrap gap-1.5" data-memory-concepts>
							{#each note.concepts as concept (concept)}
								<Badge variant="outline">{concept}</Badge>
							{/each}
						</div>
					</div>
				{/if}
				{#if error !== null}<p role="alert" class="text-sm text-destructive">{t(error)}</p>{/if}
			</Stack>
			<Inline gap="sm" class="mt-auto border-t pt-3">
				{#if note !== null}
					<Button variant="outline" disabled={saving} onclick={() => fork(remove(note))}>
						{t('Remove')}
					</Button>
					{#if note.status !== 'current'}
						<Button
							variant="outline"
							disabled={saving}
							onclick={() => fork(settle(target, api.agent.restore_memory(note.id, note.revision)))}
						>
							{t('Restore')}
						</Button>
					{/if}
				{/if}
				<span class="flex-1"></span>
				<Button variant="outline" disabled={saving} onclick={closeView}>
					{t('Cancel')}
				</Button>
				<Button type="submit" disabled={saving || title.trim() === '' || text.trim() === ''}>
					{#if saving}<Spinner class="size-3.5" />{/if}{t('Save')}
				</Button>
			</Inline>
		</form>
	{/if}
</Sheet>
