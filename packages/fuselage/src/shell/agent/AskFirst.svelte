<!-- What the panel asks about before it does it: stopping a response, deleting a plan while it runs, deleting a conversation. -->
<script lang="ts">
	import { Button, Dialog } from '@norbital-ai/ui';
	import type { Asking, Chat } from './chat.svelte.ts';

	let { chat }: { chat: Chat } = $props();
	const { t } = $derived(chat.props);
	const words = $derived.by(
		(): {
			readonly [kind in Asking['kind']]: Record<'title' | 'body' | 'keep' | 'go', string>;
		} => ({
			stop: {
				title: t('Stop this response?'),
				body: t(
					'The current response will stop. Completed work is kept; queued messages are cancelled.'
				),
				keep: t('Keep working'),
				go: t('Stop response')
			},
			plan: {
				title: t('Delete this plan?'),
				body: t('The agent stops working from it. Conversation history stays available.'),
				keep: t('Keep plan'),
				go: t('Delete plan')
			},
			delete: {
				title: t('Delete this conversation?'),
				body: t('Removes the conversation and its messages for good. This cannot be undone.'),
				keep: t('Keep conversation'),
				go: t('Delete conversation')
			}
		})
	);
	const said = $derived(words[chat.asking?.kind ?? 'stop']);
	const leave = () => (chat.asking = null);
	function go(): void {
		const { asking } = chat;
		leave();
		if (asking?.kind === 'stop') chat.control(true);
		else if (asking?.kind === 'plan') chat.plan('discarding');
		else if (asking?.kind === 'delete') chat.manage('delete', asking.id);
	}
</script>

<Dialog.Root
	open={chat.asking !== null}
	on_open_change={(open) => {
		if (!open) leave();
	}}
>
	<Dialog.Content class="max-w-sm">
		<Dialog.Header>
			<Dialog.Title>{said.title}</Dialog.Title>
			<Dialog.Description>{said.body}</Dialog.Description>
		</Dialog.Header>
		<Dialog.Footer>
			<Button variant="outline" onclick={leave}>{said.keep}</Button>
			<Button variant="destructive" onclick={go} data-confirm>{said.go}</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
