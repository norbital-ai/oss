<!--
@component
What a request changes on one row: each changed field from what rejection restores (struck through) to what it is now.
A field the model hides from every screen stays out.
-->
<script lang="ts">
	import type { Values } from '../model/types.js';
	import type { ApprovalView, UiContext } from '../client/contract.js';
	import Value from '../cell/Value.svelte';
	import { fuselage_of } from '../client/context.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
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
		changes: NonNullable<ApprovalView['records'][number]['changes']>;
		/** Names a changed relation's target (`changed_refs`). */
		refOf: ChangedRef;
		/** The current row, so money fields referencing a sibling currency field format in that currency. */
		row?: Values | undefined;
	} = $props();
	const fuselage = $derived(fuselage_of(ctx));
	const kinds = $derived(ctx.ui.kinds.catalog?.[model]?.fields);
	// Before values format against the pre-change row, so a currency change formats before in the old currency and after in the new.
	const beforeRow = $derived<Values | undefined>(
		row === undefined
			? undefined
			: { ...row, ...Object.fromEntries(changes.map((c) => [c.field, c.before])) }
	);
</script>

{#each changes.filter(({ field }) => kinds?.[field]?.hidden !== true) as c (c.field)}{@const kind = kinds?.[c.field]}<span
		class="flex min-w-0 flex-wrap items-center gap-1 text-xs"
		data-changed={c.field}
	>
		<span class="text-muted-foreground">{label(fuselage, model, c.field)}</span>
		<span class="text-muted-foreground line-through" data-before
			><Value
				{ctx}
				value={c.before}
				{kind}
				row={beforeRow}
				ref={refOf(model, c.field, c.before)}
				name={c.field}
				dense
				link={false}
			/></span
		>
		<Glyph name="right" class="size-3 shrink-0" />
		<span data-after
			><Value
				{ctx}
				value={c.after}
				{kind}
				{row}
				ref={refOf(model, c.field, c.after)}
				name={c.field}
				dense
				link={false}
			/></span
		>
	</span>{/each}
