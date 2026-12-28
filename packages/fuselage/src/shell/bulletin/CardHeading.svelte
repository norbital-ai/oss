<!--
@component
What a card is about: its #number and title (renamed in place), its description across ALL grouped reports (never hiding
newly arrived reports), linked tickets, and report count metadata.
-->
<script lang="ts">
	import { Badge, Icon } from '@norbital-ai/ui';
	import { create_inline_edit } from '@norbital-ai/ui/behaviors';
	import { Cluster, Stack } from '@norbital-ai/ui/layout';
	import {
		cardPath,
		type ImprovementReport,
		type TicketLink
	} from '../../protocol/bulletin.ts';
	import type { CardPart } from './card.ts';
	import { age, STATUS } from './labels.ts';

	let {
		api,
		thread,
		reports,
		links = [],
		busy,
		act,
		onNavigate,
		t
	}: CardPart & {
		reports: readonly ImprovementReport[];
		links?: readonly TicketLink[];
		onNavigate: (href: string) => void;
	} = $props();

	const edit = create_inline_edit({
		value: () => thread.title,
		disabled: () => busy,
		commit: (_id, text) => {
			const title = text.trim();
			if (title !== '' && title !== thread.title) act((id) => api.renameImprovement(id, title));
		}
	});
	let whole = $state(false);
	const primary = $derived(reports[0]?.text.trim() ?? '');
	const extraReports = $derived(reports.slice(1));
	const expandable = $derived(
		primary.length > 140 || primary.includes('\n') || extraReports.length > 0
	);
</script>

<Stack gap="xs">
	{#if edit.is_editing(thread.id)}
		<input
			{@attach edit.input}
			{...edit.input_attrs()}
			class="-mx-1 min-w-0 rounded-sm bg-muted px-1 text-heading text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
			aria-label={t('Cluster title')}
			maxlength={120}
		/>
	{:else}
		<div class="group flex min-w-0 items-start gap-1.5">
			<h2 class="min-w-0 text-heading break-words text-foreground">
				<span class="mr-1.5 font-mono text-sm font-medium text-muted-foreground tabular-nums"
					>#{thread.number}</span
				>
				<span>{thread.title}</span>
			</h2>
			<button
				type="button"
				class="grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:opacity-100"
				aria-label={t('Rename cluster')}
				title={t('Rename cluster')}
				disabled={busy}
				onclick={() => edit.begin(thread.id, 'imperative')}
			>
				<Icon name="lucide:pencil" class="size-3.5" />
			</button>
		</div>
	{/if}
	{#if (primary !== '' && primary.replace(/\s+/g, ' ') !== thread.title) || extraReports.length > 0}
		<div class="flex flex-col items-start gap-1.5">
			{#if primary !== ''}
				<p
					class={[
						'text-sm break-words whitespace-pre-wrap text-muted-foreground',
						!whole && 'line-clamp-2 max-h-12 overflow-hidden'
					]}
				>
					{primary}
				</p>
			{/if}
			{#if extraReports.length > 0}
				<ul
					class="flex w-full flex-col gap-1.5 border-l-2 border-border pl-2.5"
					aria-label={t('Additional reports')}
				>
					{#each whole ? extraReports : extraReports.slice(-2) as extra (extra.id)}
						<li class="flex flex-col gap-0.5 text-xs text-muted-foreground">
							<span class="font-medium text-foreground">
								{extra.by ?? t('System')}
								<span class="font-normal text-muted-foreground">· {age(extra.created_at, t)}</span>
							</span>
							<p class={['break-words whitespace-pre-wrap', !whole && 'line-clamp-2']}>
								{extra.text}
							</p>
						</li>
					{/each}
				</ul>
			{/if}
			{#if expandable}
				<button
					type="button"
					class="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
					aria-expanded={whole}
					onclick={() => (whole = !whole)}
				>
					<Icon name={whole ? 'lucide:chevron-up' : 'lucide:chevron-down'} class="size-3" />
					{whole ? t('Show less') : t('Show full description')}
				</button>
			{/if}
		</div>
	{/if}
	{#if links.length > 0}
		<Cluster gap="xs" class="pt-0.5">
			{#each links as link (`${link.kind}:${link.direction}:${link.id}`)}
				{@const st = STATUS[link.status]}
				<button
					type="button"
					onclick={() => onNavigate(cardPath(link.id))}
					class="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-xs text-foreground transition-colors hover:border-foreground/30 hover:bg-accent"
				>
					<Icon
						name={link.kind === 'solved_by' ? 'lucide:corner-down-right' : 'lucide:link-2'}
						class="size-3 shrink-0 text-muted-foreground"
					/>
					<span class="shrink-0 text-muted-foreground">
						{t(
							link.kind === 'solved_by'
								? link.direction === 'outgoing'
									? 'Solved by'
									: 'Solves'
								: link.direction === 'outgoing'
									? 'References'
									: 'Referenced by'
						)}
					</span>
					<span class="shrink-0 font-mono font-medium">#{link.number}</span>
					<span class="max-w-44 truncate">{link.title}</span>
					<Badge variant={st.variant} class="shrink-0">{t(st.label)}</Badge>
				</button>
			{/each}
		</Cluster>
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
		· {age(thread.updated_at, t)}
	</p>
</Stack>
