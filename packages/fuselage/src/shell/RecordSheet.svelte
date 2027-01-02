<!--
	The persistent record sheet the shell opens for `?record=<model>/<id|new>`. One `<Sheet>` frame stays mounted across
	the whole tunneled record stack so navigating deeper or back never closes and reopens the panel or blinks the scrim,
	and its persisted width and full-screen state stay keyed to the root page/route component (`memory`) rather than any
	individual tunneled record's model/collection.
-->
<script lang="ts">
	import { Sheet, ui_text } from '@norbital-ai/ui';
	import RecordSheetStack from './RecordSheetStack.svelte';
	import type { ShellPageContext } from './runtime.ts';

	let {
		ctx,
		records,
		memory,
		instant = false,
		on_close
	}: {
		ctx: ShellPageContext;
		records: readonly { readonly model: string; readonly id: string; readonly approval?: string }[];
		/** Root page/route component key under which this sheet's width and full-screen state persist. */
		memory: string;
		/** Paint immediately without an entry animation when booted directly onto a `?record=…` URL. */
		instant?: boolean;
		on_close: (depth: number) => void;
	} = $props();

	const text = ui_text();
	const top = $derived(records.at(-1));
	let backTarget = $state<string | null>(null);
	const backLabel = $derived(backTarget ? `${text('back')}: ${backTarget}` : text('back'));
</script>

{#if top !== undefined}
	{#snippet backButton()}
		{#if records.length > 1}
			<button
				type="button"
				data-sheet-back
				aria-label={backLabel}
				title={backLabel}
				onclick={() => on_close(records.length - 1)}
				class="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring/40 grid size-8 max-sm:size-11 shrink-0 place-items-center rounded-md focus-visible:ring-2 focus-visible:outline-none"
			>
				<svg
					viewBox="0 0 24 24"
					class="size-4"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
					stroke-linejoin="round"
					aria-hidden="true"
				>
					<path d="m15 18-6-6 6-6" />
				</svg>
			</button>
		{/if}
	{/snippet}
	<Sheet
		open
		{memory}
		{instant}
		leading={records.length > 1 ? backButton : undefined}
		on_escape={() => {
			if (records.length > 1) {
				on_close(records.length - 1);
				return true;
			}
			return false;
		}}
		on_open_change={(open) => {
			if (!open) on_close(0);
		}}
	>
		<RecordSheetStack
			{ctx}
			{records}
			{on_close}
			on_back_label={(label) => {
				backTarget = label;
			}}
		/>
	</Sheet>
{/if}
