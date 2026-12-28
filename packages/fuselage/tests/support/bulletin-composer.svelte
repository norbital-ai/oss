<script lang="ts">
	import { Button } from '@norbital-ai/ui';
	import Composer from '../../src/shell/bulletin/Composer.svelte';
	import type { BulletinMentionsResponse } from '../../src/protocol/bulletin.ts';

	let {
		mentions,
		onSend
	}: {
		mentions: BulletinMentionsResponse;
		onSend: (text: string, mentionedIds: readonly string[]) => void;
	} = $props();

	let value = $state('');
</script>

<Composer
	bind:value
	label="Comments"
	placeholder="Write a comment…"
	busy={false}
	{mentions}
	onSend={(text, mentionedIds) => {
		value = '';
		onSend(text, mentionedIds);
	}}
>
	{#snippet children(off)}
		<Button type="submit" disabled={off}>Add comment</Button>
	{/snippet}
</Composer>
