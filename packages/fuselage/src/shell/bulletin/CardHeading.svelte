<!--
@component
A card's description across its grouped reports (never hiding newly arrived reports) and compact ticket links.
-->
<script lang="ts">
	import { Icon } from '@norbital-ai/ui';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { Stack } from '@norbital-ai/ui/layout';
	import type {
		ImprovementReport,
		ThreadSummary,
		TicketLink
	} from '../../protocol/bulletin.ts';
	import LinkedTickets from './LinkedTickets.svelte';
	import { age } from './labels.ts';

	let {
		thread,
		reports,
		links = [],
		onNavigate,
		t
	}: {
		thread: ThreadSummary;
		reports: readonly ImprovementReport[];
		links?: readonly TicketLink[];
		onNavigate: (href: string) => void;
		t: (key: string) => string;
	} = $props();

	let whole = $state(false);
	watch(
		() => thread.id,
		() => {
			whole = false;
		}
	);
	const storedDescription = $derived(thread.description?.trim() ?? '');
	const primary = $derived(
		reports.length > 0 ? (reports[0]?.text.trim() ?? '') : storedDescription
	);
	const showPrimary = $derived(primary !== '' && primary.replace(/\s+/g, ' ') !== thread.title);
	const extraReports = $derived(reports.slice(1));
	const expandable = $derived(
		(showPrimary && (primary.length > 140 || primary.includes('\n'))) ||
			extraReports.length > 2 ||
			extraReports.some((report) => report.text.length > 140 || report.text.includes('\n'))
	);
	const hasDescription = $derived(showPrimary || extraReports.length > 0);
</script>

{#if hasDescription || links.length > 0}
	<Stack gap="xs">
		{#if hasDescription}
			<div class="flex flex-col items-start gap-1.5">
				{#if showPrimary}
					<p
						class={[
							'text-sm break-words whitespace-pre-wrap text-muted-foreground',
							!whole && 'line-clamp-2'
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
									<span class="font-normal text-muted-foreground"
										>· {age(extra.created_at, t)}</span
									>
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
			<LinkedTickets {links} {onNavigate} {t} />
		{/if}
	</Stack>
{/if}
