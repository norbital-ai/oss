<!--
@component
Dedicated linked and referenced issues panel for a Bulletin ticket: separates Solved by / Solves, incoming
"Referenced by" backlinks (other tickets or people referencing this issue), and outgoing "References" (manual or
auto-detected related issues), with live status badges, attribution and one-click navigation.
-->
<script lang="ts">
	import { Badge, Icon } from '@norbital-ai/ui';
	import { cardPath, type TicketLink } from '../../protocol/bulletin.ts';
	import { age, STATUS } from './labels.ts';

	let {
		links,
		onNavigate,
		t
	}: {
		links: readonly TicketLink[];
		onNavigate: (href: string) => void;
		t: (key: string) => string;
	} = $props();

	const solved = $derived(links.filter((link) => link.kind === 'solved_by'));
	const referencedBy = $derived(
		links.filter((link) => link.kind === 'reference' && link.direction === 'incoming')
	);
	const references = $derived(
		links.filter((link) => link.kind === 'reference' && link.direction === 'outgoing')
	);
	const groups = $derived(
		[
			{
				key: 'solved',
				label: t('Solved by / Solves'),
				icon: 'lucide:corner-down-right',
				items: solved
			},
			{
				key: 'incoming',
				label: t('Referenced by'),
				icon: 'lucide:arrow-down-left',
				items: referencedBy
			},
			{
				key: 'outgoing',
				label: t('References'),
				icon: 'lucide:link-2',
				items: references
			}
		].filter((group) => group.items.length > 0)
	);
</script>

{#if groups.length > 0}
	<section
		aria-label={t('Linked & referenced issues')}
		data-linked-tickets
		class="flex flex-col gap-2 rounded-lg border border-border bg-muted/20 p-2.5"
	>
		<div class="flex items-center justify-between gap-2 px-0.5">
			<span class="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
				<Icon name="lucide:git-branch" class="size-3.5 text-muted-foreground" />
				{t('Linked & referenced issues')}
			</span>
			<span class="font-mono text-micro text-muted-foreground tabular-nums">{links.length}</span>
		</div>
		<div class="flex flex-col gap-2">
			{#each groups as group (group.key)}
				<div class="flex flex-col gap-1" data-link-group={group.key}>
					<p class="px-0.5 text-[11px] font-medium text-muted-foreground">
						{group.label} ({group.items.length})
					</p>
					<ul class="flex flex-col gap-1">
						{#each group.items as link (`${link.kind}:${link.direction}:${link.id}`)}
							{@const st = STATUS[link.status]}
							<li>
								<button
									type="button"
									data-linked-ticket={link.id}
									onclick={() => onNavigate(cardPath(link.id))}
									class="group flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-border/80 bg-card px-2.5 py-1.5 text-left text-xs transition-colors hover:border-foreground/25 hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
								>
									<span class="flex min-w-0 flex-1 items-center gap-1.5">
										<Icon name={group.icon} class="size-3.5 shrink-0 text-muted-foreground" />
										{#if link.kind === 'solved_by'}
											<span class="shrink-0 text-muted-foreground">
												{t(link.direction === 'outgoing' ? 'Solved by' : 'Solves')}
											</span>
										{/if}
										<span class="shrink-0 font-mono font-medium text-foreground tabular-nums"
											>#{link.number}</span
										>
										<span class="min-w-0 flex-1 truncate text-foreground" title={link.title}
											>{link.title}</span
										>
									</span>
									<span class="flex shrink-0 items-center gap-1.5">
										<span class="hidden text-micro text-muted-foreground sm:inline">
											{link.by === 'Norbius' ? t('Auto-linked') : link.by} · {age(link.at, t)}
										</span>
										<Badge variant={st.variant}>{t(st.label)}</Badge>
										<Icon
											name="lucide:chevron-right"
											class="size-3.5 text-muted-foreground/70 transition-transform group-hover:translate-x-0.5"
										/>
									</span>
								</button>
							</li>
						{/each}
					</ul>
				</div>
			{/each}
		</div>
	</section>
{/if}
