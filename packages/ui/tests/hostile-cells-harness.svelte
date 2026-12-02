<script lang="ts">
	import Table from '../src/table/Table.svelte';
	import Input from '../src/primitives/input/input.svelte';
	import CopyText from '../src/primitives/copy-text/copy-text.svelte';
	type Item = { id: string; plain: string; field: string; copied: string };
	let { values, width }: { values: readonly string[]; width: number } = $props();
	const rows = $derived<Item[]>(
		values.map((value, i) => ({ id: `r${i}`, plain: value, field: value, copied: value }))
	);
</script>

{#snippet field({ row }: { row: Item })}<Input readonly value={row.field} />{/snippet}
{#snippet copied({ row }: { row: Item })}<CopyText text={row.copied} />{/snippet}

<!-- a record's body and its sections let long words break anywhere (RecordShell, form/section): a table inside inherits it -->
<div style="width:{width}px" class="[overflow-wrap:anywhere]">
	<Table
		ctx={{ ui: { kinds: {} } }}
		of={rows}
		layout="grid"
		columns={[
			{ field: 'id', label: 'Row' },
			{ field: 'plain', label: 'Plain' },
			{ field: 'field', label: 'Read-only field', cell: field },
			{ field: 'copied', label: 'Copy text', cell: copied }
		]}
		key="hostile-cells"
		embedded
		controlled
		toolbar={false}
	/>
</div>
