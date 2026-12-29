<!--
	A delegated sub-agent, read-only but for the cards it waits on: `compact`, one line in the session panel's list
	(its mark, task and state) that opens it; otherwise its whole view in the session panel — its task,
	steps as they land (the panel's own `Steps`), what it changed and made, its exchange with the delegating agent
	(a question it stopped on, the answer it got) and its answer. Sub-agents run detached and several at once; one spawns
	none of its own, so nothing nests. It reads the child as the panel reads its own conversation: a live transcript whose
	streaming and running rows say it works.
-->
<script lang="ts">
	import { everySecond } from '../seconds.ts';
	import { observe } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { Button, elapsed_text, Icon, ReadonlyMarkdown } from '@norbital-ai/ui';
	import { TranscriptReadAnswer } from '../api-types.ts';
	import AgentAvatar from './AgentAvatar.svelte';
	import AgentCards from './AgentCards.svelte';
	import Attachments from './Attachments.svelte';
	import ChangeList from './ChangeList.svelte';
	import type { Chat } from './chat.svelte.ts';
	import Chevron from './Chevron.svelte';
	import IconButton from './IconButton.svelte';
	import Steps from './Steps.svelte';
	import { childStatus, exchangeOf } from './view.ts';

	let {
		chat,
		id,
		compact = false,
		on_open,
		on_back,
		on_state
	}: {
		chat: Chat;
		id: string;
		/** One line that opens the sub-agent (`on_open`), instead of its whole view. */
		compact?: boolean;
		on_open?: () => void;
		on_back?: () => void;
		/** Hears each state it reaches, null until its transcript answers. */
		on_state?: (status: ReturnType<typeof childStatus> | null) => void;
	} = $props();
	const { ctx, t } = $derived(chat.props);

	const transcript = observe(() =>
		chat.props.fuselage.observe({ read: { m: 'transcript', a: [id] } }, TranscriptReadAnswer)
	);
	const rows = $derived(transcript.current?.rows ?? []);
	const problem = $derived(transcript.error?.message);
	const task = $derived(rows.find((r) => r.role === 'user'));
	const title = $derived((task?.text ?? '').split('\n')[0] || t('Sub-agent'));
	const steps = $derived(
		rows.filter((r) => r.tool !== undefined || (r.role === 'assistant' && !!r.reasoning))
	);
	const status = $derived(
		problem !== undefined
			? 'failed'
			: transcript.current === undefined
				? null
				: childStatus(rows, transcript.current.status)
	);
	const model = $derived(rows.findLast((r) => r.usage?.model !== undefined)?.usage?.model);
	const started = $derived(Date.parse(task?.at ?? ''));
	const timed = $derived(status === 'running' && Number.isFinite(started));
	let now = $state(Date.now());
	watch(
		() => !compact && timed,
		(ticking) => {
			if (!ticking) return;
			now = Date.now();
			return everySecond((at) => (now = at));
		}
	);
	const receipts = $derived(rows.flatMap((r) => r.receipts ?? []));
	const made = $derived(
		rows
			.flatMap((r) => (r.role === 'tool' ? (r.files ?? []) : []))
			.filter((file) => file.seen === undefined)
	);
	const LABEL = {
		running: 'is working',
		asking: 'Waiting for an answer',
		waiting: 'Waiting for your approval',
		stopped: 'Stopped',
		failed: 'Failed',
		done: 'Done'
	} as const;
	const state_words = $derived(t(status === null ? 'Loading…' : LABEL[status]));
	/** A stop asked for and not yet seen: the button holds until the status says so, or the stop is refused. */
	let stopping = $state(false);
	function stop(): void {
		stopping = true;
		chat.control(true, id, () => (stopping = false));
	}
	watch([() => status, () => on_state], ([reached, hear]) => {
		hear?.(reached);
		if (reached !== 'running') stopping = false;
	});
</script>

{#snippet stopButton()}
	{#if status === 'running'}<IconButton
			class="shrink-0 text-muted-foreground"
			label={t('Stop sub-agent')}
			icon="lucide:square"
			icon_class="size-3.5 fill-current"
			disabled={stopping}
			onclick={stop}
			data-subagent-stop
		/>{/if}
{/snippet}

{#if compact}
	<!-- one line that opens it; a running one's Stop sits beside it (a button cannot hold another) -->
	<div
		class="flex w-full min-w-0 items-center"
		data-subagent={id}
		data-subagent-state={status ?? 'pending'}
	>
		<button
			type="button"
			class="flex min-h-9 min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-sm:min-h-11"
			onclick={on_open}
		>
			<AgentAvatar {id} />
			<span class="min-w-0 flex-1 truncate" title={task?.text}>{title}</span>
			{#if status !== 'running' && status !== 'done'}<span
					class="shrink-0 text-xs {status === 'failed'
						? 'text-destructive'
						: 'text-muted-foreground'}"
					title={problem}>{state_words}</span
				>{/if}
		</button>
		{@render stopButton()}
	</div>
{:else}
	<section class="grid text-sm" data-subagent-detail={id} data-subagent-state={status ?? 'pending'}>
		<header
			class="sticky top-0 z-10 flex min-h-14 min-w-0 items-center gap-2.5 border-b border-border bg-popover px-3.5 py-2.5"
		>
			<IconButton
				class="-ml-1 shrink-0 text-muted-foreground"
				label={t('Back to subagents')}
				title={undefined}
				icon="lucide:arrow-left"
				icon_class="size-4"
				onclick={on_back}
				data-rail-back
			/>
			<AgentAvatar {id} class="size-6" />
			<span class="min-w-0 flex-1 truncate font-medium" title={task?.text}>{title}</span>
			{#if model}<span class="max-w-[40%] truncate text-xs text-muted-foreground" title={model}
					>{model}</span
				>{/if}
			{@render stopButton()}
			{#if status === 'stopped'}<Button
					variant="ghost"
					class="shrink-0 px-2"
					onclick={() => chat.control(false, id)}
					data-subagent-resume><Icon name="lucide:play" class="size-3.5" />{t('Resume')}</Button
				>{/if}
		</header>
		<div class="grid grid-cols-1 gap-5 p-4">
			{#if problem !== undefined}<p role="alert" class="text-destructive">{problem}</p>{/if}
			<p class="border-b border-border pb-4 text-muted-foreground" data-subagent-elapsed>
				{#if timed}
					{t('Working for')} <span class="tabular-nums">{elapsed_text(now - started)}</span>
				{:else}{state_words}{/if}
			</p>
			{#if task?.text}<details class="text-xs" data-subagent-task>
					<summary
						class="flex cursor-pointer list-none items-center gap-2 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden"
						>{t('Task')}<Chevron /></summary
					>
					<p class="pt-2 whitespace-pre-wrap text-muted-foreground">{task.text}</p>
				</details>{/if}
			{#if steps.length > 0}<Steps {ctx} {steps} {t} activity file_href={chat.file_href} />{/if}
			{#if status === 'waiting'}<AgentCards {chat} {id} />{/if}
			<!-- what it changed in the workspace -->
			{#if receipts.length > 0}<ChangeList
					{receipts}
					icon="lucide:square-pen"
					class="gap-1"
					{t}
				/>{/if}
			<!-- the files it made -->
			{#if made.length > 0}<Attachments files={made} file_href={chat.file_href} {t} />{/if}
			<!-- its exchange with the delegating agent: a question it stopped on, the answer it got, then its own answer -->
			{#each exchangeOf(rows) as r (r.id)}
				{#if r.role === 'user'}
					<div class="grid gap-0.5 border-l-2 border-border pl-2" data-subagent-message>
						<span class="font-medium text-muted-foreground">{t('Main agent')}</span>
						<p class="whitespace-pre-wrap">{r.text}</p>
					</div>
				{:else if r.asked === true}
					<div
						class="grid gap-0.5 rounded-md border border-border bg-muted/40 px-2 py-1.5"
						data-subagent-question
					>
						<span class="flex items-center gap-1 font-medium"
							><Icon name="lucide:message-circle-question" class="size-3.5" />{t(
								'Asks the main agent'
							)}</span
						>
						<p class="whitespace-pre-wrap">{r.text}</p>
					</div>
				{:else}
					<div class="text-sm" data-subagent-answer><ReadonlyMarkdown value={r.text ?? ''} /></div>
				{/if}
			{/each}
		</div>
	</section>
{/if}
