<!--
	Sets an opener's contexts (ui's `carried_contexts`) above what it renders: the record sheet mounts outside the page.
	The layer's `own` win over them: an opener inside a record carries that record and its sheet, which are not this one's.
-->
<script lang="ts">
	import { setContext, untrack, type Snippet } from 'svelte';

	let {
		contexts,
		own,
		children
	}: {
		contexts: ReadonlyMap<unknown, unknown> | undefined;
		own: ReadonlyMap<unknown, unknown>;
		children: Snippet;
	} = $props();
	// contexts are set once, at init: the sheet keys one mount per record
	for (const [key, value] of untrack(() => [...(contexts ?? []), ...own])) setContext(key, value);
</script>

{@render children()}
