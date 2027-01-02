<!-- @component What is known of a connection's health: its link, its syncs and its sends, each under its own heading. -->
<script lang="ts">
	import { format } from '@norbital-ai/ui';
	import { Stack } from '@norbital-ai/ui/layout';
	import type { HealthFact, HealthGroup, HealthValue } from './connection-fsm.kernel.ts';

	let {
		facts,
		t,
		locale
	}: { facts: readonly HealthFact[]; t: (key: string) => string; locale: string } = $props();

	const GROUPS: readonly { readonly group: HealthGroup; readonly title: string }[] = [
		{ group: 'connection', title: 'Connection' },
		{ group: 'sync', title: 'Sync' },
		{ group: 'sends', title: 'Sends in the last day' }
	];
	const valueOf = (value: HealthValue): string => {
		switch (value.kind) {
			case 'instant':
				return format({ kind: 'instant' }, value.at, { locale });
			case 'count':
				return String(value.count);
			case 'seconds':
				return t('{seconds} s').replace('{seconds}', String(value.seconds));
			case 'text':
				return t(value.text);
		}
	};
</script>

{#each GROUPS as { group, title } (group)}
	{@const of_group = facts.filter((fact) => fact.group === group)}
	{#if of_group.length > 0}
		<Stack gap="xs">
			<h4 class="text-overline">{t(title)}</h4>
			<dl class="grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
				{#each of_group as fact (fact.label)}
					<dt class="min-w-0 break-words text-muted-foreground">{t(fact.label)}</dt>
					<dd class="line-clamp-3 min-w-0 text-right break-words text-foreground tabular-nums">
						{valueOf(fact.value)}
					</dd>
				{/each}
			</dl>
		</Stack>
	{/if}
{/each}
