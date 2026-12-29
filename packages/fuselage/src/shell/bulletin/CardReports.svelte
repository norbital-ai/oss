<!--
@component
The reports grouped on a card, behind a button that counts them: an administrator splits one off to a card of its own,
merges them all into another card, or links/reassigns this ticket as solved by another ticket.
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
		hosted = true,
		busy,
		act,
		onNavigate,
		t
	}: CardPart & {
		reports: readonly ImprovementReport[];
		/** The cards it may be merged into or linked to, itself among them. */
		others: readonly ThreadSummary[];
		hosted?: boolean;
		onNavigate: (href: string) => void;
	} = $props();

	const closed = $derived(STATUS[thread.status].lane === 'closed');
	const targets = $derived(
		others
			.filter(({ id, status }) => id !== thread.id && status !== 'dismissed')
			.map(({ id, number, title, status }) => ({
				value: id,
				label: `#${number} ${title} (${t(STATUS[status].label)})`
			}))
	);
	type ActionMode = 'closed' | 'merge' | 'link';
	let mode = $state<ActionMode>('closed');
	let target = $state('');
	let closeOnLink = $state(true);

	const merge = (into: string) => {
		mode = 'closed';
		target = '';
		act((id) =>
			api.mergeThreads(id, into).pipe(
				Effect.map(() => {
					onNavigate(cardPath(into));
					return null;
				})
			)
		);
	};

	const linkTo = (into: string) => {
		mode = 'closed';
		target = '';
		act((id) => api.linkImprovement(id, into, { kind: 'solved_by', close: closeOnLink }));
	};
</script>

<Popover.Root>
	<Popover.Trigger>
		{#snippet child({ props })}
			<Button
				{...props}
				variant="ghost"
				class="h-8 px-2 text-xs text-muted-foreground hover:text-foreground"
				aria-label={`${t('Grouped reports')} (${reports.length})`}
				hint={t('Grouped reports')}
			>
				<Icon name="lucide:layers" class="size-4" />
				<span class="tabular-nums">{reports.length}</span>
			</Button>
		{/snippet}
	</Popover.Trigger>
	<Popover.Content align="end" class="w-96 max-w-[calc(100vw-2rem)] p-0">
		<Inline justify="between" gap="xs" class="border-b border-border px-3 py-2">
			<h3 class="text-sm font-medium text-foreground">{t('Grouped reports')}</h3>
			{#if targets.length > 0}
				<Inline gap="xs">
					<Button
						variant="ghost"
						class="h-7 px-2 text-xs"
						onclick={() => {
							mode = mode === 'link' ? 'closed' : 'link';
							target = '';
						}}
					>
						<Icon name="lucide:link-2" class="size-3.5" />{t('Solved by…')}
					</Button>
					{#if hosted && !closed}
						<Button
							variant="ghost"
							class="h-7 px-2 text-xs"
							onclick={() => {
								mode = mode === 'merge' ? 'closed' : 'merge';
								target = '';
							}}
						>
							<Icon name="lucide:git-merge" class="size-3.5" />{t('Merge into…')}
						</Button>
					{/if}
				</Inline>
			{/if}
		</Inline>
		{#if mode === 'merge'}
			<Inline gap="sm" class="border-b border-border px-3 py-2">
				<Combobox
					class="min-w-0 flex-1"
					aria-label={t('Merge into cluster')}
					searchable
					placeholder={t('Pick target cluster…')}
					options={targets}
					value={target}
					on_change={(next) => (target = next ?? '')}
				/>
				<Button disabled={busy || target === ''} onclick={() => merge(target)}>{t('Merge')}</Button>
			</Inline>
		{:else if mode === 'link'}
			<div class="flex flex-col gap-2 border-b border-border px-3 py-2">
				<Inline gap="sm">
					<Combobox
						class="min-w-0 flex-1"
						aria-label={t('Link as solved by ticket')}
						searchable
						placeholder={t('Pick ticket that solves this…')}
						options={targets}
						value={target}
						on_change={(next) => (target = next ?? '')}
					/>
					<Button disabled={busy || target === ''} onclick={() => linkTo(target)}
						>{t('Link')}</Button
					>
				</Inline>
				{#if !closed}
					<label class="flex items-center gap-2 text-xs text-muted-foreground">
						<input type="checkbox" bind:checked={closeOnLink} />
						<span>{t('Close this ticket and move subscribers to the linked ticket')}</span>
					</label>
				{/if}
			</div>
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
							{#if hosted && reports.length > 1 && !closed}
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
