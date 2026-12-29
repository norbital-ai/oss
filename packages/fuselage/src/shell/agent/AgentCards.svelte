<!-- What a sub-agent waits for the person to allow, answered as the main agent's own cards are. `named` says whose it is. -->
<script lang="ts">
	import { observe } from '@norbital-ai/ui/effect';
	import { TranscriptReadAnswer } from '../api-types.ts';
	import AgentAvatar from './AgentAvatar.svelte';
	import type { Chat } from './chat.svelte.ts';
	import ConfirmCard from './ConfirmCard.svelte';
	import { Confirmations } from './confirmations.svelte.ts';

	let { chat, id, named = false }: { chat: Chat; id: string; named?: boolean } = $props();
	const { ctx, t } = $derived(chat.props);
	// svelte-ignore state_referenced_locally
	const confirmations = new Confirmations(chat);
	const transcript = observe(() =>
		chat.props.fuselage.observe({ read: { m: 'transcript', a: [id] } }, TranscriptReadAnswer)
	);
	const rows = $derived(transcript.current?.rows ?? []);
	const title = $derived(rows.find((row) => row.role === 'user')?.text?.split('\n')[0]);
	const cards = $derived(
		rows.flatMap((row) =>
			(row.state === 'confirm' || row.state === 'approved') && row.call !== undefined
				? [{ row, call: row.call }]
				: []
		)
	);
</script>

{#each cards as { row, call } (row.id)}
	{#if named}<p class="mb-1.5 flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
			<AgentAvatar {id} /><span class="truncate" {title}>{title || t('Sub-agent')}</span>
		</p>{/if}
	<div
		class="overflow-clip rounded-xl border border-border bg-popover"
		data-role="confirm"
		data-confirm-agent={id}
	>
		<ConfirmCard
			{ctx}
			{call}
			approved={row.state === 'approved'}
			busy={confirmations.busy(row)}
			problem={confirmations.problem(row)}
			answer={(approve, approval) => confirmations.answer(row, approve, approval)}
			{t}
		/>
	</div>
{/each}
