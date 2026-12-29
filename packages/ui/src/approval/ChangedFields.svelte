<!--
@component
What a revision or a request changed on one row, field by field: what each held, struck through, and what it holds now.
A field the model hides from every screen stays out.
-->
<script lang="ts">
	import type { Values } from '../model/types.js';
	import type { UiContext } from '../client/contract.js';
	import type { FieldChange } from '../record/history.js';
	import Value from '../cell/Value.svelte';
	import Changed from '../kinds/changed.svelte';
	import { fuselage_of } from '../client/context.js';
	import { label } from '../text/messages.js';
	import type { ChangedRef } from './changed.svelte.js';

	let {
		ctx,
		model,
		changes,
		refOf,
		row
	}: {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The row's model. */
		model: string;
		/** The row's changed fields. */
		changes: readonly FieldChange[];
		/** Names a changed relation's target (`changed_refs`). */
		refOf: ChangedRef;
		/** The row as the change left it, so an amount is told in its own currency. */
		row: Values;
	} = $props();
	const fuselage = $derived(fuselage_of(ctx));
	const kinds = $derived(ctx.ui.kinds.catalog?.[model]?.fields);
	const former = $derived<Values>({
		...row,
		...Object.fromEntries(changes.map((c) => [c.field, c.before ?? null]))
	});
	const told = (value: FieldChange['after'] | undefined) =>
		value !== undefined && value !== null && value !== '';
</script>

{#snippet value(field: string, held: FieldChange['after'], from: Values)}
	<Value
		{ctx}
		value={held}
		kind={kinds?.[field]}
		row={from}
		ref={refOf(model, field, held)}
		name={field}
		dense
		link={false}
	/>
{/snippet}

<dl class="flex min-w-0 flex-col gap-1 text-xs">
	{#each changes.filter(({ field }) => kinds?.[field]?.hidden !== true) as c (c.field)}
		<div class="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5" data-changed={c.field}>
			<dt class="text-muted-foreground">{label(fuselage, model, c.field)}</dt>
			<dd class="min-w-0">
				{#snippet was()}{@render value(c.field, c.before ?? null, former)}{/snippet}
				{#snippet now()}{@render value(c.field, c.after, row)}{/snippet}
				{#if c.before === undefined}{@render now()}
				{:else}<Changed
						was={told(c.before) ? was : undefined}
						now={told(c.after) ? now : undefined}
					/>{/if}
			</dd>
		</div>
	{/each}
</dl>
