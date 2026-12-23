<!-- Messages not for the assistant: one quiet block, folded to its count and last message, opening to each sender and text. -->
<script lang="ts">
	import { Icon } from '@norbital-ai/ui';
	import type { Attachment } from 'svelte/attachments';
	import type { SvelteSet } from 'svelte/reactivity';
	import type { AgentRow } from '../../protocol/wire.ts';
	import Attachments from './Attachments.svelte';
	import Chevron from './Chevron.svelte';
	import type { Decided } from './decisions.ts';
	import Decisions from './Decisions.svelte';
	import DecisionToggle from './DecisionToggle.svelte';
	import { said } from './transcript-items.ts';

	let {
		rows,
		decision,
		opened,
		file_href,
		measure,
		t
	}: {
		rows: readonly [AgentRow, ...AgentRow[]];
		decision: Decided | undefined;
		opened: SvelteSet<string>;
		file_href: (id: string) => string;
		measure: Attachment<HTMLElement>;
		t: (key: string) => string;
	} = $props();
</script>

<li
	{@attach measure}
	data-role="ignored"
	data-decision={decision?.event.id}
	data-action={decision?.d.action}
	class="ml-auto flex w-fit max-w-[85%] items-start gap-1.5 rounded-md border border-dashed border-border/80 px-3 py-2 text-xs text-muted-foreground"
>
	<details class="group/aside min-w-0" data-aside>
		<summary
			class="flex cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden"
		>
			<Icon name="lucide:message-circle-off" class="size-3.5 shrink-0" />
			<span class="shrink-0 font-medium" data-aside-count>
				{`${rows.length} ${t(rows.length === 1 ? 'message not for the assistant' : 'messages not for the assistant')}`}
			</span>
			<span class="truncate opacity-70 group-open/aside:hidden" data-aside-last>
				{said(rows.at(-1) ?? rows[0])}
			</span>
			<Chevron />
		</summary>
		<ul class="mt-1 space-y-1">
			{#each rows as row (row.id)}
				<li class="break-words whitespace-pre-wrap" data-role="user" data-triage="ambient">
					<span class="opacity-70">{row.author ? `${row.author}: ` : ''}</span><span data-text>
						{row.text}
					</span>{#if row.files?.length}<Attachments files={row.files} {file_href} {t} />{/if}
				</li>
			{/each}
		</ul>
		{#if decision !== undefined && opened.has(decision.event.id)}<Decisions {decision} {t} />{/if}
	</details>
	{#if decision !== undefined}<DecisionToggle
			{decision}
			class="ml-auto shrink-0"
			{opened}
			{t}
		/>{/if}
</li>
