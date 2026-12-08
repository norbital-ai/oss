<!-- A template's own record view of a `days` row: its region and the delete its permissions allow. -->
<script lang="ts">
	import type { RecordView } from '@norbital-ai/ui';
	let { view }: { view: RecordView } = $props();
</script>

<p data-testid="authored-view">
	{view.mode === 'create'
		? 'create'
		: `${String(view.record['region'])}, delete ${view.capabilities?.delete.allowed === true}`}
</p>
