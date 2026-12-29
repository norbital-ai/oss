<!--
@component
Where a person writes on a card: when `mentions` is supplied, uses `@norbital-ai/ui`'s shared `RichComposer` so
selecting `@person` or `#ticket` inserts removable WYSIWYG badges matching `CommentText` and Space/Escape dismisses the
menu immediately. Without `mentions` (e.g. steering Norbius), renders a plain `Textarea`. Ctrl/Cmd+Enter submits.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import {
		RichComposer,
		Textarea,
		type CommandItem,
		type CommandTrigger,
		type ComposerChip
	} from '@norbital-ai/ui';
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

	let editorEl = $state<HTMLElement | null>(null);
	let mentionedIds = $state<readonly string[]>([]);

	const text = $derived(value.trim());
	const off = $derived(busy || text === '');
	const compact = (input: string) => input.toLowerCase().replace(/\s+/g, '');

	const matchingPeople = (query: string): readonly CommandItem[] => {
		const q = query.trim().toLowerCase();
		const qCompact = compact(q);
		return (mentions?.people ?? [])
			.filter(
				(person) =>
					q === '' ||
					person.name.toLowerCase().includes(q) ||
					compact(person.name).includes(qCompact) ||
					(person.email?.toLowerCase().includes(q) ?? false)
			)
			.slice(0, 12)
			.map((person): CommandItem => ({
				id: `person:${person.id}`,
				label: person.name,
				...(person.email !== null && person.email !== person.name
					? { description: person.email }
					: {}),
				icon: 'lucide:user',
				group: t('People'),
				chip: {
					id: person.id,
					kind: 'mention',
					label: `@${person.name}`,
					text: `@${person.name}`
				}
			}));
	};

	const matchingTickets = (query: string): readonly CommandItem[] => {
		const q = query.trim().replace(/^#/, '').toLowerCase();
		const qCompact = compact(q);
		return (mentions?.tickets ?? [])
			.filter(
				(ticket) =>
					q === '' ||
					String(ticket.number).includes(q) ||
					ticket.title.toLowerCase().includes(q) ||
					compact(ticket.title).includes(qCompact)
			)
			.slice(0, 12)
			.map((ticket): CommandItem => ({
				id: `ticket:${ticket.id}`,
				label: `#${ticket.number} ${ticket.title}`,
				icon: 'lucide:hash',
				group: t('Tickets'),
				chip: {
					id: ticket.id,
					kind: 'ticket',
					label: `#${ticket.number}`,
					sublabel: ticket.title,
					text: `#${ticket.number}`
				}
			}));
	};

	const triggers = $derived<readonly CommandTrigger[]>(
		mentions === null
			? []
			: [
					{
						char: '@',
						start: 'word',
						spaces: false,
						items: (q) => Effect.succeed([...matchingPeople(q), ...matchingTickets(q)])
					},
					{
						char: '#',
						start: 'word',
						spaces: false,
						items: (q) => Effect.succeed(matchingTickets(q))
					}
				]
	);

	const handleChange = (next: string, chips: readonly ComposerChip[]) => {
		value = next;
		const ids = new Set<string>();
		for (const chip of chips) {
			if (chip.kind === 'mention' && chip.id !== undefined) ids.add(chip.id);
		}
		mentionedIds = [...ids];
	};

	const submit = (event: SubmitEvent) => {
		event.preventDefault();
		if (off) return;
		const sendingText = value.trim();
		const sendingMentions = [...mentionedIds];
		mentionedIds = [];
		onSend(sendingText, sendingMentions);
	};
</script>

<form class="flex w-full flex-col gap-2" onsubmit={submit}>
	{#if mentions === null}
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
	{:else}
		<RichComposer
			bind:editor={editorEl}
			{value}
			on_change={handleChange}
			{triggers}
			variant="boxed"
			menu_side="top"
			aria-label={label}
			{placeholder}
			disabled={busy}
			onkeydown={(event) => {
				if (!(event.metaKey || event.ctrlKey) || event.key !== 'Enter') return;
				event.preventDefault();
				editorEl?.closest('form')?.requestSubmit();
			}}
		/>
	{/if}
	{@render children(off)}
</form>
