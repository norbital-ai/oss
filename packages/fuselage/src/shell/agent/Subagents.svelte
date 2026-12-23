<!-- The sub-agents of a conversation, each one line that opens it; the finished ones fold under Completed. -->
<script lang="ts">
	import type { create_disclosure } from '@norbital-ai/ui/behaviors';
	import { tick } from 'svelte';
	import { SvelteMap } from 'svelte/reactivity';
	import AgentChild from './AgentChild.svelte';
	import type { Chat } from './chat.svelte.ts';
	import Chevron from './Chevron.svelte';
	import type { SidePanel } from './side-panel.svelte.ts';
	import type { childStatus } from './view.ts';

	let {
		chat,
		side,
		ids,
		completed
	}: {
		chat: Chat;
		side: SidePanel;
		ids: readonly string[];
		/** The Completed group's own fold, which outlives a visit to one sub-agent. */
		completed: ReturnType<typeof create_disclosure>;
	} = $props();
	const { t } = $derived(chat.props);
	/** Null until a sub-agent's transcript answers. */
	const states = new SvelteMap<string, ReturnType<typeof childStatus> | null>();
	const loading = $derived(ids.every((id) => states.get(id) == null));
	const working = $derived(ids.filter((id) => states.get(id) === 'running').length);
	const done = $derived(ids.filter((id) => states.get(id) === 'done'));
	// keyed rows move into the completed group without restarting their live reads
	const ordered = $derived([...ids.filter((id) => states.get(id) !== 'done'), ...done]);
	let list = $state<HTMLElement | null>(null);
	function moved(id: string, state: ReturnType<typeof childStatus> | null): void {
		const focused = list?.ownerDocument.activeElement?.closest<HTMLElement>('[data-subagent]');
		const folds = state === 'done' && !completed.open && focused?.dataset['subagent'] === id;
		states.set(id, state);
		if (folds)
			void tick().then(() =>
				list?.querySelector<HTMLElement>('[data-subagent-completed-toggle]')?.focus()
			);
	}
</script>

<section class="min-w-0" data-rail="tasks">
	<div class="mb-2 flex min-h-8 items-center justify-between gap-2 text-sm text-muted-foreground">
		<h3>{t('Subagents')}</h3>
		<span
			class="tabular-nums"
			data-subagent-summary
			aria-live="polite"
			aria-atomic="true"
			aria-label={loading
				? t('Loading…')
				: t('{working} of {total} subagents working')
						.replace('{working}', String(working))
						.replace('{total}', String(ids.length))}
		>
			{loading ? '…' : working}/{ids.length}
		</span>
	</div>
	<ul bind:this={list} id="agent-children" class="-mx-2 grid">
		{#each ordered as id (id)}
			{@const finished = states.get(id) === 'done'}
			{#if id === done[0]}
				<li class="min-w-0">
					<button
						{...completed.trigger_attrs()}
						class="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-sm:min-h-11"
						aria-controls={done.map((one) => `agent-child-${one}`).join(' ')}
						data-subagent-completed-toggle
					>
						<Chevron open={completed.open} class="size-3.5" />
						{t('Completed')} <span class="tabular-nums">{done.length}</span>
					</button>
				</li>
			{/if}
			<li
				id={`agent-child-${id}`}
				class="min-w-0"
				data-subagent-completed={finished ? '' : undefined}
				hidden={finished && !completed.open}
			>
				<AgentChild
					{chat}
					{id}
					compact
					on_open={() => side.open_agent(id, true)}
					on_state={(state) => moved(id, state)}
				/>
			</li>
		{/each}
	</ul>
</section>
