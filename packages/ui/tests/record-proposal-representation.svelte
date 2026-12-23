<script lang="ts">
	import type { UiContext } from '../src/client/contract.js';
	import Form from '../src/form/form.svelte';
	import RecordShell from '../src/record/RecordShell.svelte';
	import type { RecordView } from '../src/record/types.js';

	let { view, ctx }: { view: RecordView; ctx: UiContext } = $props();
	const id = $derived(view.mode === 'create' ? undefined : view.record.id);
</script>

<RecordShell
	{ctx}
	of={view.model}
	{id}
	mode={view.mode}
	values={view.mode === 'create' ? view.values : undefined}
	auto_save
	footer="Authored footer"
>
	{#snippet children()}
		<div data-authored>
			<Form
				{ctx}
				of={view.model}
				{id}
				mode={view.mode === 'create' ? 'create' : 'update'}
				values={view.mode === 'create' ? view.values : undefined}
				fields={['title']}
			/>
		</div>
	{/snippet}
</RecordShell>
