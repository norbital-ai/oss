<script lang="ts">
	import type { IntegrationViewProps } from '../../src/shell/integration/setup.ts';
	let { ctx, connection }: IntegrationViewProps = $props();
</script>

<p>Tab reads {'query' in ctx ? typeof ctx.query : 'nothing'} of {connection}</p>
