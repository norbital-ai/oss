<script lang="ts">
	import type { UiContext, ViewFuselage } from '@norbital-ai/ui';
	import { NestedTable, Table, type NestedTableColumn } from '@norbital-ai/ui';
	import { mount_edge } from '@norbital-ai/ui/effect';
	import { Layer, ManagedRuntime } from 'effect';
	import { onDestroy } from 'svelte';

	onDestroy(mount_edge(ManagedRuntime.make(Layer.empty)));

	type NestedLine = {
		readonly id: string;
		readonly product: string;
		readonly qty: string;
		readonly unit: string;
		readonly stock: string;
		readonly openQty: string;
		readonly price: string;
		readonly floor: string;
		readonly delta: string;
		readonly discount: string;
		readonly tax: string;
		readonly total: string;
		readonly packaging: string;
		readonly poNo: string;
	};

	type NestedOrder = {
		readonly id: string;
		readonly number: string;
		readonly party: string;
		readonly status: string;
		readonly open_lines: string;
		readonly total: string;
		readonly owner: string;
		readonly lines: readonly NestedLine[];
	};

	let {
		rows,
		key = 'nested-browser-test',
		width = 920,
		height = 640
	}: {
		rows: readonly NestedOrder[];
		key?: string;
		width?: number;
		height?: number;
	} = $props();

	const unavailable = (): never => {
		throw new Error('Unexpected remote call in nested browser table test');
	};
	const client: ViewFuselage = {
		refresh: unavailable,
		sync_control: unavailable,
		query: unavailable,
		model_query: unavailable,
		source_query: unavailable,
		project_record: unavailable,
		aggregate: unavailable,
		history: unavailable,
		clock: () => ({ today: '2026-01-02', now: '2026-01-02T03:04:05.000Z' }),
		act: unavailable,
		acts_of: unavailable,
		run: unavailable,
		file_url: unavailable,
		approvals: { decide: unavailable, get: unavailable, list: unavailable },
		actor: null,
		locale: 'en',
		t: (k) => k
	};
	const ctx: UiContext = { ui: { fuselage: client, kinds: {} } };

	const lineColumns: readonly NestedTableColumn<NestedLine>[] = [
		{ key: 'product', label: 'Product', max_width: 250, cell: productCell },
		{ key: 'qty', label: 'Agreed quantity', align: 'end', cell: qtyCell },
		{ key: 'unit', label: 'Unit', cell: unitCell },
		{ key: 'stock', label: 'Stock posted', align: 'end', cell: stockCell },
		{ key: 'open_qty', label: 'Open quantity', align: 'end', cell: openQtyCell },
		{ key: 'price', label: 'Unit price', align: 'end', cell: priceCell },
		{ key: 'floor', label: 'Pricing floor', max_width: 240, cell: floorCell },
		{ key: 'delta', label: 'Floor delta', align: 'end', cell: deltaCell },
		{ key: 'discount', label: 'Discount %', align: 'end', cell: discountCell },
		{ key: 'tax', label: 'Tax rate', align: 'end', cell: taxCell },
		{ key: 'total', label: 'Line total', align: 'end', cell: totalCell },
		{ key: 'packaging', label: 'Packaging', cell: packagingCell },
		{ key: 'po_no', label: 'Customer PO', mono: true, cell: poNoCell }
	];
</script>

{#snippet productCell({
	row
}: {
	readonly row: NestedLine;
	readonly index: number;
})}{row.product}{/snippet}
{#snippet qtyCell({ row }: { readonly row: NestedLine; readonly index: number })}{row.qty}{/snippet}
{#snippet unitCell({
	row
}: {
	readonly row: NestedLine;
	readonly index: number;
})}{row.unit}{/snippet}
{#snippet stockCell({
	row
}: {
	readonly row: NestedLine;
	readonly index: number;
})}{row.stock}{/snippet}
{#snippet openQtyCell({
	row
}: {
	readonly row: NestedLine;
	readonly index: number;
})}{row.openQty}{/snippet}
{#snippet priceCell({
	row
}: {
	readonly row: NestedLine;
	readonly index: number;
})}{row.price}{/snippet}
{#snippet floorCell({
	row
}: {
	readonly row: NestedLine;
	readonly index: number;
})}{row.floor}{/snippet}
{#snippet deltaCell({
	row
}: {
	readonly row: NestedLine;
	readonly index: number;
})}{row.delta}{/snippet}
{#snippet discountCell({
	row
}: {
	readonly row: NestedLine;
	readonly index: number;
})}{row.discount}{/snippet}
{#snippet taxCell({ row }: { readonly row: NestedLine; readonly index: number })}{row.tax}{/snippet}
{#snippet totalCell({
	row
}: {
	readonly row: NestedLine;
	readonly index: number;
})}{row.total}{/snippet}
{#snippet packagingCell({
	row
}: {
	readonly row: NestedLine;
	readonly index: number;
})}{row.packaging}{/snippet}
{#snippet poNoCell({
	row
}: {
	readonly row: NestedLine;
	readonly index: number;
})}{row.poNo}{/snippet}

{#snippet detail(order: NestedOrder)}
	<NestedTable columns={lineColumns} rows={order.lines} />
{/snippet}

<div style={`display:flex;flex-direction:column;height:${height}px;width:${width}px`}>
	<Table
		{ctx}
		of={rows}
		{key}
		columns={[
			{ field: 'number', label: 'Number' },
			{ field: 'party', label: 'Party' },
			{ field: 'status', label: 'Status' },
			{ field: 'open_lines', label: 'Open lines' },
			{ field: 'total', label: 'Total' },
			{ field: 'owner', label: 'Owner' }
		]}
		toolbar={{
			title: false,
			new: false,
			export: false,
			search: false,
			filter: false,
			select: true
		}}
		row_detail={detail}
		has_row_detail={(row) => row.lines.length > 0}
		collapsible_detail
	/>
</div>
