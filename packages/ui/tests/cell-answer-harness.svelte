<script lang="ts">
	import Badge from '../src/primitives/badge/badge.svelte';
	import Table from '../src/table/Table.svelte';
	type Answer = { id: string; name: string; answer: string | null };
	const rows: readonly Answer[] = [
		{ id: 'a', name: 'First', answer: 'Short by 2' },
		{ id: 'b', name: 'Second', answer: null }
	];
</script>

{#snippet answer({ row }: { row: Answer })}
	{#if row.answer}<Badge variant="destructive">{row.answer}</Badge>{/if}
{/snippet}

<Table
	ctx={{ ui: { kinds: {} } }}
	of={rows}
	columns={[
		{ field: 'name', label: 'Name' },
		{ field: 'answer', label: 'Answer', card_label: 'Answer', cell: answer }
	]}
	key="cell-answer-test"
	toolbar={false}
/>
