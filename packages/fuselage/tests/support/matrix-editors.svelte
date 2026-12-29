<script lang="ts">
	import { Layer, ManagedRuntime } from 'effect';
	import { onDestroy } from 'svelte';
	import { mount_edge } from '../../../ui/src/effect/index.js';
	import Table from '../../../ui/src/table/Table.svelte';
	import Editor from '../../../ui/src/kinds/editor.svelte';
	import type { Kind, Value } from '../../../ui/src/kinds/kind.js';
	import type { UiContext } from '../../../ui/src/client/contract.js';

	onDestroy(mount_edge(ManagedRuntime.make(Layer.empty)));
	const ctx: UiContext = { ui: { kinds: {} } };
	const fields: Record<string, Kind> = {
		amount: { kind: 'money' },
		month: { kind: 'date', precision: 'month' },
		status: { kind: 'enum', values: ['open', 'closed'] },
		done: { kind: 'bool' },
		due: { kind: 'date' },
		period: { kind: 'period', of: 'date' },
		phone: { kind: 'text', format: 'phone' },
		location: { kind: 'point' },
		tags: { kind: 'text', many: true },
		file: { kind: 'file', accept: ['*/*'], max: '1MiB' },
		note: { kind: 'text', max: 500 }
	};
	const rows = $state<Record<string, Value>[]>(
		['a', 'b'].map((id) => ({
			id,
			amount: '42',
			month: '2026-04-01',
			status: 'open',
			done: false
		}))
	);
</script>

{#snippet cell({ field, row }: { field: string; row: Record<string, Value> })}
	{@const kind = fields[field]}
	{#if kind}
		<Editor
			{ctx}
			{kind}
			name={field}
			value={row[field] ?? null}
			on_change={(next) => (row[field] = next)}
		/>
	{/if}
{/snippet}

<Table
	{ctx}
	of={rows}
	layout="grid"
	embedded
	controlled
	columns={Object.keys(fields).map((field) => ({ field, cell }))}
/>
<button type="button" data-after-grid>After</button>
