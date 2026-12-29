<script lang="ts">
	// Every view outside a grid cell, each in its own `data-part` box of one width, holding one hostile value wherever a
	// workspace's data or an author's text reaches it.
	import { Layer, ManagedRuntime } from 'effect';
	import { onDestroy } from 'svelte';
	import { mount_edge } from '../src/effect/index.js';
	import type { ApprovalView, RunRow, UiContext, ViewFuselage } from '../src/client/contract.js';
	import type { KindsHost } from '../src/kinds/context.js';
	import type { Row } from '../src/model/types.js';
	import ApprovalPanel from '../src/approval/ApprovalPanel.svelte';
	import Board from '../src/board/Board.svelte';
	import FilterEditor from '../src/filter/FilterEditor.svelte';
	import FilterSummary from '../src/filter/FilterSummary.svelte';
	import Grid from '../src/layout/grid.svelte';
	import Cluster from '../src/layout/cluster.svelte';
	import AppHeader from '../src/layout/app-header.svelte';
	import RunStatus from '../src/runs/RunStatus.svelte';
	import RowMenu from '../src/table/RowMenu.svelte';
	import SelectionBar from '../src/table/SelectionBar.svelte';
	import Table from '../src/table/Table.svelte';
	import TablePager from '../src/table/TablePager.svelte';
	import Timeline from '../src/timeline/Timeline.svelte';
	import Toaster from '../src/toast/toaster.svelte';

	let {
		fuselage,
		catalog,
		value,
		width,
		anywhere
	}: {
		fuselage: ViewFuselage;
		catalog: NonNullable<KindsHost['catalog']>;
		value: string;
		width: number;
		/** Inside a record's body, which lets long words break anywhere; else a page, which does not. */
		anywhere: boolean;
	} = $props();
	onDestroy(mount_edge(ManagedRuntime.make(Layer.empty)));
	const ctx: UiContext = {
		ui: {
			get fuselage() {
				return fuselage;
			},
			kinds: {
				get catalog() {
					return catalog;
				},
				query: (request) => fuselage.query(request)
			}
		}
	};
	type Item = Row & { name: string; note: string; status: string };
	const rows = $derived<Item[]>(
		['a', 'b', 'c'].map((id) => ({
			id,
			name: value,
			note: value,
			status: id === 'c' ? 'done' : 'open'
		}))
	);
	const who = $derived({ ref: 'member:m1', name: value });
	const request = $derived<ApprovalView>({
		revision: 1,
		id: 'r1',
		model: 'jobs',
		record: 'j1',
		action: 'update',
		label: value,
		at: '2026-10-13T12:00:00Z',
		status: 'Rejected',
		step: 0,
		steps: [
			{ name: value, teams: ['t1'], users: [], required: 1 },
			{ name: value, teams: ['t2'], users: [], required: 1 }
		],
		superseded_by: [],
		team_names: { t1: value, t2: value },
		user_names: {},
		requester: who,
		log: [
			{
				move: 'request',
				by: who,
				at: '2026-10-13T12:00:00Z',
				from: null,
				to: 'Pending',
				step: 0,
				reason: value
			},
			{
				move: 'request_changes',
				by: who,
				at: '2026-10-14T12:00:00Z',
				from: 'Pending',
				to: 'ChangesRequested',
				step: 0,
				reason: value
			},
			{
				move: 'reject',
				by: who,
				at: '2026-10-15T12:00:00Z',
				from: 'Pending',
				to: 'Rejected',
				step: 0,
				reason: value
			}
		],
		records: [{ model: 'jobs', id: 'j1', op: 'update' }],
		moves: [],
		mine: false,
		participant: true,
		stalled: true
	});
	const run = $derived<RunRow>({
		id: 'run1',
		automation: 'jobs.send',
		status: 'failed',
		progress: { ratio: 0.5, text: value },
		error: { code: 'refused', message: value },
		attempt_count: 3
	});
</script>

