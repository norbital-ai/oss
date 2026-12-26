<!--
@component
The latest runs of one automation matching `where`, newest first, each with its `RunStatus`.
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { RunsWhere } from '../client/contract.js';
	/** The latest runs of one automation that match `where` (e.g. those started for a record), newest first. */
	export type RunsForProps = {
		/** The page context. */
		ctx: UiContext;
		/** The automation's name. */
		automation: string;
		/** Names the automation (else its catalog label `automations.<key>.label`, else its name in words). */
		title?: string;
		/** Which runs: one by `id`, a `status`, or those started with exactly this `input` (checked by the host). */
		where?: RunsWhere;
		/** How many runs at most (default 5). */
		limit?: number;
	};
	/** Set by a record's Runs tab: each `RunsFor` reports its row count, and the tab alone says when there are none. */
	export const RUNS_GROUP = Symbol('ui.views.runsGroup');
</script>

<script lang="ts">
	import { getContext } from 'svelte';
	import { watch as on_change } from '../behaviors/index.js';
	import { fuselage_of } from '../client/context.js';
	import { watch } from '../read/live.svelte.js';
	import { msg } from '../text/messages.js';
	import ReadGate from '../read/ReadGate.svelte';
	import RunStatus from './RunStatus.svelte';

	let { ctx, automation, title, where, limit = 5 }: RunsForProps = $props();
	const fuselage = $derived(fuselage_of(ctx));
	const runs = $derived(fuselage.runs);
	const live = watch(() =>
		runs === undefined
			? null
			: runs.list({ automation, ...(where === undefined ? {} : { where }), limit })
	);
	const group = getContext<((automation: string, rows: number) => void) | undefined>(RUNS_GROUP);
	on_change(
		() => live.state,
		(s) => {
			if (s.kind === 'ready') group?.(automation, s.value.rows.length);
		}
	);
</script>

{#if runs !== undefined}
	<ReadGate {ctx} state={live.state} what={automation}>
		{#snippet children(page)}
			<div class="flex flex-col gap-2" data-view="runs">
				{#each page.rows as r (r.id)}<RunStatus {ctx} {automation} {title} run={r} />{:else}
					{#if group === undefined}<p class="text-muted-foreground text-sm" data-read="empty">
							{msg(fuselage, 'run.none')}
						</p>{/if}{/each}
			</div>
		{/snippet}
	</ReadGate>
{/if}
