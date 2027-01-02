<!--
@component
A label that keeps the width of the widest text it can turn into, so a button going from Save to Saving…, or Copy to
Copied, moves nothing beside it. The other text only reserves its width: it is neither read out nor in `textContent`.
-->
<script lang="ts">
	let {
		text,
		other
	}: {
		/** What it says now. */
		text: string;
		/** What it can turn into. */
		other: string;
	} = $props();
</script>

<span class="inline-flex max-w-full min-w-0 flex-col items-center"
	><span class="max-w-full truncate">{text}</span><span
		class="max-w-full"
		aria-hidden="true"
		data-reserve={other}
	></span></span
>
