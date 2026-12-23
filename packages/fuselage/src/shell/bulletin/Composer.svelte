<!--
@component
Where a person writes on a card: the words, and beneath them the row that sends them (`off`: nothing to send, or a write
is under way). Ctrl or Cmd with Enter sends too.
-->
<script lang="ts">
	import { Textarea } from '@norbital-ai/ui';
	import type { Snippet } from 'svelte';

	let {
		value = $bindable(),
		label,
		placeholder,
		busy,
		onSend,
		children
	}: {
		value: string;
		label?: string;
		placeholder: string;
		busy: boolean;
		onSend: (text: string) => void;
		children: Snippet<[off: boolean]>;
	} = $props();
	const text = $derived(value.trim());
	const off = $derived(busy || text === '');
</script>

<form
	class="flex w-full flex-col gap-2"
	onsubmit={(event) => {
		event.preventDefault();
		if (!off) onSend(text);
	}}
>
	<Textarea
		bind:value
		rows={2}
		aria-label={label}
		{placeholder}
		disabled={busy}
		onkeydown={(event) => {
			if (!(event.metaKey || event.ctrlKey) || event.key !== 'Enter') return;
			event.preventDefault();
			event.currentTarget.form?.requestSubmit();
		}}
	/>
	{@render children(off)}
</form>
