<script lang="ts">
	import type { ShellPageContext } from '../../src/shell/runtime.ts';
	import { clients } from './client-page.ts';

	let { ctx }: { ctx: ShellPageContext } = $props();
	const given: unknown[] = [];
	clients.push({ path: location.pathname, given });
	$effect.pre(() => {
		given.push(ctx);
	});
</script>

<p data-testid="page">{location.pathname.split('/').at(-1)}</p>
