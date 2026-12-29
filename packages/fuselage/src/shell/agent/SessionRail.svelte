<!--
	The session beside the chat: its files, its sub-agents and automation runs while they work, and folds for the context,
	what it changed and the MCP servers it may use. One sub-agent opens over all of it, whole.
-->
<script lang="ts">
	import { Icon, Progress } from '@norbital-ai/ui';
	import { create_disclosure, watch } from '@norbital-ai/ui/behaviors';
	import type { AgentRow } from '../../protocol/wire.ts';
	import { humanise, usd } from '../i18n.ts';
	import AgentChild from './AgentChild.svelte';
	import Attachments from './Attachments.svelte';
	import { background_runs } from './background-runs.svelte.ts';
	import ChangeList from './ChangeList.svelte';
	import type { Chat } from './chat.svelte.ts';
	import IconButton from './IconButton.svelte';
	import ModelPicker from './ModelPicker.svelte';
	import RailFold from './RailFold.svelte';
	import { slide, type SidePanel } from './side-panel.svelte.ts';
	import Subagents from './Subagents.svelte';
	import { token_count as k } from './usage.ts';
	import { background, ORB_LABEL, runState } from './view.ts';

	let { chat, side }: { chat: Chat; side: SidePanel } = $props();
	const { t } = $derived(chat.props);
	const { open, models } = $derived(chat);
	const session = $derived(side.session);
	const receipts = $derived(chat.rows.flatMap((row) => row.receipts ?? []));
	const tasks = $derived(background(chat.rows));
	const agents = $derived(tasks.filter((task) => task.kind === 'agent').map((task) => task.id));
	const runs = $derived(tasks.filter((task) => task.kind === 'run').map((task) => task.id));
	const run_ids = $derived(runs.join(' '));
	// svelte-ignore state_referenced_locally
	const live = background_runs(chat.props, () => (session === null ? '' : run_ids));
	const completed = create_disclosure();
	watch(
		() => open.id,
		() => completed.hide()
	);
	const step_in = $derived(session?.stepped === true ? 120 : 0);
	const meter = $derived(chat.meter);
	const picks_model = $derived(side.narrow && open.writable && models.several);
	/** What the context holds and cost: `part` counts within the line before it. */
	const usage: readonly { name: string; value: string; part?: boolean }[] = $derived([
		{ name: 'Input', value: k(meter.input) },
		{ name: 'from cache', value: k(meter.cached), part: true },
		{ name: 'Output', value: k(meter.output) },
		{ name: 'reasoning', value: k(meter.reasoning), part: true },
		...(meter.cost === null ? [] : [{ name: 'Cost', value: usd(meter.cost, 4) }])
	]);
	const muted_button = 'text-muted-foreground hover:text-foreground';
</script>

