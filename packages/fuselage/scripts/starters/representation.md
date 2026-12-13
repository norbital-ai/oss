A model's custom record screen lives beside its model at `src/data/model/<model>/+representation.svelte`. The shell passes `{ view, ctx }` (`RecordView<'<model>'>` and `PageContext`) — **never** `id`. Derive `record = view.mode === 'create' ? null : view.record`, omit `id` when creating (passing `id: undefined` fails with `ReadFailed`), pass `{ctx}` to every `<Field>`, always give every `<Section>` an appropriate `icon`, and guard child `<Table>`s with `{#if record}`:

```svelte
<!-- src/data/model/<model>/+representation.svelte -->
<script lang="ts">
	import type { PageContext } from '@norbital-ai/fuselage/page';
	import { Field, Form, RecordShell, Section, Table, open_record, type RecordView } from '@norbital-ai/ui';
	import { Grid } from '@norbital-ai/ui/layout';

	let { view, ctx }: { view: RecordView<'<model>'>; ctx: PageContext } = $props();
	const record = $derived(view.mode === 'create' ? null : view.record);
</script>

<RecordShell
	{ctx}
	of="<model>"
	mode={view.mode}
	{...record === null ? { values: view.mode === 'create' ? view.values : {} } : { id: record.id }}
>
	<Form
		{ctx}
		of="<model>"
		mode={view.mode === 'create' ? 'create' : 'update'}
		{...record === null
			? { values: view.mode === 'create' ? view.values : {} }
			: { id: record.id, record }}
		on_outcome={(outcome) => {
			if (view.mode === 'create' && outcome.kind === 'committed' && outcome.records[0] !== undefined)
				open_record('<model>', outcome.records[0].id);
		}}
	>
		{#snippet children()}
			<Section icon="lucide:file-text" first name="details" title={ctx.t('section.details')}>
				<Grid minimum="compact">
					<Field {ctx} name="<field>" />
				</Grid>
			</Section>
			{#if record}
				<Section icon="lucide:list" name="lines" title={ctx.t('section.lines')}>
					<Table {ctx} of="<child>" where={{ <parent>: { eq: record.id } }} />
				</Section>
			{/if}
		{/snippet}
	</Form>
</RecordShell>
```
