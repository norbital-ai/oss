<!--
	What goes with, or waits beside, the next message: drafts set aside, the selected records, attachments, the draft plan
	and scheduled follow-ups. It floats above the composer in one layer, so nothing it gains or loses moves the page.
-->
<script lang="ts">
	import { Button, Icon } from '@norbital-ai/ui';
	import Attachments from './Attachments.svelte';
	import type { Chat } from './chat.svelte.ts';
	import IconButton from './IconButton.svelte';
	import type { OutboxRow } from './outbox.svelte.ts';
	import PlanCards from './PlanCards.svelte';
	import Scheduled from './Scheduled.svelte';

	let {
		chat,
		scheduled,
		height = $bindable()
	}: { chat: Chat; scheduled: readonly OutboxRow[]; height: number } = $props();
	const { t } = $derived(chat.props);
	const draft = $derived(chat.draft.value);
	const plan = $derived(chat.drafting ? chat.open.current?.plan : undefined);

	const measure = (node: HTMLElement) => {
		const update = () => {
			height = Math.ceil(node.getBoundingClientRect().height);
		};
		update();
		// Reserve transcript space outside the dock's resize delivery cycle.
		let frame = 0;
		const observer = new ResizeObserver(() => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(update);
		});
		observer.observe(node);
		return () => {
			cancelAnimationFrame(frame);
			observer.disconnect();
			height = 0;
		};
	};
</script>

<div
	{@attach measure}
	class="floating-dock absolute inset-x-0 top-px z-25 max-h-[min(40dvh,14rem)] divide-y divide-border overflow-auto rounded-t-2xl border border-input bg-muted"
	style="transform: translate3d(0, -100%, 0);"
	data-composer-dock
>
	{#each chat.draft.aside as aside}
		<div class="flex items-center gap-1 px-2 py-1 text-xs">
			<span class="min-w-0 flex-1 truncate">
				{aside.text || aside.files[0]?.name || aside.stored_files[0]?.name || t('Attached message')}
			</span>
			<Button
				variant="outline"
				disabled={chat.revising}
				onclick={() => {
					chat.draft.recover(aside, 'restore');
					chat.focus();
				}}
			>
				{t('Restore draft')}
			</Button>
			<IconButton
				label={t('Discard draft')}
				title={undefined}
				icon="lucide:x"
				icon_class="size-4"
				disabled={chat.revising}
				onclick={() => chat.draft.recover(aside, 'discard')}
			/>
		</div>
	{/each}
	{#if draft.selection !== null && draft.selection.ids.length > 0}
		{@const { model, ids, summary } = draft.selection}
		<div class="flex items-center justify-between gap-2 px-3 py-1.5 text-xs" data-selection-chip>
			<span class="flex min-w-0 items-center gap-1.5 text-foreground">
				<Icon name="lucide:sparkles" class="size-3.5 shrink-0 text-brand-text" />
				<span class="truncate font-medium">
					{summary ?? `${model} · ${ids.length} ${t('selected')}`}
				</span>
			</span>
			<button
				type="button"
				class="hit-expand grid size-5 shrink-0 cursor-pointer place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
				aria-label={t('Remove')}
				onclick={() => chat.draft.edit({ selection: null })}
				data-selection-dismiss
			>
				<Icon name="lucide:x" class="size-3.5" />
			</button>
		</div>
	{/if}
	{#if draft.files.length + draft.stored_files.length > 0}
		<div class="px-2.5">
			<Attachments
				files={[...draft.stored_files, ...draft.files]}
				file_href={chat.file_href}
				{t}
				on_remove={(file) =>
					chat.draft.edit({
						files: draft.files.filter((one) => one !== file),
						stored_files: draft.stored_files.filter((one) => one !== file)
					})}
			/>
		</div>
	{/if}
	{#if plan}
		<PlanCards
			{plan}
			place="draft"
			starting={chat.plan_act === 'executing'}
			empty={chat.draft.empty}
			running={chat.open.status === 'running'}
			on_revise={() => chat.draft.edit({ mode: 'plan' })}
			on_execute={() => chat.plan('executing')}
			on_discard={() => chat.plan('discarding')}
			{t}
		/>
	{/if}
	{#if scheduled.length > 0}<Scheduled {chat} rows={scheduled} />{/if}
</div>

<style>
	.floating-dock {
		contain: layout style paint;
	}
</style>
