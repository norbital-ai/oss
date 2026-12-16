<script lang="ts">
	import Table from '../src/table/Table.svelte';
	type OrderRow = { id: string; number: string; lines: readonly string[] };
	const rows: OrderRow[] = [
		{ id: 'o1', number: 'TR-1', lines: ['Line A', 'Line B'] },
		{ id: 'o2', number: 'TR-2', lines: [] },
		{ id: 'o3', number: 'TR-3', lines: ['Line C'] }
	];
</script>

{#snippet detail(row: OrderRow)}
	<div class="order-detail" data-detail-for={row.id}>
		{#each row.lines as line (line)}
			<span>{line}</span>
		{/each}
	</div>
{/snippet}

<Table
	ctx={{ ui: { kinds: {} } }}
	of={rows}
	columns={[{ field: 'number', label: 'Number', width: 140 }]}
	key="row-detail-test"
	embedded
	controlled
	toolbar={false}
	row_detail={detail}
	has_row_detail={(row) => row.lines.length > 0}
/>
