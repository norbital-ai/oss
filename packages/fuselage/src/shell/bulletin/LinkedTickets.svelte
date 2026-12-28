<!--
@component
Compact inline links to related Bulletin tickets (Solved by / Solves, Referenced by, References).
-->
<script lang="ts">
	import { Badge, Icon } from '@norbital-ai/ui';
	import { cardPath, type TicketLink } from '../../protocol/bulletin.ts';
	import { STATUS } from './labels.ts';

	let {
		links,
		onNavigate,
		t
	}: {
		links: readonly TicketLink[];
		onNavigate: (href: string) => void;
		t: (key: string) => string;
	} = $props();

	const order = (link: TicketLink): number =>
		link.kind === 'solved_by' ? 0 : link.direction === 'incoming' ? 1 : 2;
	const ordered = $derived(links.toSorted((a, b) => order(a) - order(b)));

	const relationOf = (link: TicketLink): { readonly icon: string; readonly label: string } => {
		if (link.kind === 'solved_by') {
			return {
				icon: 'lucide:corner-down-right',
				label: t(link.direction === 'outgoing' ? 'Solved by' : 'Solves')
			};
		}
		return {
			icon: link.direction === 'incoming' ? 'lucide:arrow-down-left' : 'lucide:link-2',
			label: t(link.direction === 'incoming' ? 'Referenced by' : 'References')
		};
	};
</script>

{#if ordered.length > 0}
	<div
		role="group"
		aria-label={t('Linked & referenced issues')}
		data-linked-tickets
		class="flex flex-wrap items-center gap-1.5"
	>
		{#each ordered as link (`${link.kind}:${link.direction}:${link.id}`)}
			{@const st = STATUS[link.status]}
			{@const rel = relationOf(link)}
			<button
				type="button"
				data-linked-ticket={link.id}
				title={`${rel.label} #${link.number} ${link.title} (${t(st.label)})`}
				onclick={() => onNavigate(cardPath(link.id))}
				class="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border/80 bg-muted/30 px-2 py-1 text-xs text-foreground transition-colors hover:border-foreground/25 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
			>
				<Icon name={rel.icon} class="size-3 shrink-0 text-muted-foreground" />
				<span class="shrink-0 text-muted-foreground">{rel.label}</span>
				<span class="shrink-0 font-mono font-medium tabular-nums">#{link.number}</span>
				<span class="max-w-44 truncate">{link.title}</span>
				<Badge variant={st.variant} class="shrink-0">{t(st.label)}</Badge>
			</button>
		{/each}
	</div>
{/if}
