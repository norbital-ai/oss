<script lang="ts">
	import { Effect, Layer, ManagedRuntime } from 'effect';
	import { onDestroy } from 'svelte';
	import { mount_edge } from '../../../ui/src/effect/index.js';
	import type { UiContext } from '../../../ui/src/client/contract.js';
	import FieldControl from '../../../ui/src/form/field-control.svelte';
	import Editor from '../../../ui/src/kinds/editor.svelte';
	import MoneyInput from '../../../ui/src/kinds/money-input.svelte';
	import TimeInput from '../../../ui/src/kinds/date-input.svelte';
	import Grid from '../../../ui/src/layout/grid.svelte';
	import InputGroup from '../../../ui/src/primitives/input-group/input-group.svelte';
	import Combobox from '../../../ui/src/primitives/combobox/combobox.svelte';
	import Button from '../../../ui/src/primitives/button/button.svelte';
	import Icon from '@iconify/svelte';
	import Table from '../../../ui/src/table/Table.svelte';

	onDestroy(mount_edge(ManagedRuntime.make(Layer.empty)));
	const ctx: UiContext = {
		ui: { kinds: { locale: 'en-US', upload: () => Effect.die('Unexpected upload') } }
	};
	const rows = ['04', '05', '06', '07', '08', '09'].map((m) => ({
		id: m,
		amount: '167',
		month: `2026-${m}-01`
	}));
	let readonly = $state(true);
</script>

{#snippet amount({ row }: { row: (typeof rows)[number] })}
	<MoneyInput {ctx} {readonly} value={row.amount} scale={2} on_change={() => {}} />
{/snippet}
{#snippet month({ row }: { row: (typeof rows)[number] })}
	<TimeInput {ctx} {readonly} value={row.month} of="date" precision="month" on_change={() => {}} />
{/snippet}

<div class="grid gap-4 bg-background text-foreground p-2" style="width:min(100%, 620px)">
	<Grid tracks="repeat(auto-fit, minmax(min(100%, 16rem), 1fr))">
		<FieldControl data-field="type" id="type" label="Type" {readonly} required>
			<Combobox
				id="type"
				{readonly}
				options={[{ value: 'advance', label: 'Advance' }]}
				value="advance"
				on_change={() => {}}
			/>
		</FieldControl>
		<FieldControl data-field="quantity" id="quantity" label="Quantity" {readonly} required>
			<Editor
				{ctx}
				{readonly}
				id="quantity"
				kind={{ kind: 'decimal', scale: 12 }}
				value="1000"
				on_change={() => {}}
			/>
		</FieldControl>
		<FieldControl data-field="period" id="period" label="Period" {readonly}>
			<Editor
				{ctx}
				{readonly}
				id="period"
				kind={{ kind: 'period', of: 'date' }}
				value={{ from: '2026-04-01', to: '2026-09-30' }}
				on_change={() => {}}
			/>
		</FieldControl>
		<FieldControl data-field="file" id="file" label="Attachment" {readonly}>
			<Editor
				{ctx}
				{readonly}
				id="file"
				kind={{ kind: 'file', accept: ['*/*'], max: '1MiB' }}
				value={null}
				on_change={() => {}}
			/>
		</FieldControl>
		<FieldControl data-field="teams" id="teams" label="Teams" {readonly}>
			<InputGroup prefix="Group">
				<Combobox
					id="teams"
					multiple
					{readonly}
					options={[
						{ value: 'a', label: 'Alpha' },
						{ value: 'b', label: 'Beta' }
					]}
					value={['a', 'b']}
					on_change={() => {}}
				/>
			</InputGroup>
		</FieldControl>
	</Grid>
	<div class="flex min-h-8 items-center justify-between pointer-coarse:min-h-9">
		<h3 class="font-medium">Schedule</h3>
		{#if !readonly}
			<Button size="icon" variant="outline" aria-label="Add"
				><Icon icon="lucide:plus" class="size-4" /></Button
			>
		{/if}
	</div>
	<Table
		{ctx}
		of={rows}
		layout="grid"
		embedded
		controlled
		columns={[
			{ field: 'amount', label: 'Amount', cell: amount },
			{ field: 'month', label: 'Month', cell: month }
		]}
	>
		{#snippet row_trailing(row)}
			{#if row.id === '04'}<span role="img" aria-label="Locked"
					><Icon icon="lucide:lock-keyhole" class="size-4" /></span
				>{/if}
		{/snippet}
	</Table>
	<button type="button" data-toggle onclick={() => (readonly = !readonly)}
		>{readonly ? 'Edit' : 'Cancel'}</button
	>
</div>
