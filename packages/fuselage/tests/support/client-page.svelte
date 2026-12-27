<script module lang="ts">
	/** Every page mounted, by its path, with each client it was given while it stood. */
	export const clients: { readonly path: string; readonly given: unknown[] }[] = [];
</script>

<script lang="ts">
	import type { ShellPageContext } from '../../src/shell/runtime.ts';

	let { ctx }: { ctx: ShellPageContext } = $props();
	const given: unknown[] = [];
	clients.push({ path: location.pathname, given });
	$effect.pre(() => {
		given.push(ctx);
	});
</script>

<p data-testid="page">{location.pathname.split('/').at(-1)}</p>
