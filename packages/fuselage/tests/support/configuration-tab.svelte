<script lang="ts">
	import type { IntegrationViewProps } from '../../src/shell/integration/setup.ts';
	let { ctx, connection }: IntegrationViewProps = $props();
</script>

<p>Tab {'query' in ctx ? 'reads' : 'reads nothing'} of {connection}</p>
