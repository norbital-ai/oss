<script lang="ts">
	import { provide_representations, type UiContext } from '@norbital-ai/ui';
	import RecordPrint from '../../src/shell/RecordPrint.svelte';
	import ChartRep from './record-print-chart-rep.svelte';

	let { ctx, model, id }: { ctx: UiContext; model: string; id: string } = $props();
	provide_representations({
		report: async () => ({ default: ChartRep })
	});
</script>

<RecordPrint {ctx} {model} {id} />
