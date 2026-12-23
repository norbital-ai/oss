<!--
@component
What stands for a list or card not read yet: that it loads, by its own shape (`children`) where it has one, or why it
could not be read. It takes its page's height with `fill`.
-->
<script lang="ts">
	import { Spinner } from '@norbital-ai/ui';
	import { Stack } from '@norbital-ai/ui/layout';
	import type { Snippet } from 'svelte';
	import type { Loaded } from './cards.svelte.ts';

	let {
		of,
		fill = false,
		children,
		t
	}: {
		of: Exclude<Loaded<never>, { readonly status: 'ready' }>;
		fill?: boolean;
		children?: Snippet;
		t: (key: string) => string;
	} = $props();
</script>

{#if of.status === 'error'}
	<Stack
		gap="sm"
		align="center"
		justify="center"
		size={fill ? 'fill' : 'content'}
		class="p-6 text-center"
	>
		<p role="alert" class="text-sm text-destructive">{of.message}</p>
	</Stack>
{:else if children}
	{@render children()}
{:else}
	<Stack gap="sm" align="center" justify="center" class="py-12 text-muted-foreground">
		<Spinner class="size-5" />
		<p class="text-xs">{t('Loading…')}</p>
	</Stack>
{/if}
