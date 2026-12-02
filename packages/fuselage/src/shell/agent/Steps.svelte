<!--
	A run of tool steps, the agent panel's and each sub-agent's: one quiet line per step (its own icon, what it did in
	words, on what, how long), opening to that tool's own view (`ToolBody`). A failed step is red and says why in one line
	(the whole reason on hover). A piece of reasoning opens to its text.
-->
<script lang="ts">
	import { SvelteSet } from 'svelte/reactivity';
	import { create_stick_to_bottom } from '@norbital-ai/ui/behaviors';
	import { CodeEditor, Icon, type UiContext } from '@norbital-ai/ui';
	import type { AgentRow } from '../../protocol/wire.ts';
	import ToolBody from './ToolBody.svelte';
	import Attachments from './Attachments.svelte';
	import { checkOf, failureOf, reportView, stepArgs, stepView, type StepView } from './view.ts';

	let {
		ctx,
		steps,
		t,
		activity = false,
		working = false,
		file_href,
		opened = new SvelteSet<string>(),
		open_page,
		on_open_subagent
	}: {
		ctx: UiContext;
		steps: readonly AgentRow[];
		t: (key: string) => string;
		activity?: boolean;
		/** Whether this step group is actively streaming: caps height and keeps the latest step in view. */
		working?: boolean;
		file_href?: (id: string) => string;
		/** The steps a reader opened: only those render their tabs. The panel's own, so a regrouped run keeps them open. */
		opened?: SvelteSet<string>;
		/** Takes the person's tab to a page a step opened: offered on that step's line, again later. */
		open_page?: ((path: string) => void) | undefined;
		/** Opens a spawned subagent in the Session panel directly from its task step. */
		on_open_subagent?: ((id: string) => void) | undefined;
	} = $props();

	const tail = create_stick_to_bottom({ threshold: 24 });
	const viewOf = (s: AgentRow): StepView =>
		s.tool === undefined
			? { icon: 'lucide:brain', verb: 'Thought', target: '' }
			: stepView(s.tool.name, stepArgs(s.tool.args), s.tool.view);
	const active = (s: AgentRow) => s.tool?.running === true || s.state === 'streaming';
	const duration = (ms: number) =>
		ms < 1000 ? `${Math.round(ms)}ms` : ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`;
	/** A failed tool call that was retried and succeeded later in the same group stays quiet. */
	const retriedIds = $derived.by(() => {
		const out = new Set<string>();
		const succeededLater = new Set<string>();
		for (let i = steps.length - 1; i >= 0; i--) {
			const step = steps[i];
			const tool = step?.tool;
			if (step === undefined || tool === undefined) continue;
			if (!tool.failed && tool.running !== true) succeededLater.add(tool.name);
			else if (tool.failed && checkOf(tool) === null && succeededLater.has(tool.name))
				out.add(step.id);
		}
		return out;
	});
</script>

<ol
	{@attach !activity && working ? tail.viewport : undefined}
	class={activity
		? 'min-w-0 w-full space-y-1'
		: 'mt-1.5 ml-1 max-h-72 min-w-0 space-y-0.5 overflow-y-auto overscroll-contain border-l border-border pl-3 pr-1'}
	data-steps-list
>
	{#each steps as s (s.id)}
		{@const report = reportView(s)}
		{@const v = report ?? viewOf(s)}
		{@const tool = s.tool}
		{@const check = checkOf(tool)}
		{@const rawFailed = tool?.failed === true && check === null}
		{@const retried = rawFailed && retriedIds.has(s.id)}
		{@const failed = rawFailed && !retried}
		{@const reason = failureOf(tool)}
		{@const found =
			check === null
				? ''
				: [
						check.typeErrors > 0 ? `${check.typeErrors} ${t('type errors')}` : '',
						check.testsFailed ? t('Tests failed') : ''
					]
						.filter((part) => part !== '')
						.join(' · ')}
		<li
			data-step
			data-tool={tool?.name}
			data-report={s.report?.conversation}
			data-step-icon={v.icon}
			data-step-retried={retried || undefined}
			data-step-state={active(s) ? 'running' : failed ? 'failed' : 'done'}
		>
			<details
				class="group/step min-w-0 w-full"
				open={opened.has(s.id)}
				ontoggle={(e) => (e.currentTarget.open ? opened.add(s.id) : opened.delete(s.id))}
			>
				<summary
					class="flex min-w-0 min-h-7 w-full pointer-coarse:min-h-11 cursor-pointer list-none items-center rounded-md transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden {activity
						? 'gap-3 py-2.5 text-sm'
						: 'gap-2 -ml-1.5 px-1.5 py-1 text-xs'} {failed
						? 'text-destructive'
						: retried
							? 'text-muted-foreground/75 hover:text-foreground'
							: 'text-muted-foreground hover:text-foreground'}"
				>
					<Icon
						name={failed
							? 'lucide:circle-alert'
							: retried
								? 'lucide:rotate-ccw'
								: active(s)
									? 'lucide:loader-circle'
									: found !== ''
										? 'lucide:shield-alert'
										: v.icon}
						class="shrink-0 {activity ? 'size-4.5' : 'size-3.5'} {active(s)
							? 'animate-spin text-brand motion-reduce:animate-none'
							: ''} {found !== '' ? 'text-tone-warning-text' : ''}"
					/>
					{#if failed}
						<span class="min-w-0 truncate font-medium" title={reason}>{reason}</span>
					{:else}
						<span
							class="shrink-0 {activity ? '' : 'font-medium'} {active(s)
								? 'agent-shimmer'
								: retried
									? 'text-muted-foreground/75'
									: 'text-foreground'}"
							>{t(v.verb)}</span
						>
						{#if (found || v.target) !== ''}<span
								class="min-w-0 truncate {activity
									? 'opacity-80'
									: 'rounded border border-border/60 bg-muted/60 px-1.5 py-0 font-mono text-[11px] text-muted-foreground'}"
								title={found || v.target}
								data-step-found={found !== '' || undefined}>{found || v.target}</span
							>{/if}
						{#if retried}
							<span
								class="shrink-0 rounded bg-tone-warning-bg px-1.5 py-0 font-mono text-[11px] text-tone-warning-text"
								title={reason}
							>
								{t('retried')}
							</span>
						{/if}
						{#if on_open_subagent !== undefined && tool?.child !== undefined}
							{@const childId = tool.child}
							<button
								type="button"
								class="shrink-0 rounded border border-border bg-transparent px-1.5 py-0 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
								onclick={(event) => {
									event.preventDefault();
									on_open_subagent(childId);
								}}
								data-inspect-subagent={childId}>{t('Inspect')}</button
							>
						{/if}
						{#if open_page !== undefined && tool?.navigation !== undefined}
							{@const go = open_page}
							{@const path = tool.navigation}
							<button
								type="button"
								class="shrink-0 rounded-sm px-1 text-foreground underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
								onclick={(event) => {
									event.preventDefault();
									go(path);
								}}
								data-open-page>{t('Open page')}</button
							>
						{/if}
					{/if}
					{#if tool?.ms !== undefined && tool.ms >= 10}<span
							class="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground/75 tabular-nums">{duration(tool.ms)}</span
						>{:else}<span class="ml-auto"></span>{/if}
					{#if !activity}<Icon
							name="lucide:chevron-right"
							class="size-3 shrink-0 opacity-45 transition-transform duration-[var(--motion-base)] ease-spring-snappy group-open/step:rotate-90 motion-reduce:transition-none"
						/>{/if}
				</summary>
				{#if opened.has(s.id)}
					<div class="mt-1 mb-2 grid min-w-0 w-full grid-cols-1 gap-1.5 text-xs">
						{#if report !== null}
							<div class="max-h-56 overflow-auto rounded-md text-micro" data-step-pane="output">
								<CodeEditor
									value={report.message}
									readonly
									wrap
									min_height="0"
									language="plaintext"
									aria-label={t('Output')}
								/>
							</div>
						{:else if tool === undefined}
							<p class="whitespace-pre-wrap wrap-anywhere text-muted-foreground italic" data-reasoning>
								{s.reasoning}
							</p>
						{:else}
							<ToolBody {ctx} {tool} view={v} {t} />
							{#if file_href !== undefined && (s.files?.length ?? 0) > 0}
								<Attachments files={s.files ?? []} {file_href} {t} />
							{/if}
						{/if}
					</div>
				{/if}
			</details>
		</li>
	{/each}
</ol>

<style>
	/* the active step's words: a light band sweeping across muted text (still under reduced motion) */
	.agent-shimmer {
		background: linear-gradient(
				90deg,
				var(--color-muted-foreground) 35%,
				var(--color-foreground) 50%,
				var(--color-muted-foreground) 65%
			)
			0 0 / 250% 100%;
		-webkit-background-clip: text;
		background-clip: text;
		color: transparent;
		animation: agent-shimmer 1.8s linear infinite;
	}
	@keyframes agent-shimmer {
		from {
			background-position: 100% 0;
		}
		to {
			background-position: -150% 0;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.agent-shimmer {
			animation: none;
			color: var(--color-muted-foreground);
		}
	}
</style>
