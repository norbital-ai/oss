<!--
	What a tool step shows when opened: each tool in its own terms, never an input and an output side by side. A read is its
	table under a toolbar of its conditions, a source edit its diff, the browser its address and page, a search its results,
	a check its verdicts, a script its code and what it returned. A tool with no view of its own shows its data.
-->
<script lang="ts" module>
	import { Schema } from 'effect';

	const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
	const decodeJson = Schema.decodeUnknownSync(Schema.Json);
</script>

<script lang="ts">
	import { Option } from 'effect';
	import {
		CodeDiff,
		CodeEditor,
		Icon,
		StructuredData,
		type UiContext
	} from '@norbital-ai/ui';
	import type { AgentRow } from '../../protocol/wire.ts';
	import { humanise } from '../i18n.ts';
	import ResultView from './ResultView.svelte';
	import {
		compressTraceFlow,
		languageOf,
		stepArgs,
		stepView,
		type StepView
	} from './view.ts';

	let {
		ctx,
		tool,
		view,
		t
	}: { ctx: UiContext; tool: NonNullable<AgentRow['tool']>; view: StepView; t: (key: string) => string } = $props();

	type Obj = Readonly<Record<string, unknown>>;
	const object = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
	const list = (v: unknown): readonly Obj[] => (Array.isArray(v) ? v.filter(object) : []);
	const text = (v: unknown) => (typeof v === 'string' ? v : '');
	const parse = (raw: string | undefined) => Option.getOrNull(decodeJsonText(raw ?? ''));

	const args = $derived(stepArgs(tool.args)),
		input = $derived(object(args) ? args : {}),
		data = $derived(parse(tool.result)),
		out = $derived<Obj>(object(data) ? data : {});
	/** A clipped result does not parse: its escapes undone, it reads as written. */
	const raw = $derived((tool.result ?? '').replaceAll('\\n', '\n').replaceAll('\\"', '"'));
	/** Extracts display value and console logs from Code Mode output text. */
	const runJsView = $derived.by(() => {
		if (tool.failed || out['error'] !== undefined) {
			return { answer: undefined, consoleText: '' };
		}
		const source = typeof data === 'string' ? data : (tool.result ?? '');
		if (source === '') return { answer: undefined, consoleText: '' };
		const logsIdx = source.indexOf('\n\nLogs:\n');
		const beforeLogs = logsIdx === -1 ? source : source.slice(0, logsIdx);
		const consoleText = logsIdx === -1 ? '' : source.slice(logsIdx + '\n\nLogs:\n'.length);
		const warnIdx = beforeLogs.indexOf('\n\nWarnings:\n');
		const head = (warnIdx === -1 ? beforeLogs : beforeLogs.slice(0, warnIdx)).trim();
		if (head === '' || head === 'null' || head.startsWith('Logs:\n')) {
			const pureLogs = head.startsWith('Logs:\n') ? head.slice('Logs:\n'.length) : consoleText;
			return { answer: undefined, consoleText: pureLogs };
		}
		const decoded = parse(head);
		return { answer: decoded !== null ? decoded : head, consoleText };
	});
	let rawResult = $state(false);
	/** A compact diff's two sides: kept and `-` lines before, kept and `+` lines after; an `@@` line stands in both. */
	const sides = (diff: string) => {
		const before: string[] = [],
			after: string[] = [];
		for (const line of diff.split('\n')) {
			const mark = line[0],
				body = mark === '@' ? line : line.slice(1);
			if (mark !== '+') before.push(body);
			if (mark !== '-') after.push(body);
		}
		return { before: before.join('\n'), after: after.join('\n') };
	};
</script>

