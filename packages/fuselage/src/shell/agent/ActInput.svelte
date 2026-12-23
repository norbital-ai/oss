<!-- Generated writes in their own terms: hairline-divided rows, each opening to its values, Structured or JSON. -->
<script lang="ts">
	import { create_toggle_group, disclosure_slide } from '@norbital-ai/ui/behaviors';
	import { CodeEditor, Icon, StructuredData, type UiContext } from '@norbital-ai/ui';
	import { SvelteSet } from 'svelte/reactivity';
	import type { Json } from '../../decl/values.ts';
	import Chevron from './Chevron.svelte';
	import { object_of, objects_of, text_of } from './json.ts';
	import ReadTable from './ReadTable.svelte';
	import { callableWords } from './steps.ts';

	let { ctx, input, t }: { ctx: UiContext; input: Json; t: (key: string) => string } = $props();
	const acts = $derived(Object.entries(object_of(object_of(input)['acts'])));
	const opened = new SvelteSet<string>();
	let shown = $state<'structured' | 'json'>('structured');
	const toggle = create_toggle_group({
		items: () => ['structured', 'json'],
		mode: 'single',
		value: () => [shown],
		on_change: ([next]) => {
			if (next === 'structured' || next === 'json') shown = next;
		}
	});
</script>

<div class="min-w-0 divide-y divide-border/70" data-act-input>
	{#each acts as [callable, value] (callable)}
		{@const rows = Array.isArray(value) ? value : object_of(value)['rows']}
		{@const count = Array.isArray(rows) ? rows.length : null}
		{@const name =
			callable.endsWith('.create') && Array.isArray(value) && count === 1
				? text_of(object_of(value[0])['name'])
				: ''}
		{@const open = opened.has(callable)}
		<div class="min-w-0" data-act-row={callable}>
			<button
				type="button"
				class="flex min-h-9 w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
				aria-expanded={open}
				onclick={() => (open ? opened.delete(callable) : opened.add(callable))}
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
				<Chevron {open} class="size-3.5 text-muted-foreground" />
			</button>
			{#if open}
				<div transition:disclosure_slide class="border-t border-border/70 bg-card/50">
					<div
						class="flex items-center justify-between border-b border-border/60 px-3 py-1 text-tiny text-muted-foreground"
					>
						<span class="font-mono">{callable}</span>
						<div
							{...toggle.root_attrs()}
							class="inline-flex items-center gap-0.5"
							aria-label={t('View mode')}
						>
							{#each [['structured', t('Structured')], ['json', 'JSON']] as const as [mode, label] (mode)}
								<button
									{...toggle.item_attrs(mode)}
									{@attach toggle.item(mode)}
									class="cursor-pointer rounded px-1.5 py-0.5 text-tiny transition-colors {shown === mode
										? 'bg-muted font-medium text-foreground'
										: 'text-muted-foreground hover:text-foreground'}"
								>
									{label}
								</button>
							{/each}
						</div>
					</div>
					<div
						class="max-h-60 min-w-0 overflow-auto {shown === 'structured' && Array.isArray(value)
							? ''
							: 'p-2'}"
					>
						{#if shown === 'json'}
							<CodeEditor
								value={JSON.stringify(value, null, 2)}
								language="json"
								readonly
								wrap
								min_height="0"
								aria-label={t('Input')}
							/>
						{:else if Array.isArray(value)}
							<ReadTable {ctx} {t} rows={objects_of(value)} />
						{:else}
							<StructuredData {ctx} {value} name={callableWords(callable, t)} frame={false} />
						{/if}
					</div>
				</div>
			{/if}
		</div>
	{/each}
</div>
