<!-- An opened `run_js` step: what the script called, what was wrong with it, what it returned, then the script and its logs. -->
<script lang="ts">
	import { Icon } from '@norbital-ai/ui';
	import type { AgentRow } from '../../protocol/wire.ts';
	import Chevron from './Chevron.svelte';
	import CodePane from './CodePane.svelte';
	import { object_of, objects_of, parse_json, text_of } from './json.ts';
	import ResultView from './ResultView.svelte';
	import { compressTraceFlow, stepArgs } from './steps.ts';
	import TraceFlow from './TraceFlow.svelte';

	let { tool, t }: { tool: NonNullable<AgentRow['tool']>; t: (key: string) => string } = $props();

	const LOGS = 'Logs:\n';
	const flow = $derived(compressTraceFlow(tool.trace ?? []));
	const input = $derived(object_of(stepArgs(tool.args)));
	const script = $derived(typeof input['stored_script'] === 'string' ? '' : text_of(input['code']));
	const result = $derived(parse_json(tool.result));
	const diagnostics = $derived(objects_of(object_of(result)['diagnostics']));
	/** The engine writes a script's answer as text: its value, then any warnings, then what it logged. */
	const returned = $derived.by(() => {
		if (tool.failed || object_of(result)['error'] !== undefined) return { value: null, logs: '' };
		const text = typeof result === 'string' ? result : (tool.result ?? '');
		const at = text.indexOf(`\n\n${LOGS}`);
		const logs = at === -1 ? '' : text.slice(at + 2 + LOGS.length);
		const value = (
			(at === -1 ? text : text.slice(0, at)).split('\n\nWarnings:\n', 1)[0] ?? ''
		).trim();
		if (value.startsWith(LOGS)) return { value: null, logs: value.slice(LOGS.length) };
		return { value: value === '' || value === 'null' ? null : (parse_json(value) ?? value), logs };
	});
	let raw = $state(false);
	const disclosure =
		'flex cursor-pointer list-none items-center gap-1.5 rounded-sm py-1 text-micro text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden';
</script>

<div class="grid min-w-0 grid-cols-1 gap-1.5" data-tool-view="run_js">
	{#if flow.length > 0}<TraceFlow {flow} {t} />{/if}
	{#if diagnostics.length > 0}
		<ul
			class="grid gap-1 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-micro"
			data-tool-diagnostics
		>
			{#each diagnostics as { code, line, message }, at (at)}
				<li class="flex min-w-0 gap-2 text-destructive">
					<span class="shrink-0 font-mono">
						{text_of(code)}{typeof line === 'number' ? ` L${line}` : ''}
					</span>
					<span class="min-w-0 break-words">{text_of(message)}</span>
				</li>
			{/each}
		</ul>
	{/if}
	{#if returned.value !== null}
		<details
			class="min-w-0 border-t border-border/50 pt-1"
			open={flow.length === 0}
			data-step-pane="data"
		>
			<summary class={disclosure}>
				<Chevron />
				<span class="font-medium">{t('Result')}</span>
				<button
					type="button"
					class="ml-auto rounded px-1.5 py-0 font-mono text-tiny transition-colors {raw
						? 'bg-accent text-foreground'
						: 'text-muted-foreground/70 hover:text-foreground'}"
					onclick={(e) => {
						e.preventDefault();
						raw = !raw;
					}}
					data-result-raw-toggle
				>
					{raw ? t('Formatted') : 'JSON'}
				</button>
			</summary>
			<div class="mt-1 min-w-0"><ResultView value={returned.value} {raw} {t} /></div>
		</details>
	{/if}
	{#if script !== '' || returned.logs !== ''}
		<details class="min-w-0 border-t border-border/50 pt-1" data-script-disclosure>
			<summary class={disclosure}>
				<Icon name="lucide:code" class="size-3 shrink-0" />
				<span>{t('Inspect script')}</span>
			</summary>
			<div class="mt-1 grid min-w-0 grid-cols-1 gap-1.5">
				{#if script !== ''}
					<CodePane
						value={script}
						language="javascript"
						label={t('Code')}
						pane="code"
						class="max-h-64"
					/>
				{/if}
				{#if returned.logs !== ''}
					<CodePane value={returned.logs} label={t('Console')} pane="console" class="max-h-40" />
				{/if}
			</div>
		</details>
	{/if}
</div>
