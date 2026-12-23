<!--
@component
The reports grouped on a card, behind a button that counts them: an administrator splits one off to a card of its own,
or merges them all into another card.
-->
<script lang="ts">
	import { Button, Combobox, Icon, Popover } from '@norbital-ai/ui';
	import { Inline, Scroll } from '@norbital-ai/ui/layout';
	import { Effect } from 'effect';
	import { cardPath, type ImprovementReport, type ThreadSummary } from '../../protocol/bulletin.ts';
	import type { CardPart } from './card.ts';
	import { age, STATUS } from './labels.ts';

	let {
		api,
		thread,
		reports,
		others,
		busy,
		act,
		onNavigate,
		t
	}: CardPart & {
		reports: readonly ImprovementReport[];
		/** The cards it may be merged into, itself among them. */
		others: readonly ThreadSummary[];
		onNavigate: (href: string) => void;
	} = $props();

	const closed = $derived(STATUS[thread.status].lane === 'closed');
	const targets = $derived(
		others
			.filter(({ id, status }) => id !== thread.id && status !== 'dismissed')
			.map(({ id, title, status }) => ({
				value: id,
				label: `${title} (${t(STATUS[status].label)})`
			}))
	);
	/** The card picked to merge into, once an administrator asks to (`''`: none picked yet). */
	let target = $state<string | null>(null);

	const merge = (into: string) => {
		target = null;
		act((id) =>
			api.mergeThreads(id, into).pipe(
				Effect.map(() => {
					onNavigate(cardPath(into));
					return null;
				})
			)
		);
	};
</script>

<Popover.Root>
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
		<Inline justify="between" gap="sm" class="border-b border-border px-3 py-2">
			<h3 class="text-sm font-medium text-foreground">{t('Grouped reports')}</h3>
			{#if targets.length > 0 && !closed}
				<Button variant="ghost" onclick={() => (target = target === null ? '' : null)}>
					<Icon name="lucide:git-merge" class="size-3.5" />{t('Merge into…')}
				</Button>
			{/if}
		</Inline>
		{#if target !== null}
			{@const into = target}
			<Inline gap="sm" class="border-b border-border px-3 py-2">
				<Combobox
					class="min-w-0 flex-1"
					aria-label={t('Merge into cluster')}
					searchable
					placeholder={t('Pick target cluster…')}
					options={targets}
					value={into}
					on_change={(next) => (target = next ?? '')}
				/>
				<Button disabled={busy || into === ''} onclick={() => merge(into)}>{t('Merge')}</Button>
			</Inline>
		{/if}
		<Scroll name={t('Grouped reports')} max="standard">
			<ul class="divide-y divide-border">
				{#each reports as report (report.id)}
					<li class="flex flex-col gap-1 px-3 py-2">
						<div class="flex min-h-6 items-center justify-between gap-2">
							<span class="min-w-0 truncate text-meta">
								<span class="font-medium text-foreground">{report.by ?? t('System')}</span>
								{#if report.route !== null}
									· <code class="font-mono">{report.route}</code>
								{/if}
								· {age(report.created_at, t)}
							</span>
							{#if reports.length > 1 && !closed}
								<Button
									variant="ghost"
									class="h-6 px-2"
									disabled={busy}
									onclick={() => act((id) => api.splitReport(id, report.id))}
								>
									{t('Split')}
								</Button>
							{/if}
						</div>
						<p class="text-sm break-words whitespace-pre-wrap text-foreground">{report.text}</p>
						{#if report.files.length > 0}
							<span class="text-meta">
								<Icon name="lucide:paperclip" class="mr-1 inline size-3" />
								{report.files.length}
								{t(report.files.length === 1 ? 'attachment' : 'attachments')}
							</span>
						{/if}
					</li>
				{:else}
					<li class="px-3 py-2 text-meta">{t('No individual reports recorded.')}</li>
				{/each}
			</ul>
		</Scroll>
	</Popover.Content>
</Popover.Root>
