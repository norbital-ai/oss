<!--
	Norbius's memory of one scope: the notes it reads in every chat, each opened to change or remove it. The account
	menu's sheet shows a member's own and the workspace's; Settings → Organization → Memory the workspace's alone.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import {
		Button,
		confirm_action,
		EmptyState,
		Icon,
		Input,
		Spinner,
		Textarea
	} from '@norbital-ai/ui';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import { Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import type { MemoryNote, MemoryScope } from '../../protocol/shell-schemas.ts';
	import type { ShellApi } from '../api-types.ts';
	import { refused } from './actions.ts';

	let {
		api,
		scope,
		editable,
		locale,
		t
	}: {
		api: { readonly agent: Pick<ShellApi['agent'], 'memory' | 'save_memory' | 'forget_memory'> };
		scope: MemoryScope;
		/** Their own notes, or an administrator's workspace ones. */
		editable: boolean;
		locale: string;
		t: (key: string) => string;
	} = $props();

	const ABOUT: { readonly [scope in MemoryScope]: string } = {
		personal:
			'Norbius reads these in every chat with you. Only you see them, and you can also ask Norbius to remember or forget something.',
		workspace:
			'Norbius reads these in every staff member’s chats: your terms, customers’ habits, how things are done here. Administrators change them.'
	};
	const read = observe_once(() => api.agent.memory());
	let view = $state<
		| { readonly kind: 'list' }
		| { readonly kind: 'open'; readonly note: MemoryNote | null }
		| { readonly kind: 'saving'; readonly note: MemoryNote | null }
	>({ kind: 'list' });
	let title = $state('');
	let text = $state('');
	let find = $state('');
	let error = $state<string | null>(null);

	const notes = $derived((read.current?.notes ?? []).filter((note) => note.scope === scope));
	const found = $derived.by(() => {
		const words = find.trim().toLowerCase().split(/\s+/);
		return notes.filter((note) => {
			const all = `${note.title} ${note.text}`.toLowerCase();
			return words.every((word) => all.includes(word));
		});
	});
	const day = $derived(new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }));
	const open = (note: MemoryNote | null) => {
		view = { kind: 'open', note };
		title = note?.title ?? '';
		text = note?.text ?? '';
		error = null;
	};
	const settle = Effect.fn('Memory.settle')(function* (
		note: MemoryNote | null,
		act: ReturnType<ShellApi['agent']['save_memory']>
	) {
		view = { kind: 'saving', note };
		error = refused(yield* Effect.result(act));
		if (error !== null) {
			view = { kind: 'open', note };
			return;
		}
		yield* read.refetch();
		view = { kind: 'list' };
	});
	const remove = Effect.fn('Memory.remove')(function* (note: MemoryNote) {
		const confirmed = yield* confirm_action({
			title: t('Remove “{title}”?').replace('{title}', note.title),
			body: t('Norbius stops using it at once. Past replies stay as they are.'),
			confirm_label: t('Remove'),
			cancel_label: t('Cancel'),
			destructive: true
		});
		if (confirmed) yield* settle(note, api.agent.forget_memory(note.id));
	});
</script>

<div class="flex h-full min-h-0 flex-1 flex-col gap-3" data-memory={scope}>
	{#if view.kind === 'list'}
		<p class="text-meta">{t(ABOUT[scope])}</p>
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
				{#if editable}
					<Button type="button" onclick={() => open(null)}>
						<Icon name="lucide:plus" class="size-3.5" />{t('Add a note')}
					</Button>
				{/if}
			</Inline>
			{#if found.length === 0}
				<EmptyState
					icon="inbox"
					title={t(notes.length === 0 ? 'Nothing is remembered yet' : 'No note matches')}
					{...notes.length === 0 && editable
						? { hint: t('Add a note, or tell Norbius “remember that…” in a chat.') }
						: {}}
				/>
			{:else}
				<Scroll name={`memory-${scope}`} size="fill">
					<ul class="divide-y divide-border">
						{#each found as note (note.id)}
							<li>
								<button
									type="button"
									class="flex w-full flex-col gap-0.5 rounded-md px-2 py-2.5 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
									data-memory-note={note.id}
									onclick={() => open(note)}
								>
									<span class="text-sm font-medium wrap-anywhere">{note.title}</span>
									<span class="line-clamp-2 text-sm text-muted-foreground wrap-anywhere">
										{note.text}
									</span>
									<span class="text-tiny text-muted-foreground">
										{day.format(new Date(note.at))}{scope === 'workspace' && note.saved_by !== null
											? ` · ${note.saved_by}`
											: ''}
									</span>
								</button>
							</li>
						{/each}
					</ul>
				</Scroll>
			{/if}
		{/if}
	{:else}
		{@const note = view.note}
		{@const saving = view.kind === 'saving'}
		<form
			class="flex min-h-0 flex-1 flex-col gap-3"
			onsubmit={(event) => {
				event.preventDefault();
				fork(
					settle(
						note,
						api.agent.save_memory(
							note === null
								? { scope, title, text }
								: { id: note.id, revision: note.revision, title, text }
						)
					)
				);
			}}
		>
			<Stack gap="md">
				<label class="flex flex-col gap-1 text-sm">
					<span class="text-muted-foreground">{t('What it is about')}</span>
					<Input
						required
						maxlength={120}
						readonly={!editable}
						placeholder={t('A term, a customer, a habit')}
						bind:value={title}
					/>
				</label>
				<label class="flex flex-col gap-1 text-sm">
					<span class="text-muted-foreground">{t('What Norbius should know')}</span>
					<Textarea class="min-h-32" required rows={6} maxlength={2000} readonly={!editable} bind:value={text} />
				</label>
				{#if error !== null}<p role="alert" class="text-sm text-destructive">{t(error)}</p>{/if}
			</Stack>
			<Inline gap="sm" class="mt-auto border-t pt-3">
				{#if editable && note !== null}
					<Button
						type="button"
						variant="outline"
						disabled={saving}
						onclick={() => fork(remove(note))}
					>
						{t('Remove')}
					</Button>
				{/if}
				<span class="flex-1"></span>
				<Button
					type="button"
					variant="outline"
					disabled={saving}
					onclick={() => (view = { kind: 'list' })}
				>
					{t(editable ? 'Cancel' : 'Back')}
				</Button>
				{#if editable}
					<Button type="submit" disabled={saving || title.trim() === '' || text.trim() === ''}>
						{#if saving}<Spinner class="size-3.5" />{/if}{t('Save')}
					</Button>
				{/if}
			</Inline>
		</form>
	{/if}
</div>
