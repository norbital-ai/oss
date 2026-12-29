<!--
@component
The standard toolbar over a custom view (a roster grid, a calendar, cards): title and description, search, the filter and
sort popover over the page's own rows, the actions menu and the page's scope controls. The body gets the rows they leave.
@example
<CustomView {ctx} of={rows} fields={['name', 'team']} key="roster">
	{#snippet children(shown)}<RosterGrid rows={shown} />{/snippet}
</CustomView>
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import { Effect } from 'effect';
	import type { Snippet } from 'svelte';
	import type { Row, Values } from './types.js';
	import type { Toolbar } from './ViewToolbar.svelte';

	/** A field the toolbar searches, filters and sorts on: its name, or `{ field, label }`. */
	export type CustomField<R> = (keyof R & string) | { field: keyof R & string; label: string };
	/** The props of `CustomView`. */
	export type CustomViewProps<R extends Values = Row> = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The rows the custom view draws; the toolbar narrows and orders them. */
		of: readonly R[];
		/** The fields the toolbar searches, filters and sorts on; a bare name is labelled by humanizing it. */
		fields: readonly CustomField<R>[];
		/** The URL prefix of the viewer's filter and sort. */
		key: string;
		/** Title, description, `actions`, `controls`, `new`; `export: true` adds "Export CSV" of the rows shown. */
		toolbar?: Exclude<Toolbar<R>, false>;
		/** Roll-up metric strip rendered directly beneath the toolbar and above the custom view body. */
		summary?: Snippet | undefined;
		/** The custom view, over the rows the search, filter and sort leave. */
		children: Snippet<[readonly R[]]>;
		/** No rows: the kit's `EmptyState` by default, this snippet instead, or `false` to draw the view empty (a calendar). */
		empty?: Snippet | false;
		/** The model the view draws (a roster grid of `roster_entry`): its file syncs' import, template and export join the actions menu, scoped by `toolbar.context`. */
		model?: string;
		/** The view's walkthrough landmark; its New button is `<landmark>:new` and its actions menu `<landmark>:actions`. */
		landmark?: string;
	};
</script>

<script lang="ts" generics="R extends Values = Row">
	import Cover from '../layout/cover.svelte';
	import { Button } from '../primitives/button/index.js';
	import { words_of } from '../client/context.js';
	import EmptyState from '../primitives/empty-state/EmptyState.svelte';
	import { localExposure, matches, sortRows } from '../filter/local.js';
	import { sortable } from '../filter/order.js';
	import { humanize, msg } from '../text/messages.js';
	import { searchRows } from '../table/model.js';
	import { viewState } from '../filter/view-state.svelte.js';
	import ViewToolbar from './ViewToolbar.svelte';

	let {
		ctx,
		of,
		fields,
		key,
		toolbar = {},
		summary,
		children,
		empty,
		model,
		landmark
	}: CustomViewProps<R> = $props();
	const fuselage = $derived(words_of(ctx));
	const LOCAL = '$local';
	const names = $derived(fields.map((f) => (typeof f === 'string' ? f : f.field)));
	const labelOf = (f: string) =>
		fields.flatMap((c) => (typeof c !== 'string' && c.field === f ? [c.label] : []))[0] ??
		humanize(f);
	const rows = $derived(of);
	const catalog = $derived({ [LOCAL]: localExposure(rows, names, labelOf) });
	const view = viewState(() => ctx, {
		key: () => key,
		model: () => LOCAL,
		catalog: () => catalog,
		initial_filter: () => undefined
	});
	let q = $state('');
	const shown = $derived(
		sortRows(
			// the clock is read only for a filter: a view with none needs no shell clock
			view.rows.length === 0
				? searchRows(rows, q, names)
				: searchRows(rows, q, names).filter((r) =>
						matches(r, { t: 'group', join: 'and', of: view.rows }, view.clock)
					),
			view.order
		)
	);
	const exporter = $derived(
		toolbar.export === true
			? { fields: names, labels: names.map(labelOf), read: () => Effect.succeed(shown) }
			: undefined
	);
</script>

{#snippet bar()}
	<div class="flex min-w-0 flex-col gap-2">
		<ViewToolbar
			{ctx}
			{landmark}
			config={toolbar}
			{model}
			{view}
			{catalog}
			source={LOCAL}
			sortable={sortable(catalog[LOCAL], false, catalog)}
			bind:q
			searchable
			{exporter}
		/>
		{#if summary !== undefined}
			<div class="min-w-0 shrink-0" data-view-summary>{@render summary()}</div>
		{/if}
	</div>
{/snippet}

<Cover gap="sm" top={bar} size="fill" {@attach ctx.ui.landmarks?.anchor(landmark)}>
	{#if shown.length > 0 || empty === false}{@render children(shown)}
	{:else if empty}{@render empty()}
	{:else if rows.length > 0}
		<EmptyState
			variant="card"
			icon="search"
			title={msg(fuselage, 'view.noMatch')}
			hint={msg(fuselage, 'table.noMatchHint')}
		>
			<Button
				variant="outline"
				onclick={() => {
					view.clear();
					q = '';
				}}>{msg(fuselage, 'view.clearAll')}</Button
			>
		</EmptyState>
	{:else}<EmptyState variant="card" title={msg(fuselage, 'view.empty')} />{/if}
</Cover>