{#snippet scope()}<button type="button">{value}</button>{/snippet}
{#snippet nav()}<button type="button">Menu</button>{/snippet}
{#snippet part(name: string, body: import('svelte').Snippet, height?: number)}
	<section
		data-part={name}
		style="width:{width}px;{height === undefined
			? ''
			: `height:${height}px;display:flex;flex-direction:column;`}"
	>
		{@render body()}
	</section>
{/snippet}

{#snippet timeline()}
	<!-- a panel's padding: an entry's hover wash reaches into it -->
	<div style="padding:0 8px">
		<Timeline
			label={value}
			entries={[
				{
					key: 'a',
					group: value,
					title: value,
					line: [value, value],
					quote: value,
					mark: { text: value },
					notes: [{ kind: 'changed', text: value }]
				},
				{
					key: 'b',
					group: value,
					line: [value, value],
					mark: { text: value, variant: 'outline' },
					interaction: { kind: 'pick', onpick: () => {} }
				},
				{
					key: 'c',
					group: value,
					title: value,
					mark: { text: value, variant: 'outline' },
					interaction: { kind: 'expand', expanded: false, ontoggle: () => {} }
				}
			]}
		/>
	</div>
{/snippet}
{#snippet approval()}<ApprovalPanel {ctx} requests={[request]} />{/snippet}
{#snippet outcome()}<ApprovalPanel
		{ctx}
		requests={[{ ...request, log: request.log.slice(2) }]}
	/>{/snippet}
{#snippet runs()}<RunStatus {ctx} automation="jobs.send" {run} title={value} />{/snippet}
{#snippet summary()}
	<div class="flex flex-wrap items-center gap-1 text-xs">
		<FilterSummary
			parts={[
				{ role: 'field', text: value },
				{ role: 'op', text: 'is' },
				{ role: 'value', text: value }
			]}
		/>
	</div>
{/snippet}
{#snippet filter()}<FilterEditor
		{ctx}
		model="jobs"
		value={{ where: { title: { eq: value } }, order_by: [{ title: 'asc' }] }}
	/>{/snippet}
{#snippet filterShown()}<FilterEditor
		{ctx}
		model="jobs"
		readonly
		value={{ where: { title: { eq: value } } }}
	/>{/snippet}
{#snippet header()}<AppHeader
		title={value}
		description={value}
		icon="lucide:box"
		actions={scope}
	/>{/snippet}
{#snippet phoneActions()}
	<button type="button" aria-label="Alerts">A</button>
	<button type="button" aria-label="Assistant">N</button>
{/snippet}
{#snippet metrics()}
	<Cluster
		><Cluster
			><span>Live</span><span>This statement follows edits until the month is closed.</span
			></Cluster
		></Cluster
	>
	<Grid minimum="compact" data-metrics>
		{#each [1, 2, 3, 4] as amount (amount)}
			<div class="bg-card">{amount}</div>
		{/each}
	</Grid>
{/snippet}
{#snippet compact()}
	<AppHeader
		compact
		title={value}
		description={value}
		icon="lucide:box"
		actions={scope}
		leading={nav}
		trailing={phoneActions}
	/>
{/snippet}
{#snippet pager()}
	<TablePager
		{ctx}
		size={25}
		page={1234567}
		pages={98765432}
		has_previous
		has_next
		on_size={() => {}}
		on_previous={() => {}}
		on_next={() => {}}
	/>
{/snippet}
{#snippet selection()}
	<SelectionBar
		{ctx}
		count={0}
		all={false}
		range="1,234,551–1,234,575 of 98,765,432"
		on_page={() => {}}
		on_matching={() => {}}
		on_clear={() => {}}
	/>
{/snippet}
{#snippet menu()}<RowMenu {ctx} actions={[{ label: value, run: () => {} }]} />{/snippet}
{#snippet menus()}
	<RowMenu
		{ctx}
		actions={[
			{ label: value, run: () => {} },
			{ label: value, run: () => {} }
		]}
	/>
{/snippet}
{#snippet table()}
	<Table
		{ctx}
		of={rows}
		columns={[
			{ field: 'name', label: value, description: value },
			{ field: 'note', label: value },
			{ field: 'status', label: value }
		]}
		initial_filter={{ name: { eq: value } }}
		toolbar={{ title: value, description: value, select: true }}
		actions={[{ label: value, run: () => {} }]}
		key="hostile-table"
	/>
{/snippet}
{#snippet none()}
	<Table
		{ctx}
		of={[] as Item[]}
		columns={[{ field: 'name', label: value }]}
		toolbar={{ title: value }}
		key="hostile-none"
	/>
{/snippet}
{#snippet board()}
	<Board
		{ctx}
		of="jobs"
		by="status"
		card={['title', 'note', 'total']}
		lanes={[
			{ value: 'active', label: value },
			{ value: 'done', label: value }
		]}
		toolbar={{ title: value }}
		key="hostile-board"
	/>
{/snippet}
{#snippet boardGrid()}
	<Board
		{ctx}
		of="jobs"
		by="status"
		card={['title', 'note']}
		columns={2}
		toolbar={false}
		key="hostile-board-grid"
	/>
{/snippet}

<div
	class={anywhere ? '[overflow-wrap:anywhere]' : undefined}
	style="display:flex;flex-direction:column;gap:16px;align-items:flex-start"
>
	{@render part('timeline', timeline)}
	{@render part('approval', approval)}
	{@render part('approval-outcome', outcome)}
	{@render part('runs', runs)}
	{@render part('filter-summary', summary)}
	{@render part('filter-editor', filter)}
	{@render part('filter-readonly', filterShown)}
	{@render part('app-header', header)}
	{@render part('app-header-compact', compact)}
	{@render part('metrics', metrics)}
	{@render part('pager', pager)}
	{@render part('selection', selection)}
	{@render part('row-menu', menu)}
	{@render part('row-menus', menus)}
	{@render part('table', table, 420)}
	{@render part('table-empty', none, 360)}
	{@render part('board', board, 420)}
	{@render part('board-grid', boardGrid, 420)}
</div>
<Toaster />
