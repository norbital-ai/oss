<!--
	Norbius's notes of one owner: the list it reads in every chat, each opened to change, restore or remove it. The account
	menu's sheet shows a member's own; the command center's Memory tab an administrator's choice of the workspace's or any
	member's. A note the upkeep pass retired stays at the foot of the list, marked, until someone restores or removes it.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import {
		Badge,
		Button,
		confirm_action,
		EmptyState,
		Icon,
		Input,
		Spinner,
		Textarea
	} from '@norbital-ai/ui';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import type { MemoryNote, MemoryScope } from '../../protocol/shell-schemas.ts';
	import type { ShellApi } from '../api-types.ts';
	import { problem_of, type Act } from './acts.svelte.ts';

	let {
		api,
		load,
		create,
		about,
		on_change = () => {},
		selected = null,
		on_select,
		locale,
		t
	}: {
		api: { readonly agent: Pick<ShellApi['agent'], 'save_memory' | 'forget_memory' | 'restore_memory'> };
		/** The notes the list shows. */
		load: () => ReturnType<ShellApi['agent']['memory']>;
		/** The kind of note Add makes; null: none is added here. */
		create: MemoryScope | null;
		/** What these notes are, above the list: a catalogue key. */
		about: string;
		/** After a change lands, for a view that counts the notes. */
		on_change?: () => void;
		/** Note id deep-linked from `/personal/settings/memory/<id>`. */
		selected?: string | null;
		on_select?: (id: string | null) => void;
		locale: string;
		t: (key: string) => string;
	} = $props();

	const RETIRED: { readonly [status in Exclude<MemoryNote['status'], 'current'>]: string } = {
		superseded: 'Superseded',
		obsolete: 'No longer relevant'
	};
	const read = observe_once(() => load());
	/** A note opened, or a new one of a kind. */
	type Target = { readonly kind: 'note'; readonly note: MemoryNote } | { readonly kind: 'new'; readonly scope: MemoryScope };
	let view = $state<{ readonly kind: 'list' } | { readonly kind: 'open' | 'saving'; readonly target: Target }>({
		kind: 'list'
	});
	let title = $state('');
	let text = $state('');
	let find = $state('');
	let error = $state<string | null>(null);

	const notes = $derived(read.current?.notes ?? []);
	const found = $derived.by(() => {
		const words = find.trim().toLowerCase().split(/\s+/);
		return notes.filter((note) => {
			const all = `${note.title} ${note.text} ${note.concepts.join(' ')}`.toLowerCase();
			return words.every((word) => all.includes(word));
		});
	});
	const day = $derived(new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }));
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

<div class="flex h-full min-h-0 flex-1 flex-col gap-3" data-memory>
	{#if view.kind === 'list'}
		<p class="text-meta">{t(about)}</p>
		{#if read.error}
			<EmptyState
				tone="danger"
				icon="inbox"
				title={t('The memory could not be read.')}
				hint={read.error.message}
			/>
		{:else if read.current === undefined}
			<p role="status" aria-label={t('Loading…')}><Spinner class="size-4" /></p>
		{:else}
			<Inline gap="sm">
				<Input
					class="min-w-0 flex-1"
					type="search"
					placeholder={t('Find a note')}
					aria-label={t('Find a note')}
					bind:value={find}
				/>
				{#if create !== null}
					<Button onclick={() => open({ kind: 'new', scope: create })}>
						<Icon name="lucide:plus" class="size-3.5" />{t('Add a note')}
					</Button>
				{/if}
			</Inline>
			{#if found.length === 0}
				<EmptyState
					icon="inbox"
					title={t(notes.length === 0 ? 'Nothing is remembered yet' : 'No note matches')}
					{...notes.length === 0 && create === 'personal'
						? { hint: t('Add a note, or tell Norbius “remember that…” in a chat.') }
						: {}}
				/>
			{:else}
				<Scroll name="memory-notes" size="fill">
					<ul class="divide-y divide-border">
						{#each found as note (note.id)}
							<li>
								<button
									type="button"
									class="flex w-full flex-col gap-0.5 rounded-md px-2 py-2.5 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
									data-memory-note={note.id}
									data-memory-status={note.status}
									onclick={() => open({ kind: 'note', note })}
								>
									<span class="flex min-w-0 items-start gap-2">
										<span
											class="min-w-0 flex-1 text-sm font-medium wrap-anywhere {note.status === 'current'
												? ''
												: 'text-muted-foreground'}">{note.title}</span
										>
										{#if note.status !== 'current'}
											<Badge variant="outline" class="shrink-0">{t(RETIRED[note.status])}</Badge>
										{/if}
									</span>
									<span class="line-clamp-2 text-sm text-muted-foreground wrap-anywhere">
										{note.text}
									</span>
									<span class="text-tiny text-muted-foreground">
										{day.format(new Date(note.at))}{note.saved_by === null ? '' : ` · ${note.saved_by}`}
									</span>
								</button>
							</li>
						{/each}
					</ul>
				</Scroll>
			{/if}
		{/if}
	{:else}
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
					<Input required maxlength={120} placeholder={t('A term, a customer, a habit')} bind:value={title} />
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
</div>
