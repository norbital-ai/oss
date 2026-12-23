<!--
	What a tool step shows when opened: each tool in its own terms, never an input and an output side by side: a source edit
	its diff, a script its flow and what it returned, a search its results. A tool with no view of its own shows its data.
-->
<script lang="ts">
	import { CodeDiff, StructuredData, type UiContext } from '@norbital-ai/ui';
	import type { AgentRow } from '../../protocol/wire.ts';
	import CodePane from './CodePane.svelte';
	import { object_of, parse_json, text_of } from './json.ts';
	import ScriptBody from './ScriptBody.svelte';
	import { languageOf, stepArgs } from './steps.ts';
	import WaitBody from './WaitBody.svelte';

	let {
		ctx,
		tool,
		t
	}: { ctx: UiContext; tool: NonNullable<AgentRow['tool']>; t: (key: string) => string } = $props();

	const data = $derived(parse_json(tool.result)),
		out = $derived(object_of(data));
	/** A clipped result does not parse: its escapes undone, it reads as written. */
	const raw = $derived((tool.result ?? '').replaceAll('\\n', '\n').replaceAll('\\"', '"'));
	/** A compact diff's two sides: kept and `-` lines before, kept and `+` lines after; an `@@` line stands in both. */
	const sides = (diff: string) => {
		const lines = diff.split('\n');
		const without = (mark: '+' | '-') =>
			lines
				.filter((line) => !line.startsWith(mark))
				.map((line) => (line.startsWith('@') ? line : line.slice(1)))
				.join('\n');
		return { before: without('+'), after: without('-') };
	};
</script>

{#snippet code(value: string, language: 'javascript' | 'json' | 'plaintext' = 'plaintext')}
	<CodePane {value} {language} label={t('Code')} pane="code" class="max-h-56 rounded-md border" />
{/snippet}

{#if tool.changes !== undefined && tool.changes.length > 0}
	<div class="grid max-h-72 gap-1 overflow-auto" data-step-pane="diff">
		{#each tool.changes as file, index (index)}
			<CodeDiff path={file.path} {...sides(file.diff)} language={languageOf(file.path)} />
		{/each}
	</div>
{:else if tool.name === 'run_js'}
	<ScriptBody {tool} {t} />
{:else if tool.name === 'wait'}
	<WaitBody answer={out} {t} />
{:else if tool.name === 'describe_workspace'}
	{@render code(
		text_of(out['body']) ||
			text_of(out['text']) ||
			(Array.isArray(out['lines']) ? out['lines'].join('\n') : '') ||
			(typeof data === 'string' ? data : raw)
	)}
{:else if tool.name === 'workspace_read' && typeof data === 'string'}
	<!-- OpenCode's read: what it read and which lines, then the lines -->
	{@const [range = '', ...lines] = data.split('\n')}
	{@const path = text_of(object_of(stepArgs(tool.args))['path'])}
	<div class="grid grid-cols-1 gap-1" data-tool-view="workspace_read">
		<p class="truncate font-mono text-micro text-muted-foreground">{range}</p>
		{#if lines.length > 0}{@render code(lines.join('\n'), languageOf(path))}{/if}
	</div>
{:else if ['workspace_list_dir', 'workspace_grep', 'workspace_glob'].includes(tool.name)}
	<pre class="max-h-96 overflow-auto font-mono text-micro" data-step-pane="tree">{tool.result}</pre>
{:else if data !== null}
	<div class="max-h-56 overflow-auto rounded-md border" data-step-pane="data">
		<StructuredData {ctx} value={data} name={t('Output')} frame={false} />
	</div>
{:else if tool.result !== undefined && tool.result !== ''}
	{@render code(raw)}
{/if}
