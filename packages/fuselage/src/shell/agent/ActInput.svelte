<!--
	Generated writes in their own terms: hairline-divided rows, each opening to its values, Structured or JSON. On a card
	the person may answer, the one row of a create or update opens to the record's own form.
-->
<script lang="ts">
	import { create_toggle_group, disclosure_slide } from '@norbital-ai/ui/behaviors';
	import {
		Badge,
		CodeEditor,
		Icon,
		record_labels,
		record_proposal,
		RecordProposal,
		StructuredData,
		type UiContext
	} from '@norbital-ai/ui';
	import { fork } from '@norbital-ai/ui/effect';
	import { Effect } from 'effect';
	import { untrack } from 'svelte';
	import type { Json } from '../../decl/values.ts';
	import type { ActCard } from './act-card.svelte.ts';
	import Chevron from './Chevron.svelte';
	import { object_of, objects_of, text_of } from './json.ts';
	import ReadTable from './ReadTable.svelte';
	import { callableWords } from './steps.ts';

	let {
		ctx,
		input,
		card,
		busy,
		t
	}: {
		ctx: UiContext;
		input: Json;
		card: ActCard;
		/** The call is being answered or carried out: its forms stand still. */
		busy: boolean;
		t: (key: string) => string;
	} = $props();
	const acts = $derived(
		Object.entries(object_of(object_of(input)['acts'])).map(([callable, value]) => ({
			callable,
			value,
			proposal: callable.startsWith('sys_')
				? null
				: record_proposal(ctx.ui.kinds.catalog, callable, value)
		}))
	);
	const labels = $derived.by(() => {
		const { fuselage, kinds } = ctx.ui;
		return fuselage === undefined
			? null
			: record_labels(
					() => fuselage,
					() => kinds.catalog
				);
	});
	/** The records a write changes or deletes by their own words, or the one it makes by its name. */
	const named = (callable: string, value: Json): string => {
		const model = callable.slice(0, callable.lastIndexOf('.')),
			rows = objects_of(value),
			ids = rows.flatMap((row) => text_of(object_of(row['target'])['id']) || []);
		if (labels !== null && ctx.ui.kinds.catalog?.[model] !== undefined && ids.length > 0) {
			const shown = ids.slice(0, 3).map((id) => labels(model, id));
			return [shown.join(', '), ...(ids.length > 3 ? [`+${ids.length - 3}`] : [])].join(' ');
		}
		return callable.endsWith('.create') && rows.length === 1 ? text_of(rows[0]?.['name']) : '';
	};
	// a card that proposes one record is that record's form
	untrack(() => {
		const [only, ...more] = acts.filter(({ proposal }) => proposal !== null);
		if (only !== undefined && more.length === 0) card.opened.add(only.callable);
	});
	const toggle = create_toggle_group({
		items: () => ['structured', 'json'],
		mode: 'single',
		value: () => [card.view],
		on_change: ([next]) => {
			if (next === 'structured' || next === 'json') card.view = next;
		}
	});
</script>

<div class="min-w-0 divide-y divide-border/70" data-act-input>
	{#each acts as { callable, value, proposal } (callable)}
		{@const rows = Array.isArray(value) ? value : object_of(value)['rows']}
		{@const count = Array.isArray(rows) ? rows.length : null}
		{@const name = named(callable, value)}
		{@const open = card.opened.has(callable)}
		{@const form = proposal === null ? undefined : card.form(callable)}
		{@const edited = form?.edited === true}
		<div class="min-w-0" data-act-row={callable}>
			<button
				type="button"
				class="flex min-h-9 w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
				aria-expanded={open}
				onclick={() => (open ? card.opened.delete(callable) : card.opened.add(callable))}
			>
				<Icon name="lucide:square-pen" class="size-3.5 shrink-0 text-brand-text" />
				<span class="min-w-0 flex-1 font-medium text-foreground">
					{callableWords(callable, t)}
					{#if name}<bdi class="block truncate font-normal text-muted-foreground" data-act-named
							>{name}</bdi
						>{/if}
				</span>
				{#if edited}<Badge variant="info" data-act-edited>{t('Edited')}</Badge>{/if}
				{#if count !== null}<span
						class="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-tiny text-muted-foreground tabular-nums"
						>{count} {t(count === 1 ? 'row' : 'rows')}</span
					>{/if}
				<Chevron {open} class="size-3.5 text-muted-foreground" />
			</button>
			<!-- a form once opened stays, so closing its row keeps what the person changed -->
			{#if open || form !== undefined}
				<div
					transition:disclosure_slide
					class="border-t border-border/70 bg-card/50"
					hidden={!open}
				>
					<div
						class="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-1 text-tiny text-muted-foreground"
					>
						<span class="min-w-0 truncate font-mono">{callable}</span>
						<div class="flex shrink-0 items-center gap-2">
							{#if edited && !busy}<button
									type="button"
									class="cursor-pointer rounded px-1.5 py-0.5 text-tiny underline-offset-2 hover:text-foreground hover:underline"
									data-act-reset
									onclick={() => form?.reset()}>{t('Back to Norbius’s values')}</button
								>{/if}
							<div
								{...toggle.root_attrs()}
								class="inline-flex items-center gap-0.5"
								aria-label={t('View mode')}
							>
								{#each [['structured', proposal === null ? t('Structured') : t('Form')], ['json', 'JSON']] as const as [mode, label] (mode)}
									<button
										{...toggle.item_attrs(mode)}
										{@attach toggle.item(mode)}
										class="cursor-pointer rounded px-1.5 py-0.5 text-tiny transition-colors {card.view ===
										mode
											? 'bg-muted font-medium text-foreground'
											: 'text-muted-foreground hover:text-foreground'}"
									>
										{label}
									</button>
								{/each}
							</div>
						</div>
					</div>
					{#if proposal !== null}
						<div class="min-w-0 overflow-x-auto p-3" hidden={card.view === 'json'} inert={busy}>
							{#key JSON.stringify(value)}
								<!-- a representation is workspace code: one that breaks leaves its write readable and answerable -->
								<svelte:boundary
									onerror={(error) => {
										card.drop(callable);
										fork(Effect.logError(error));
									}}
								>
									<RecordProposal
										{ctx}
										{proposal}
										on_form={(shown) => card.show(callable, value, shown)}
									/>
									{#snippet failed()}<ReadTable {ctx} {t} rows={objects_of(value)} />{/snippet}
								</svelte:boundary>
							{/key}
						</div>
					{/if}
					{#if card.view === 'json' || proposal === null}
						<div
							class="max-h-60 min-w-0 overflow-auto {card.view === 'structured' &&
							Array.isArray(value)
								? ''
								: 'p-2'}"
						>
							{#if card.view === 'json'}
								<CodeEditor
									value={JSON.stringify(
										form === undefined ? value : [form.proposed_row()],
										null,
										2
									)}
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
					{/if}
				</div>
			{/if}
		</div>
	{/each}
</div>
