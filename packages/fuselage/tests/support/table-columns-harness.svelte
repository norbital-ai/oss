<script lang="ts">
	import type { UiContext, ViewFuselage } from '@norbital-ai/ui';
	import { Table } from '@norbital-ai/ui';
	import { mount_edge } from '@norbital-ai/ui/effect';
	import { Layer, ManagedRuntime } from 'effect';
	import { onDestroy } from 'svelte';

	onDestroy(mount_edge(ManagedRuntime.make(Layer.empty)));

	type ColumnRow = {
		readonly id: string;
		readonly code: string;
		readonly name: string;
		readonly note: string;
	};

	let {
		rows,
		key = 'col-test'
	}: {
		rows: readonly ColumnRow[];
		key?: string;
	} = $props();

	const unavailable = (): never => {
		throw new Error('Unexpected remote call in browser table test');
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
		run: unavailable,
		file_url: unavailable,
		approvals: { decide: unavailable, get: unavailable, list: unavailable },
		actor: null,
		locale: 'en',
		t: (k) => k
	};
	const ctx: UiContext = { ui: { fuselage: client, kinds: {} } };
</script>

<div style="display:flex;flex-direction:column;height:360px;width:900px">
	<Table
		{ctx}
		of={rows}
		{key}
		layout="grid"
		columns={[
			{ field: 'code', label: 'Code' },
			{ field: 'name', label: 'Name' },
			{ field: 'note', label: 'Note' }
		]}
		toolbar={{ title: false, new: false, export: false, search: false, filter: false }}
	/>
</div>
