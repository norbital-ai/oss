<!--
@component
Where a person writes on a card: the words, optional `@` (people + tickets) and `#` (tickets) autocomplete menu, and
beneath them the row that sends them (`off`: nothing to send, or a write is under way). Ctrl or Cmd with Enter sends too.
-->
<script lang="ts">
	import {
		CommandMenu,
		Textarea,
		type CommandItem,
		type CommandTrigger
	} from '@norbital-ai/ui';
	import { Effect } from 'effect';
	import type { Snippet } from 'svelte';
	import type { BulletinMentionsResponse } from '../../protocol/bulletin.ts';

	let {
		value = $bindable(),
		label,
		placeholder,
		busy,
		mentions = null,
		t = (key: string) => key,
		onSend,
		children
	}: {
		value: string;
		label?: string;
		placeholder: string;
		busy: boolean;
		mentions?: BulletinMentionsResponse | null;
		t?: (key: string) => string;
		onSend: (text: string, mentionedIds: readonly string[]) => void;
		children: Snippet<[off: boolean]>;
	} = $props();

	let textareaEl = $state<HTMLTextAreaElement | null>(null);
	/** Map of person id -> inserted `@Label` token so removed mentions aren't submitted. */
	let picked = new Map<string, string>();
	const text = $derived(value.trim());
	const off = $derived(busy || text === '');

	const matchingPeople = (query: string): readonly CommandItem[] => {
		const q = query.trim().toLowerCase();
		return (mentions?.people ?? [])
			.filter(
				(person) =>
					q === '' ||
					person.name.toLowerCase().includes(q) ||
					(person.email?.toLowerCase().includes(q) ?? false)
			)
			.slice(0, 12)
			.map((person) => {
				const token = `@${person.name}`;
				return {
					id: `person:${person.id}`,
					label: person.name,
					...(person.email !== null && person.email !== person.name
						? { description: person.email }
						: {}),
					icon: 'lucide:user',
					group: t('People'),
					insert: `${token} `,
					run: () => {
						picked.set(person.id, token);
					}
				};
			});
	};

	const matchingTickets = (query: string): readonly CommandItem[] => {
		const q = query.trim().replace(/^#/, '').toLowerCase();
		return (mentions?.tickets ?? [])
			.filter(
				(ticket) =>
					q === '' ||
					String(ticket.number).includes(q) ||
					ticket.title.toLowerCase().includes(q)
			)
			.slice(0, 12)
			.map((ticket) => ({
				id: `ticket:${ticket.id}`,
				label: `#${ticket.number} ${ticket.title}`,
				icon: 'lucide:hash',
				group: t('Tickets'),
				insert: `#${ticket.number} `
			}));
	};

	const triggers = $derived<readonly CommandTrigger[]>(
		mentions === null
			? []
			: [
					{
						char: '@',
						start: 'word',
						spaces: true,
						items: (query) =>
							Effect.succeed([...matchingPeople(query), ...matchingTickets(query)])
					},
					{
						char: '#',
						start: 'word',
						spaces: false,
						items: (query) => Effect.succeed(matchingTickets(query))
					}
				]
	);
</script>

<form
	class="flex w-full flex-col gap-2"
	onsubmit={(event) => {
		event.preventDefault();
		if (off) return;
		const lower = text.toLowerCase();
		const mentionedIds = [...picked.entries()]
			.filter(([, token]) => lower.includes(token.toLowerCase()))
			.map(([id]) => id);
		picked = new Map();
		onSend(text, mentionedIds);
	}}
>
	<Textarea
		bind:ref={textareaEl}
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
	{#if triggers.length > 0}
		<CommandMenu textarea={textareaEl} {triggers} />
	{/if}
	{@render children(off)}
</form>
