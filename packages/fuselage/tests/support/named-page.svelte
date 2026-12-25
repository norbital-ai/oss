<script lang="ts">
	// A page of whichever name it was opened by: its own title, description and action, and one read of its own.
	import { AppShell } from '@norbital-ai/ui/layout';
	import type { ShellPageContext } from '../../src/shell/runtime.ts';

	let { ctx }: { ctx: ShellPageContext } = $props();
	const name = location.pathname.split('/').at(-1) ?? '';
	// svelte-ignore state_referenced_locally
	const read = ctx.query({ orders: { where: { title: { eq: name } }, fields: ['id'] } });
</script>

<AppShell title={`${name} page`} description={`About ${name}`} icon="lucide:list">
	{#snippet actions()}<button type="button">{name} action</button>{/snippet}
	{#if read.current}<p data-testid="page">{name}</p>
	{:else}<p aria-busy="true">…</p>{/if}
</AppShell>
