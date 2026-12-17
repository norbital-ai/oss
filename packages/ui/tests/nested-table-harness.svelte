<script lang="ts">
	import Table from '../src/table/Table.svelte';
	import NestedTable, { type NestedTableColumn } from '../src/table/NestedTable.svelte';

	export type LineItem = {
		readonly id: string;
		readonly product: string;
		readonly qty: string;
		readonly unit: string;
		readonly price: string;
	};
	export type OrderItem = {
		readonly id: string;
		readonly number: string;
		readonly party: string;
		readonly lines: readonly LineItem[];
	};

	let {
		rows,
		on_open,
		on_line_click,
		on_product_click,
		embedded = true
	}: {
		rows: readonly OrderItem[];
		on_open?: (row: OrderItem) => void;
		on_line_click?: (line: LineItem, orderId: string) => void;
		on_product_click?: (line: LineItem) => void;
		embedded?: boolean;
	} = $props();

	const lineColumns: readonly NestedTableColumn<LineItem>[] = [
		{ key: 'product', label: 'Product', cell: productCell },
		{ key: 'qty', label: 'Quantity', align: 'end', cell: qtyCell },
		{ key: 'unit', label: 'Unit', cell: unitCell },
		{ key: 'price', label: 'Unit price', align: 'end', cell: priceCell }
	];
</script>

{#snippet productCell({ row }: { readonly row: LineItem; readonly index: number })}
	<button
		type="button"
		data-product-btn={row.id}
		onclick={(e) => {
			e.stopPropagation();
			on_product_click?.(row);
		}}
	>
		{row.product}
	</button>
{/snippet}
{#snippet qtyCell({ row }: { readonly row: LineItem; readonly index: number })}{row.qty}{/snippet}
{#snippet unitCell({ row }: { readonly row: LineItem; readonly index: number })}{row.unit}{/snippet}
{#snippet priceCell({
	row
}: {
	readonly row: LineItem;
	readonly index: number;
})}{row.price}{/snippet}

{#snippet detail(row: OrderItem)}
	<NestedTable
		columns={lineColumns}
		rows={row.lines}
		on_row_click={(line) => on_line_click?.(line, row.id)}
	/>
{/snippet}

<Table
	ctx={{ ui: { kinds: {} } }}
	of={rows}
	columns={[
		{ field: 'number', label: 'Number', width: 140 },
		{ field: 'party', label: 'Party', width: 200 }
	]}
	key="nested-detail-unit"
	{embedded}
	controlled
	toolbar={{ title: false, new: false, export: false, search: false, filter: false, select: true }}
	{on_open}
	row_detail={detail}
	has_row_detail={(row) => row.lines.length > 0}
	collapsible_detail
/>
