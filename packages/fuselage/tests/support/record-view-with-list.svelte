<!-- A template's own record view with a list of the same model inside it, as an order lists its deliveries. -->
<script lang="ts">
	import { RecordShell, Table, type RecordView } from '@norbital-ai/ui';
	import type { PageContext } from '../../src/page/index.ts';
	let { view, ctx }: { view: RecordView<'products'>; ctx: PageContext } = $props();
</script>

{#if view.mode !== 'create'}
	<RecordShell {ctx} of="products" mode={view.mode} id={view.record.id}>
		<Table {ctx} of="products" key="inside" columns={['name']} />
	</RecordShell>
{/if}
