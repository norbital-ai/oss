<!-- The follow-ups held for a time, or for when Norbius finishes: one line, or a list that unfolds. Each is edited in place. -->
<script lang="ts">
	import { Button, Icon } from '@norbital-ai/ui';
	import { create_disclosure, disclosure_slide } from '@norbital-ai/ui/behaviors';
	import type { Chat } from './chat.svelte.ts';
	import IconButton from './IconButton.svelte';
	import { message_edit } from './message-edit.ts';
	import { is_local, type OutboxRow } from './outbox.svelte.ts';

	let { chat, rows }: { chat: Chat; rows: readonly OutboxRow[] } = $props();
	const { t } = $derived(chat.props);
	const list = create_disclosure();
	// svelte-ignore state_referenced_locally
	const edit = message_edit(chat);
	const expanded = $derived(list.open || edit.id !== null || rows.length === 1);
	const sends_at = (at: string) =>
		new Intl.DateTimeFormat(chat.props.fuselage.locale, {
			dateStyle: 'medium',
			timeStyle: 'short'
		}).format(new Date(at));
</script>

<div class="text-xs" data-agent-scheduled>
	{#if rows.length > 1}
		<button
			{...list.trigger_attrs()}
			class="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset"
		>
			<Icon name="lucide:timer" class="size-3.5 shrink-0" />
			<span class="shrink-0 font-medium text-foreground tabular-nums">
				{t('Scheduled')} · {rows.length}
			</span>
			<span class="flex-1 truncate">{expanded ? '' : rows[0]?.text || t('Attached message')}</span>
			{expanded ? t('Collapse') : t('Expand')}
		</button>
	{/if}
	{#if expanded}
		<ol transition:disclosure_slide class="divide-y divide-border/70">
			{#each rows as row (row.id)}
				{@const local = is_local(row)}
				<li
					class="flex items-center gap-1.5 px-3 py-1.5 {local ? 'opacity-70' : ''}"
					data-scheduled={row.id}
				>
					{#if edit.id === row.id}
						<input
							{@attach edit.field}
							{...edit.field_attrs()}
							aria-label={t('Edit scheduled message')}
							class="h-6 min-w-0 flex-1 rounded border border-brand/50 bg-transparent px-2 text-xs text-foreground outline-none"
						/>
						<Button class="h-6 shrink-0 px-2 text-xs" disabled={!edit.savable} onclick={edit.save}>
							{t('Save')}
						</Button>
						<IconButton
							class="size-6 shrink-0"
							label={t('Cancel')}
							title={undefined}
							icon="lucide:x"
							onclick={edit.cancel}
						/>
					{:else}
						<div class="min-w-0 flex-1">
							<span class="flex items-center gap-1 text-muted-foreground">
								<Icon name="lucide:timer" class="size-3 shrink-0" />
								{row.due === undefined ? t('When Norbius finishes') : sends_at(row.due)}
							</span>
							<span class="mt-0.5 block truncate text-sm text-foreground" title={row.text ?? ''}>
								{row.text || t('Attached message')}
							</span>
						</div>
						{#if !local}
							<Button
								variant="ghost"
								class="h-6 shrink-0 px-1.5 text-xs"
								onclick={() => {
									list.show();
									edit.begin(row);
								}}
							>
								{t('Edit')}
							</Button>
						{/if}
						<IconButton
							class="size-6 shrink-0"
							label={t('Remove')}
							title={undefined}
							icon="lucide:x"
							onclick={() => chat.remove(row)}
						/>
					{/if}
				</li>
			{/each}
		</ol>
	{/if}
</div>