{#snippet bar(width: string)}
	<Progress
		value={meter.percent ?? 0}
		class="h-1.5 {width}"
		aria-label={t('Context window used')}
	/>
{/snippet}

{#snippet files_of(
	files: NonNullable<AgentRow['files']>,
	words: { title: string; none: string; add: string },
	add: () => void
)}
	<div class="mb-2 flex min-h-8 items-center justify-between gap-2">
		<h3 class="text-sm text-muted-foreground">{words.title}</h3>
		{#if !open.thread && !open.automation}<IconButton
				class={muted_button}
				label={words.add}
				icon="lucide:plus"
				icon_class="size-4"
				onclick={add}
			/>{:else if files.length > 0}<span class="text-xs text-muted-foreground tabular-nums"
				>{files.length}</span
			>{/if}
	</div>
	{#if files.length === 0}<p class="text-sm leading-6 text-muted-foreground">{words.none}</p>
	{:else}<Attachments {files} file_href={chat.file_href} {t} look="rail" />{/if}
{/snippet}

{#if session !== null}
	<aside
		bind:this={side.element}
		transition:slide={{ x: 6, duration: 160 }}
		class="absolute top-2.5 right-2.5 bottom-2.5 z-30 flex w-[calc(100%-1.25rem)] shrink-0 @5xl:relative @5xl:inset-auto @5xl:my-2.5 @5xl:mr-2.5 @5xl:max-w-none {session.agent ===
		null
			? 'max-w-[23rem] @5xl:w-[21rem]'
			: 'max-w-[30rem] @5xl:w-[30rem]'} flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-deep"
		aria-label={t('Session')}
		data-agent-rail
	>
		<div
			class="flex min-h-10 shrink-0 items-center justify-between gap-1 border-b border-border px-3.5 py-2"
		>
			<p class="text-xs font-medium text-foreground">
				{t(session.agent === null ? 'Session' : 'Subagents')}
			</p>
			<span class="flex-1"></span>
			<!-- the panel glyph, not a second × beside the sheet's own -->
			<IconButton
				class="size-7 shrink-0 {muted_button}"
				label={t('Close')}
				icon="lucide:panel-right-close"
				icon_class="size-4"
				onclick={side.close}
				data-rail-close
			/>
		</div>
		{#if session.agent !== null}
			<div
				class="min-h-0 flex-1 overflow-auto"
				in:slide={{ x: 4, duration: step_in }}
				data-rail-view="agent"
			>
				{#key session.agent}<AgentChild
						{chat}
						id={session.agent}
						on_back={side.back_to_agents}
					/>{/key}
			</div>
		{:else}
			<div
				class="grid min-h-0 flex-1 content-start auto-rows-max divide-y divide-border overflow-auto px-4 [&>section]:py-3.5"
				in:slide={{ x: -4, duration: step_in }}
				data-rail-view="overview"
			>
				{#if picks_model}
					<section class="flex min-w-0 items-center justify-between gap-2">
						<h3 class="text-sm text-muted-foreground">{t('Model')}</h3>
						<ModelPicker {models} {t} />
					</section>
				{/if}
				<section class="min-w-0" data-rail="inputs">
					{@render files_of(
						open.window.inputs,
						{
							title: t('Input'),
							none: t('Files you share appear here.'),
							add: t('Attach files')
						},
						() => chat.picker?.click()
					)}
					{#if chat.draft.value.files.length > 0}<p
							class="mt-2 text-xs text-muted-foreground"
							role="status"
						>
							{chat.draft.value.files.length}
							{t('ready to send')}
						</p>{/if}
				</section>
				<section class="min-w-0" data-rail="outputs">
					{@render files_of(
						open.window.outputs,
						{
							title: t('Outputs'),
							none: t('Ask Norbius to create a file.'),
							add: t('Create a file')
						},
						side.create_file
					)}
				</section>
				{#if agents.length > 0}<Subagents {chat} {side} ids={agents} {completed} />{/if}
				{#if runs.length > 0}
					<section class="min-w-0" data-rail="runs">
						<h3 class="mb-2 text-sm text-muted-foreground">{t('Automations')}</h3>
						<ul class="grid gap-1">
							{#each runs as id (id)}
								{@const { view: run, failed = false } = live.current?.get(id) ?? {}}
								{@const state = run === undefined ? null : runState(run.status)}
								<li
									class="flex min-h-10 min-w-0 items-center gap-2 text-sm"
									data-run={id}
									data-run-state={state}
								>
									<Icon name="lucide:zap" class="size-4 shrink-0 text-muted-foreground" />
									<span class="min-w-0 flex-1 truncate" title={run?.automation}
										>{run === undefined
											? t('Automation run')
											: humanise(run.automation.replaceAll('.', ' '))}</span
									>
									<span
										class="shrink-0 text-xs {failed ? 'text-destructive' : 'text-muted-foreground'}"
										>{state !== null
											? t(ORB_LABEL[state === 'running' ? 'working' : state])
											: failed
												? t('Status unavailable')
												: t('Loading…')}</span
									>
									{#if state === 'running'}<IconButton
											class="shrink-0 text-muted-foreground"
											label={t('Stop run')}
											icon="lucide:square"
											icon_class="size-3.5 fill-current"
											onclick={() => chat.stop_run(id)}
											data-run-stop
										/>{/if}
								</li>
							{/each}
						</ul>
					</section>
				{/if}
				<div data-rail="context">
					<RailFold
						title={t('Context')}
						aside={meter.percent === null ? '—' : `${Math.round(meter.percent)}%`}
					>
						{#snippet gauge()}{@render bar('w-10')}{/snippet}
						<div class="grid gap-2">
							<p class="text-muted-foreground">
								{t(
									'How much of this conversation the assistant can still keep in mind. Older messages are summarized when it fills.'
								)}
							</p>
							<div class="grid gap-1">
								<div class="flex items-baseline justify-between gap-2 tabular-nums">
									<span class="text-muted-foreground">{t('Context')}</span>
									<span>{k(meter.context)} / {k(meter.window)}</span>
								</div>
								{@render bar('w-full')}
							</div>
							<dl class="grid gap-1 tabular-nums">
								{#if models.chosen !== null && !picks_model}<div class="flex justify-between gap-2">
										<dt class="text-muted-foreground">{t('Model')}</dt>
										<dd class="min-w-0 truncate" data-context-model>
											{models.label(models.chosen)}
										</dd>
									</div>{/if}
								{#each usage as { name, value, part = false } (name)}
									<div class="flex justify-between gap-2 {part ? 'pl-3' : ''}">
										<dt class="text-muted-foreground">{t(name)}</dt>
										<dd>{value}</dd>
									</div>
								{/each}
							</dl>
						</div>
					</RailFold>
				</div>
				<div data-rail="changes">
					<RailFold
						title={t('Changes')}
						aside={receipts.length === 0 ? '' : String(receipts.length)}
					>
						{#if receipts.length > 0}<ChangeList {receipts} icon="lucide:circle-check" {t} />
						{:else}<p class="text-muted-foreground">{t('Nothing changed yet.')}</p>{/if}
					</RailFold>
				</div>
				{#if models.connectors.length > 0}
					<div data-rail="connectors">
						<RailFold
							title={t('Connectors')}
							aside={`${models.connectors.length} ${t('connected')}`}
						>
							<ul class="grid gap-1.5">
								{#each models.connectors as { name, description } (name)}
									<li class="flex min-w-0 items-center gap-2" data-connector={name}>
										<span class="size-1.5 shrink-0 rounded-full bg-success"></span>
										<span class="min-w-0 flex-1 truncate">{humanise(name)}</span>
										{#if description !== ''}<span class="min-w-0 truncate text-muted-foreground"
												>{description}</span
											>{/if}
									</li>
								{/each}
							</ul>
						</RailFold>
					</div>
				{/if}
			</div>
		{/if}
	</aside>
{/if}
