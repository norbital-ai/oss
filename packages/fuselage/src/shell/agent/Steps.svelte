<!--
	A run of tool steps, the agent panel's and each sub-agent's: one quiet line per step (its own icon, what it did in
	words, on what, how long), opening to that tool's own view (`ToolBody`). A failed step is red and says why in one line
	(the whole reason on hover). A piece of reasoning opens to its text.
-->
<script lang="ts">
	import { SvelteSet } from 'svelte/reactivity';
	import { create_stick_to_bottom } from '@norbital-ai/ui/behaviors';
	import { Icon, type UiContext } from '@norbital-ai/ui';
	import type { AgentRow } from '../../protocol/wire.ts';
	import Attachments from './Attachments.svelte';
	import Chevron from './Chevron.svelte';
	import CodePane from './CodePane.svelte';
	import Shimmer from './Shimmer.svelte';
	import ToolBody from './ToolBody.svelte';
	import { checkOf, failedCalls, failureOf, reportView, stepping, toolView } from './steps.ts';

	let {
		ctx,
		steps,
		t,
		activity = false,
		working = false,
		file_href,
		opened = new SvelteSet<string>(),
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
		/** Opens a spawned subagent in the Session panel directly from its task step. */
		on_open_subagent?: ((id: string) => void) | undefined;
	} = $props();

	const tail = create_stick_to_bottom({ threshold: 24 });
	const failures = $derived(failedCalls(steps));
	const thought = { icon: 'lucide:brain', verb: 'Thought', target: '' };
	/** `retried`: a call that failed and later succeeded in the same group, which stays quiet. */
	const stateOf = (s: AgentRow): 'running' | 'failed' | 'retried' | 'done' =>
		stepping(s)
			? 'running'
			: failures.has(s.id)
				? 'failed'
				: s.tool?.failed === true && checkOf(s.tool) === null
					? 'retried'
					: 'done';
	/** What a check found, in words; '' for any other step and for a clean check. */
	const findings = (tool: AgentRow['tool']) => {
		const check = checkOf(tool);
		if (check === null) return '';
		return [
			check.typeErrors > 0 ? `${check.typeErrors} ${t('type errors')}` : '',
			check.testsFailed ? t('Tests failed') : ''
		]
			.filter((part) => part !== '')
			.join(' · ');
	};
	const duration = (ms: number) =>
		ms < 1000
			? `${Math.round(ms)}ms`
			: ms < 10_000
				? `${(ms / 1000).toFixed(1)}s`
				: `${Math.round(ms / 1000)}s`;
</script>

<ol
	{@attach !activity && working ? tail.viewport : undefined}
	class={activity
		? 'min-w-0 w-full space-y-1'
		: working
			? 'mt-1.5 ml-1 max-h-72 min-w-0 space-y-0.5 overflow-y-auto overscroll-contain border-l border-border pl-3 pr-1'
			: 'mt-1.5 ml-1 min-w-0 space-y-0.5 border-l border-border pl-3 pr-1'}
	data-steps-list
>
	{#each steps as s (s.id)}
		{@const tool = s.tool}
		{@const report = reportView(s)}
		{@const v = report ?? (tool === undefined ? thought : toolView(tool))}
		{@const state = stateOf(s)}
		{@const reason = failureOf(tool)}
		{@const found = findings(tool)}
		{@const target = found || v.target}
		{@const seen = s.files?.filter((file) => file.seen) ?? []}
		<li
			data-step
			data-tool={tool?.name}
			data-report={s.report?.conversation}
			data-step-icon={v.icon}
			data-step-retried={state === 'retried' || undefined}
			data-step-state={state === 'retried' ? 'done' : state}
		>
			<details
				class="min-w-0 w-full"
				open={opened.has(s.id)}
				ontoggle={(e) => (e.currentTarget.open ? opened.add(s.id) : opened.delete(s.id))}
			>
				<summary
					class="flex min-w-0 min-h-7 w-full pointer-coarse:min-h-9 cursor-pointer list-none items-center rounded-md transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden {activity
						? 'gap-3 py-2.5 text-sm'
						: 'gap-2 -ml-1.5 px-1.5 py-1 text-xs'} {state === 'failed'
						? 'text-destructive'
						: state === 'retried'
							? 'text-muted-foreground/75 hover:text-foreground'
							: 'text-muted-foreground hover:text-foreground'}"
				>
					<Icon
						name={state === 'failed'
							? 'lucide:circle-alert'
							: state === 'retried'
								? 'lucide:rotate-ccw'
								: state === 'running'
									? 'lucide:loader-circle'
									: found !== ''
										? 'lucide:shield-alert'
										: v.icon}
						class="shrink-0 {activity ? 'size-4.5' : 'size-3.5'} {state === 'running'
							? 'animate-spin text-brand motion-reduce:animate-none'
							: ''} {found !== '' ? 'text-tone-warning-text' : ''}"
					/>
					{#if state === 'failed'}
						<span class="min-w-0 truncate font-medium" title={reason}>{reason}</span>
					{:else}
						{#if state === 'running'}
							<Shimmer class="shrink-0 {activity ? '' : 'font-medium'}">{t(v.verb)}</Shimmer>
						{:else}
							<span
								class="shrink-0 {activity ? '' : 'font-medium'} {state === 'retried'
									? 'text-muted-foreground/75'
									: 'text-foreground'}">{t(v.verb)}</span
							>
						{/if}
						{#if target !== ''}<span
								class="min-w-0 truncate {activity
									? 'opacity-80'
									: 'rounded border border-border/60 bg-muted/60 px-1.5 py-0 font-mono text-[11px] text-muted-foreground'}"
								title={target}
								data-step-found={found !== '' || undefined}>{target}</span
							>{/if}
						{#if state === 'retried'}
							<span
								class="shrink-0 rounded bg-tone-warning-bg px-1.5 py-0 font-mono text-[11px] text-tone-warning-text"
								title={reason}
							>
								{t('retried')}
							</span>
						{/if}
						{#if on_open_subagent !== undefined && tool?.child !== undefined}
							{@const child = tool.child}
							<button
								type="button"
								class="shrink-0 rounded border border-border bg-transparent px-1.5 py-0 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
								onclick={(event) => {
									event.preventDefault();
									on_open_subagent(child);
								}}
								data-inspect-subagent={child}>{t('Inspect')}</button
							>
						{/if}
					{/if}
					<span class="ml-auto flex shrink-0 items-center gap-2">
						{#if file_href !== undefined && seen.length > 0}<Attachments
								files={seen}
								{file_href}
								{t}
								look="thumbnail"
							/>{/if}
						<span class="font-mono text-[11px] text-muted-foreground/75 tabular-nums"
							>{tool?.ms !== undefined && tool.ms >= 10 ? duration(tool.ms) : ''}</span
						>
					</span>
					{#if !activity}<Chevron class="size-3 opacity-45" />{/if}
				</summary>
				{#if opened.has(s.id)}
					<div class="mt-1 mb-2 grid min-w-0 w-full grid-cols-1 gap-1.5 text-xs">
						{#if report !== null}
							<CodePane value={report.message} label={t('Output')} pane="output" />
						{:else if tool === undefined}
							<p class="whitespace-pre-wrap wrap-anywhere text-muted-foreground italic" data-reasoning>
								{s.reasoning}
							</p>
						{:else}
							<ToolBody {ctx} {tool} {t} />
							{#if file_href !== undefined && s.files !== undefined && s.files.length > 0}
								<Attachments files={s.files} {file_href} {t} />
							{/if}
						{/if}
					</div>
				{/if}
			</details>
		</li>
	{/each}
</ol>
