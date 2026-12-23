<!--
	What a script did, on one rail: a line per call the host recorded. A call or a short cycle of calls that ran again and
	again is one line, opening to its rounds.
-->
<script lang="ts">
	import { Icon } from '@norbital-ai/ui';
	import type { ScriptTraceEntry } from '../../protocol/schema.ts';
	import Chevron from './Chevron.svelte';
	import { stepArgs, stepView, type StepView, type TraceFlowNode } from './steps.ts';

	let { flow, t }: { flow: readonly TraceFlowNode[]; t: (key: string) => string } = $props();

	/** The most rounds a repeated line lists. */
	const LISTED = 24;
	const duration = (ms: number) =>
		ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
	const words = (step: StepView) =>
		step.target === '' ? t(step.verb) : `${t(step.verb)} ${step.target}`;
	/** A call's summary without the target its line already names. */
	const detailOf = (summary: string | undefined, target: string) => {
		const found = (summary ?? '').trim(),
			named = target.trim();
		const prefix = [`${named.replace(/\s+/g, '_')}: `, `${named}: `].find(
			(name) => named !== '' && found.startsWith(name)
		);
		return found.slice(prefix?.length ?? 0);
	};
	const callOf = (call: ScriptTraceEntry) => {
		const { verb, target } = stepView(call.tool, stepArgs(call.args));
		const detail = detailOf(call.summary, target);
		return { ok: call.ok, text: `${target || t(verb)}${detail === '' ? '' : ` (${detail})`}` };
	};
	const lineOf = (node: TraceFlowNode) =>
		node.kind === 'cycle'
			? {
					icon: 'lucide:repeat',
					verb: t('Repeated'),
					target: node.steps.map(words).join(' → '),
					title: node.steps.map(words).join(' → '),
					detail: node.ok ? '' : `${node.failedCount} ${t('failed')}`,
					found: undefined
				}
			: {
					icon: node.icon,
					verb: t(node.verb),
					target: node.target,
					title: words(node),
					detail: detailOf(node.summary, node.target),
					found: node.summary
				};
	const roundsOf = (node: TraceFlowNode) =>
		node.kind === 'cycle'
			? node.iterations.slice(0, LISTED).map((calls) => ({
					ms: calls.reduce((ms, call) => ms + call.ms, 0),
					title: undefined,
					calls: calls.map(callOf)
				}))
			: node.entries.slice(0, LISTED).map((call) => ({
					ms: call.ms,
					title: call.summary ?? call.args ?? '',
					calls: [{ ok: call.ok, text: detailOf(call.summary, node.target) || call.args || 'ok' }]
				}));
</script>

{#snippet head(node: TraceFlowNode)}
	{@const line = lineOf(node)}
	<span
		class="min-w-0 truncate {node.ok ? 'text-foreground' : 'text-destructive'}"
		title={line.title}
	>
		<span class="font-medium">{line.verb}</span>
		{#if line.target !== ''}<span class="text-muted-foreground"> {line.target}</span>{/if}
	</span>
	{#if node.count > 1}
		<span
			class="shrink-0 rounded bg-muted px-1.5 py-0 font-mono text-tiny text-muted-foreground tabular-nums"
			data-loop-badge
		>
			×{node.count}
		</span>
	{/if}
	{#if line.detail !== ''}
		<span aria-hidden="true" class="shrink-0 text-muted-foreground/50">·</span>
		<span
			class="font-mono text-micro {node.kind === 'cycle'
				? 'shrink-0'
				: `min-w-0 truncate ${node.count > 1 ? 'max-w-44' : 'max-w-48'}`} {node.ok
				? 'text-muted-foreground'
				: 'text-destructive'}"
			title={line.found}
		>
			{line.detail}
		</span>
	{/if}
	<span class="ml-auto shrink-0 font-mono text-micro text-muted-foreground/75 tabular-nums">
		{duration(node.ms)}
	</span>
{/snippet}

<ol class="relative min-w-0 py-0.5 text-micro" data-tool-trace>
	{#each flow as node, index (node.key)}
		{@const last = index === flow.length - 1}
		{@const cycle = node.kind === 'cycle'}
		<li
			class="relative flex min-w-0 gap-2.5 {last ? '' : 'pb-2'}"
			data-trace-tool={node.kind === 'cycle' ? 'cycle' : node.tool}
			data-trace-ok={node.ok}
			data-trace-cycle-count={cycle ? node.count : undefined}
			data-trace-loop-count={!cycle && node.count > 1 ? node.count : undefined}
		>
			{#if !last}
				<span
					aria-hidden="true"
					class="pointer-events-none absolute top-4 bottom-0 left-[9px] w-px bg-border/80"
				></span>
			{/if}
			<span
				class="relative z-10 mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border bg-background {node.ok
					? 'border-border/80 text-muted-foreground'
					: 'border-destructive/50 text-destructive'}"
			>
				<Icon name={node.ok ? lineOf(node).icon : 'lucide:circle-alert'} class="size-3" />
			</span>
			<div class="min-w-0 flex-1">
				{#if node.count > 1}
					<details class="min-w-0">
						<summary
							class="flex min-w-0 cursor-pointer list-none items-center gap-1.5 py-0.5 [&::-webkit-details-marker]:hidden"
						>
							{@render head(node)}
							<Chevron class="size-3 text-muted-foreground/60" />
						</summary>
						<ol
							class="mt-1 border-l border-border/60 pl-2.5 text-micro text-muted-foreground {cycle
								? 'space-y-1'
								: 'space-y-0.5'}"
						>
							{#each roundsOf(node) as round, at (at)}
								<li class="flex min-w-0 gap-2 {cycle ? 'items-baseline' : 'items-center'}">
									<span class="shrink-0 font-mono text-tiny opacity-70 tabular-nums">
										#{at + 1}
									</span>
									<span class="min-w-0 flex-1 truncate font-mono" title={round.title}>
										{#each round.calls as call, place (place)}
											{#if place > 0}<span class="opacity-50"> → </span>{/if}
											<span class={call.ok ? '' : 'text-destructive'}>{call.text}</span>
										{/each}
									</span>
									<span class="shrink-0 font-mono text-tiny opacity-70 tabular-nums">
										{duration(round.ms)}
									</span>
								</li>
							{/each}
							{#if node.count > LISTED}
								<li class="font-mono text-tiny opacity-70">+{node.count - LISTED} {t('more')}</li>
							{/if}
						</ol>
					</details>
				{:else}
					<div class="flex min-w-0 items-center gap-1.5 py-0.5">{@render head(node)}</div>
				{/if}
			</div>
		</li>
	{/each}
</ol>
