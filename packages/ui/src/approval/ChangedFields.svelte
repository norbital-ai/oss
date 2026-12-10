<!--
@component
What a request changes on one row: each changed field from what rejection restores (struck through) to what it is now.
-->
<script lang="ts">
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
		refOf
	}: {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The row's model. */
		model: string;
		/** The row's changed fields. */
		changes: NonNullable<ApprovalView['records'][number]['changes']>;
		/** Names a changed relation's target (`changed_refs`). */
		refOf: ChangedRef;
	} = $props();
	const fuselage = $derived(fuselage_of(ctx));
	const kinds = $derived(ctx.ui.kinds.catalog?.[model]?.fields);
</script>

{#each changes as c (c.field)}{@const kind = kinds?.[c.field]}<span
		class="flex min-w-0 flex-wrap items-center gap-1 text-xs"
		data-changed={c.field}
	>
		<span class="text-muted-foreground">{label(fuselage, model, c.field)}</span>
		<span class="text-muted-foreground line-through" data-before
			><Value {ctx} value={c.before} {kind} ref={refOf(model, c.field, c.before)} name={c.field} dense link={false} /></span
		>
		<Glyph name="right" class="size-3 shrink-0" />
		<span data-after
			><Value {ctx} value={c.after} {kind} ref={refOf(model, c.field, c.after)} name={c.field} dense link={false} /></span
		>
	</span>{/each}
