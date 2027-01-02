A model's custom record screen lives beside its model at `src/data/model/<model>/+representation.svelte`. The shell passes `{ view, ctx }`, typed `ModelRecordView<'<model>'>` and `ModelPageContext<'<model>'>` — **never** `id`; a bare `PageContext` grants no data. `<RecordForm {ctx} {view}>` takes the mode, the record and a new record's values from `view`, and opens the record it creates. Pass `{ctx}` to every `<Field>` and `<Table>`, give every `<Section>` an appropriate `icon`, and guard child `<Table>`s with the record, which a new one does not have yet:

```svelte
<!-- src/data/model/<model>/+representation.svelte -->
<script lang="ts">
	import type { ModelPageContext, ModelRecordView } from '@norbital-ai/fuselage/page';
	import { Field, RecordForm, Section, Table } from '@norbital-ai/ui';
	import { Grid } from '@norbital-ai/ui/layout';

	let { view, ctx }: { view: ModelRecordView<'<model>'>; ctx: ModelPageContext<'<model>'> } =
		$props();
	const record = $derived(view.mode === 'create' ? null : view.record);
</script>

<RecordForm {ctx} {view}>
	<Section icon="lucide:file-text" first name="details" title={ctx.t('section.details')}>
		<Grid minimum="compact">
			<Field {ctx} name="<field>" />
		</Grid>
	</Section>
	{#if record !== null}
		<Section icon="lucide:list" name="lines" title={ctx.t('section.lines')}>
			<Table {ctx} of="<child>" where={{ <parent>: { eq: record.id } }} />
		</Section>
	{/if}
</RecordForm>
```
