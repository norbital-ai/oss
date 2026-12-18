<!-- Generated writes in their own terms: flat hairline-divided rows (no card-in-card), with Structured | JSON inspection when opened. -->
<script lang="ts">
	import { create_toggle_group, disclosure_slide } from '@norbital-ai/ui/behaviors';
	import { CodeEditor, Icon, StructuredData, type UiContext } from '@norbital-ai/ui';
	import { SvelteSet } from 'svelte/reactivity';
	import type { Json } from '../../decl/values.ts';
	import { callableWords } from './view.ts';
	import ReadTable from './ReadTable.svelte';
	let {
		ctx,
		input,
		t,
		flat = false
	}: { ctx: UiContext; input: Json; t: (key: string) => string; flat?: boolean } = $props();
	const object = (v: Json | undefined): v is { readonly [key: string]: Json } =>
		typeof v === 'object' && v !== null && !Array.isArray(v);
	const acts = $derived(
		object(input) && object(input['acts']) ? Object.entries(input['acts']) : []
	);
	const opened = new SvelteSet<string>();
	let viewMode = $state<'structured' | 'json'>('structured');
	const viewToggle = create_toggle_group({
		items: () => ['structured', 'json'],
		mode: 'single',
		value: () => [viewMode],
		on_change: (values) => {
			const next = values[0];
			if (next === 'structured' || next === 'json') viewMode = next;
		}
	});
</script>

<div
	class={flat
		? 'min-w-0 divide-y divide-border/70'
		: 'min-w-0 divide-y divide-border/70 overflow-hidden rounded-lg border border-border/70'}
	data-act-input
>
	{#each acts as [callable, value] (callable)}
		{@const count = Array.isArray(value)
			? value.length
			: object(value) && Array.isArray(value['rows'])
				? value['rows'].length
				: null}
		{@const row = callable.endsWith('.create') && Array.isArray(value) && count === 1 ? value[0] : undefined}
		{@const name = object(row) && typeof row['name'] === 'string' ? row['name'] : ''}
		{@const isOpen = opened.has(callable)}
		<div class="min-w-0" data-act-row={callable}>
			<button
				type="button"
				class="flex min-h-9 w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
				aria-expanded={isOpen}
				onclick={() => (isOpen ? opened.delete(callable) : opened.add(callable))}
			>
				<Icon name="lucide:square-pen" class="size-3.5 shrink-0 text-brand-text" />
				<span class="min-w-0 flex-1 font-medium text-foreground">
					{callableWords(callable, t)}
					{#if name}<bdi class="block truncate font-normal text-muted-foreground">{name}</bdi>{/if}
				</span>
				{#if count !== null}<span
						class="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-tiny text-muted-foreground tabular-nums"
						>{count} {t(count === 1 ? 'row' : 'rows')}</span
					>{/if}
				<Icon
					name="lucide:chevron-right"
					class="size-3.5 shrink-0 text-muted-foreground transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none {isOpen
						? 'rotate-90'
						: ''}"
				/>
			</button>
			{#if isOpen}
				<div transition:disclosure_slide class="border-t border-border/70 bg-card/50">
					<div class="flex items-center justify-between border-b border-border/60 px-3 py-1 text-tiny text-muted-foreground">
						<span class="font-mono">{callable}</span>
						<div
							{...viewToggle.root_attrs()}
							class="inline-flex items-center gap-0.5"
							aria-label={t('View mode')}
						>
							{#each [['structured', t('Structured')], ['json', 'JSON']] as const as [mode, label] (mode)}
								<button
									{...viewToggle.item_attrs(mode)}
									{@attach viewToggle.item(mode)}
									class="cursor-pointer rounded px-1.5 py-0.5 text-tiny transition-colors {viewMode === mode
										? 'bg-muted font-medium text-foreground'
										: 'text-muted-foreground hover:text-foreground'}"
								>
									{label}
								</button>
							{/each}
						</div>
					</div>
					<div class="max-h-60 min-w-0 overflow-auto {viewMode === 'structured' && Array.isArray(value) ? '' : 'p-2'}">
						{#if viewMode === 'json'}
							<CodeEditor
								value={JSON.stringify(value, null, 2)}
								language="json"
								readonly
								wrap
								min_height="0"
								aria-label={t('Input')}
							/>
						{:else if Array.isArray(value)}
							<ReadTable {ctx} {t} value={{ [callable]: value }} flat />
						{:else}
							<StructuredData {ctx} {value} name={callableWords(callable, t)} frame={false} />
						{/if}
					</div>
				</div>
			{/if}
		</div>
	{/each}
</div>
