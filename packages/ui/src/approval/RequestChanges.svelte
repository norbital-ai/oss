<!--
@component
Everything an open request changed on a record and the lines it owns, field by field: each line under its own name.
-->
<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	import type { Values } from '../model/types.js';
	import { fuselage_of } from '../client/context.js';
	import { recordText } from '../kinds/record-text.js';
	import { label } from '../text/messages.js';
	import Badge from '../primitives/badge/badge.svelte';
	import ChangedFields from './ChangedFields.svelte';
	import { held_lines, type Held, type HeldChanges } from './changed.svelte.js';
	import { changeText } from './row.js';

	let {
		ctx,
		held,
		model,
		row = {}
	}: {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** What the request holds. */
		held: HeldChanges;
		/** The record's own model, whose fields need no name above them; without it every row is named. */
		model?: string;
		/** The record as it stands. */
		row?: Values;
	} = $props();
	const fuselage = $derived(fuselage_of(ctx));
	const catalog = $derived(ctx.ui.kinds.catalog);
	const standing = held_lines(
		() => ctx,
		() => held.rows.filter((line) => line.model !== model && line.op !== 'delete')
	);
	const lineOf = (line: Held) =>
		line.op === 'delete' ? held.gone(line.model).find(({ id }) => id === line.id) : standing(line);
</script>

<div class="flex min-w-0 flex-col gap-2" data-request-changes>
	{#each held.rows as r (`${r.model}/${r.id}`)}
		{@const own = r.model === model}
		{@const line = own ? row : lineOf(r)}
		<div class="flex min-w-0 flex-col gap-1" data-request-row={r.model}>
			{#if !own}<p class="flex min-w-0 items-center gap-1.5 text-xs font-medium">
					{#if r.op !== 'update'}<Badge
							variant={r.op === 'create' ? 'success' : 'destructive'}
							class="shrink-0"
							>{changeText(fuselage, r.op === 'create' ? 'added' : 'removed')}</Badge
						>{/if}
					<span class={['min-w-0 truncate', r.op === 'delete' && 'line-through']}
						>{(line === undefined ? '' : recordText(catalog?.[r.model], line)) ||
							label(fuselage, r.model)}</span
					>
				</p>{/if}
			{#if r.changes !== undefined}<ChangedFields
					{ctx}
					model={r.model}
					changes={r.changes}
					refOf={held.ref}
					row={line ?? {}}
				/>{/if}
		</div>
	{/each}
</div>