{#snippet code(value: string, language: 'javascript' | 'json' | 'plaintext' = 'plaintext')}
	<div class="max-h-56 overflow-auto rounded-md border text-micro" data-step-pane="code">
		<CodeEditor
			{value}
			{language}
			readonly
			wrap
			min_height="0"
			aria-label={t('Code')}
		/>
	</div>
{/snippet}
{#snippet data_(value: unknown, name: string)}
	<div class="max-h-56 overflow-auto rounded-md border" data-step-pane="data">
		<StructuredData {ctx} value={decodeJson(value)} {name} frame={false} />
	</div>
{/snippet}

{#if tool.changes !== undefined && tool.changes.length > 0}
	<div class="grid max-h-72 gap-1 overflow-auto" data-step-pane="diff">
		{#each tool.changes as file, index (index)}
			{@const { before, after } = sides(file.diff)}
			<CodeDiff path={file.path} {before} {after} language={languageOf(file.path)} />
		{/each}
	</div>
{:else if tool.name === 'run_js'}
	{@const flow = compressTraceFlow(tool.trace ?? [])}
	{@const diagnostics = list(out['diagnostics'])}
	{@const hasAnswer = runJsView.answer !== undefined && runJsView.answer !== null}
	{@const hasScript =
		(view.code !== undefined && view.code.text !== '') || runJsView.consoleText !== ''}
	{@const formatMs = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`)}
	{@const cleanSummary = (summary: string, target: string) => {
		const s = summary.trim();
		const tgt = target.trim();
		if (s === '' || tgt === '') return s;
		const prefix = `${tgt.replace(/\s+/g, '_')}: `;
		if (s.startsWith(prefix)) return s.slice(prefix.length);
		const plainPrefix = `${tgt}: `;
		if (s.startsWith(plainPrefix)) return s.slice(plainPrefix.length);
		return s;
	}}
	<!-- Borderless flat flow directly inside Steps' left hairline rail: zero outer box, zero card-in-card. -->
	<div class="grid min-w-0 grid-cols-1 gap-1.5" data-tool-view="run_js">
		{#if flow.length > 0}
			<ol class="relative min-w-0 py-0.5 text-micro" data-tool-trace>
				{#each flow as node, idx (node.key)}
					{@const isLast = idx === flow.length - 1}
					{#if node.kind === 'cycle'}
						<li
							class="relative flex min-w-0 gap-2.5 {isLast ? '' : 'pb-2'}"
							data-trace-tool="cycle"
							data-trace-ok={node.ok ? 'true' : 'false'}
							data-trace-cycle-count={node.count}
						>
							{#if !isLast}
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
								<Icon name={node.ok ? 'lucide:repeat' : 'lucide:circle-alert'} class="size-3" />
							</span>
							<div class="min-w-0 flex-1">
								<details class="group/cycle min-w-0">
									<summary
										class="flex min-w-0 cursor-pointer list-none items-center gap-1.5 py-0.5 [&::-webkit-details-marker]:hidden"
									>
										<span
											class="min-w-0 truncate {node.ok ? 'text-foreground' : 'text-destructive'}"
											title={node.steps.map((s) => (s.target ? `${t(s.verb)} ${s.target}` : t(s.verb))).join(' → ')}
										>
											<span class="font-medium">{t('Repeated')}</span>
											<span class="text-muted-foreground">
												{' '}{node.steps.map((s) => (s.target ? `${t(s.verb)} ${s.target}` : t(s.verb))).join(' → ')}
											</span>
										</span>
										<span
											class="shrink-0 rounded bg-muted px-1.5 py-0 font-mono text-tiny text-muted-foreground tabular-nums"
											data-loop-badge
										>
											×{node.count}
										</span>
										{#if node.failedCount > 0}
											<span aria-hidden="true" class="shrink-0 text-muted-foreground/50">·</span>
											<span class="shrink-0 font-mono text-micro text-destructive">
												{node.failedCount} {t('failed')}
											</span>
										{/if}
										<span class="ml-auto shrink-0 font-mono text-micro text-muted-foreground/75 tabular-nums">
											{formatMs(node.ms)}
										</span>
										<Icon
											name="lucide:chevron-right"
											class="size-3 shrink-0 text-muted-foreground/60 transition-transform duration-[var(--motion-base)] ease-spring-snappy group-open/cycle:rotate-90 motion-reduce:transition-none"
										/>
									</summary>
									<ol class="mt-1 space-y-1 border-l border-border/60 pl-2.5 text-micro text-muted-foreground">
										{#each node.iterations.slice(0, 24) as iter, iterIdx (iterIdx)}
											<li class="flex min-w-0 items-baseline gap-2">
												<span class="shrink-0 font-mono text-tiny opacity-70 tabular-nums">#{iterIdx + 1}</span>
												<span class="min-w-0 flex-1 truncate font-mono">
													{#each iter as step, sIdx (step.seq)}
														{@const inner = stepView(step.tool, stepArgs(step.args))}
														{@const d = cleanSummary(step.summary ?? '', inner.target)}
														{#if sIdx > 0}<span class="opacity-50"> → </span>{/if}
														<span class={step.ok ? '' : 'text-destructive'}>
															{inner.target || t(inner.verb)}{d ? ` (${d})` : ''}
														</span>
													{/each}
												</span>
												<span class="shrink-0 font-mono text-tiny opacity-70 tabular-nums">
													{formatMs(iter.reduce((acc, s) => acc + s.ms, 0))}
												</span>
											</li>
										{/each}
										{#if node.iterations.length > 24}
											<li class="font-mono text-tiny opacity-70">
												+{node.iterations.length - 24} {t('more')}
											</li>
										{/if}
									</ol>
								</details>
							</div>
						</li>
					{:else}
						{@const detail = cleanSummary(node.summary, node.target)}
						<li
							class="relative flex min-w-0 gap-2.5 {isLast ? '' : 'pb-2'}"
							data-trace-tool={node.tool}
							data-trace-ok={node.ok ? 'true' : 'false'}
							data-trace-loop-count={node.count > 1 ? node.count : undefined}
						>
							{#if !isLast}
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
								<Icon name={node.ok ? node.icon : 'lucide:circle-alert'} class="size-3" />
							</span>
							<div class="min-w-0 flex-1">
								{#if node.count > 1}
									<details class="group/loop min-w-0">
										<summary
											class="flex min-w-0 cursor-pointer list-none items-center gap-1.5 py-0.5 [&::-webkit-details-marker]:hidden"
										>
											<span
												class="min-w-0 truncate {node.ok ? 'text-foreground' : 'text-destructive'}"
												title={node.target ? `${t(node.verb)} ${node.target}` : t(node.verb)}
											>
												<span class="font-medium">{t(node.verb)}</span>
												{#if node.target !== ''}
													<span class="text-muted-foreground"> {node.target}</span>
												{/if}
											</span>
											<span
												class="shrink-0 rounded bg-muted px-1.5 py-0 font-mono text-tiny text-muted-foreground tabular-nums"
												data-loop-badge
											>
												×{node.count}
											</span>
											{#if detail !== ''}
												<span aria-hidden="true" class="shrink-0 text-muted-foreground/50">·</span>
												<span
													class="min-w-0 max-w-44 truncate font-mono text-micro {node.ok
														? 'text-muted-foreground'
														: 'text-destructive'}"
													title={node.summary}
												>
													{detail}
												</span>
											{/if}
											<span class="ml-auto shrink-0 font-mono text-micro text-muted-foreground/75 tabular-nums">
												{formatMs(node.ms)}
											</span>
											<Icon
												name="lucide:chevron-right"
												class="size-3 shrink-0 text-muted-foreground/60 transition-transform duration-[var(--motion-base)] ease-spring-snappy group-open/loop:rotate-90 motion-reduce:transition-none"
											/>
										</summary>
										<ol class="mt-1 space-y-0.5 border-l border-border/60 pl-2.5 text-micro text-muted-foreground">
											{#each node.entries.slice(0, 24) as iter, iterIdx (iter.seq)}
												{@const iterDetail = cleanSummary(iter.summary ?? '', node.target)}
												<li class="flex min-w-0 items-center gap-2">
													<span class="shrink-0 font-mono text-tiny opacity-70 tabular-nums">#{iterIdx + 1}</span>
													<span
														class="min-w-0 flex-1 truncate font-mono {iter.ok ? '' : 'text-destructive'}"
														title={iter.summary ?? iter.args ?? ''}
													>
														{iterDetail || iter.args || 'ok'}
													</span>
													<span class="shrink-0 font-mono text-tiny opacity-70 tabular-nums">
														{formatMs(iter.ms)}
													</span>
												</li>
											{/each}
											{#if node.entries.length > 24}
												<li class="font-mono text-tiny opacity-70">
													+{node.entries.length - 24} {t('more')}
												</li>
											{/if}
										</ol>
									</details>
								{:else}
									<div class="flex min-w-0 items-center gap-1.5 py-0.5">
										<span
											class="min-w-0 truncate {node.ok ? 'text-foreground' : 'text-destructive'}"
											title={node.target ? `${t(node.verb)} ${node.target}` : t(node.verb)}
										>
											<span class="font-medium">{t(node.verb)}</span>
											{#if node.target !== ''}
												<span class="text-muted-foreground"> {node.target}</span>
											{/if}
										</span>
										{#if detail !== ''}
											<span aria-hidden="true" class="shrink-0 text-muted-foreground/50">·</span>
											<span
												class="min-w-0 max-w-48 truncate font-mono text-micro {node.ok
													? 'text-muted-foreground'
													: 'text-destructive'}"
												title={node.summary}
											>
												{detail}
											</span>
										{/if}
										<span class="ml-auto shrink-0 font-mono text-micro text-muted-foreground/75 tabular-nums">
											{formatMs(node.ms)}
										</span>
									</div>
								{/if}
							</div>
						</li>
					{/if}
				{/each}
			</ol>
		{/if}
		{#if diagnostics.length > 0}
			<ul class="grid gap-1 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-micro" data-tool-diagnostics>
				{#each diagnostics as diag, idx (idx)}
					<li class="flex min-w-0 gap-2 text-destructive">
						<span class="shrink-0 font-mono">
							{text(diag['code'])}{typeof diag['line'] === 'number' ? ` L${diag['line']}` : ''}
						</span>
						<span class="min-w-0 break-words">{text(diag['message'])}</span>
					</li>
				{/each}
			</ul>
		{/if}
		{#if hasAnswer}
			<details class="group/out min-w-0 border-t border-border/50 pt-1" open={flow.length === 0} data-step-pane="data">
				<summary
					class="flex cursor-pointer list-none items-center gap-1.5 rounded-sm py-1 text-micro text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden"
				>
					<Icon
						name="lucide:chevron-right"
						class="size-3 shrink-0 transition-transform duration-[var(--motion-base)] ease-spring-snappy group-open/out:rotate-90 motion-reduce:transition-none"
					/>
					<span class="font-medium">{t('Result')}</span>
					<button
						type="button"
						class="ml-auto rounded px-1.5 py-0 font-mono text-tiny transition-colors {rawResult
							? 'bg-accent text-foreground'
							: 'text-muted-foreground/70 hover:text-foreground'}"
						onclick={(e) => {
							e.preventDefault();
							rawResult = !rawResult;
						}}
						data-result-raw-toggle
					>
						{rawResult ? t('Formatted') : 'JSON'}
					</button>
				</summary>
				<div class="mt-1 min-w-0">
					<ResultView value={runJsView.answer} raw={rawResult} {t} />
				</div>
			</details>
		{/if}
		{#if hasScript}
			<details class="group/script min-w-0 border-t border-border/50 pt-1" data-script-disclosure>
				<summary
					class="flex cursor-pointer list-none items-center gap-1.5 rounded-sm py-1 text-micro text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden"
				>
					<Icon name="lucide:code" class="size-3 shrink-0" />
					<span>{t('Inspect script')}</span>
				</summary>
				<div class="mt-1 grid min-w-0 grid-cols-1 gap-1.5">
					{#if view.code !== undefined && view.code.text !== ''}
						<div class="max-h-64 overflow-auto text-micro" data-step-pane="code">
							<CodeEditor
								value={view.code.text}
								language={view.code.language}
								readonly
								wrap
								min_height="0"
								aria-label={t('Code')}
							/>
						</div>
					{/if}
					{#if runJsView.consoleText !== ''}
						<div class="max-h-40 overflow-auto text-micro" data-step-pane="console">
							<CodeEditor
								value={runJsView.consoleText}
								language="plaintext"
								readonly
								wrap
								min_height="0"
								aria-label={t('Console')}
							/>
						</div>
					{/if}
				</div>
			</details>
		{/if}
	</div>
{:else if tool.name === 'wait'}
	{@const settled = object(out['settled']) ? out['settled'] : null}
	{@const activeItems = [...list(out['running']), ...list(out['pending'])]}
	{@const runningCount = typeof out['running'] === 'number' ? out['running'] : 0}
	{@const report = text(out['report'])}
	{@const waitError = text(out['error'])}
	{@const note = text(out['note'])}
	{@const itemLabel = (item: Obj) => {
		const rawName = text(item['automation']) || text(item['tool']) || text(item['name']);
		if (rawName !== '') return humanise(rawName);
		const id = text(item['id']);
		return id !== '' ? id.slice(0, 8) : t('Background task');
	}}
	{@const itemError = (item: Obj) => {
		const e = item['error'];
		if (typeof e === 'string') return e;
		if (object(e)) return text(e['message']);
		return '';
	}}
	<div class="grid min-w-0 grid-cols-1 gap-1 py-0.5 text-micro" data-tool-view="wait">
		{#if settled !== null}
			{@const status = text(settled['status']) || 'done'}
			{@const errMsg = itemError(settled)}
			{@const failedItem = status === 'failed' || errMsg !== ''}
			{@const id = text(settled['id'])}
			<div class="flex min-w-0 items-center gap-2 py-0.5" data-wait-settled>
				<Icon
					name={failedItem ? 'lucide:circle-alert' : 'lucide:check'}
					class="size-3.5 shrink-0 {failedItem ? 'text-destructive' : 'text-muted-foreground'}"
				/>
				<span class="min-w-0 truncate font-medium {failedItem ? 'text-destructive' : 'text-foreground'}">
					{itemLabel(settled)}
				</span>
				<span
					class="shrink-0 rounded px-1.5 py-0 font-mono text-tiny {failedItem
						? 'bg-destructive/10 text-destructive'
						: 'bg-muted text-muted-foreground'}"
				>
					{t(status)}
				</span>
				{#if id !== ''}
					<span class="ml-auto shrink-0 font-mono text-tiny text-muted-foreground/70" title={id}>
						{id.slice(0, 8)}
					</span>
				{/if}
			</div>
			{#if errMsg !== ''}
				<p class="min-w-0 break-words pl-5.5 text-destructive">{errMsg}</p>
			{/if}
		{/if}
		{#if activeItems.length > 0}
			<ul class="grid min-w-0 gap-1" data-wait-running>
				{#each activeItems as item, idx (text(item['id']) || idx)}
					{@const status = text(item['status']) || 'running'}
					{@const id = text(item['id'])}
					{@const cause = text(item['cause'])}
					<li class="flex min-w-0 items-center gap-2 py-0.5">
						<Icon name="lucide:clock" class="size-3.5 shrink-0 text-muted-foreground" />
						<span class="min-w-0 truncate font-medium text-foreground">{itemLabel(item)}</span>
						<span class="shrink-0 rounded bg-muted px-1.5 py-0 font-mono text-tiny text-muted-foreground">
							{t(status)}
						</span>
						{#if cause !== ''}
							<span class="shrink-0 text-muted-foreground/75">{t(cause)}</span>
						{/if}
						{#if id !== ''}
							<span class="ml-auto shrink-0 font-mono text-tiny text-muted-foreground/70" title={id}>
								{id.slice(0, 8)}
							</span>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
		{#if report !== '' || runningCount > 0}
			<p class="text-muted-foreground" data-wait-subagent>
				{report === 'arrived'
					? t('Report arrived')
					: `${runningCount} ${t('running')}`}
			</p>
		{/if}
		{#if waitError !== ''}
			<p class="min-w-0 break-words text-destructive">{waitError}</p>
		{/if}
		{#if note !== ''}
			<p class="min-w-0 break-words text-muted-foreground">{note}</p>
		{/if}
	</div>
{:else if tool.name === 'describe_workspace'}
	{@render code(
		text(out['body']) ||
			text(out['text']) ||
			(Array.isArray(out['lines']) ? out['lines'].join('\n') : '') ||
			(typeof data === 'string' ? data : raw),
		'plaintext'
	)}
{:else if tool.name === 'workspace_read' && typeof data === 'string'}
	<!-- OpenCode's read: what it read and which lines, then the lines -->
	{@const [range = '', ...lines] = data.split('\n')}
	<div class="grid grid-cols-1 gap-1" data-tool-view="workspace_read">
		<p class="truncate font-mono text-micro text-muted-foreground">{range}</p>
		{#if lines.length > 0}{@render code(lines.join('\n'), languageOf(text(input['path'])))}{/if}
	</div>
{:else if ['workspace_list_dir', 'workspace_grep', 'workspace_glob'].includes(tool.name)}
	<pre class="max-h-96 overflow-auto font-mono text-micro" data-step-pane="tree">{tool.result}</pre>
{:else if data !== null}
	{@render data_(data, t('Output'))}
{:else if tool.result !== undefined && tool.result !== ''}
	{@render code(raw)}
{/if}
